import { acquireLease, releaseLease, detectTikTokPosts, existingThroughId } from "./tiktok-detection.js";
import { publishingMediaLookup, selectPublishingTikTokMp4 } from "./tiktok-publishing-media.js";
import { platforms, buildZernioPost, externalId, postIdempotencyKey, listPublishingAccounts, stageTikTokMedia } from "./zernio.js";

const minute = 60_000;
const safeReplayWindow = 23 * 60 * minute;
const maxWorkPerCheck = 4;
const maxPlatformRetries = 3;
const transient = new Set(["system_error", "platform_error", "platform_rate_limit",
  "platformratelimit", "quota_exhausted", "unknown"]);
const completed = new Set(["published", "cancelled", "skipped", "review"]);
const runBudget = 75_000;
const mediaFresh = job => job.media?.stagedAt > Date.now() - 6 * 24 * 60 * minute;

function isDue(target, config) {
  if (completed.has(target.status) || target.nextAt > Date.now()) return false;
  return target.status === "submitted" || (isAuthorized(config, target) && (target.status === "queued" ||
    target.status === "failed" && target.postId && transient.has(target.remoteCategory) &&
      (target.retries || 0) < maxPlatformRetries));
}

function canRetry(config, target) {
  return isAuthorized(config, target) && ["queued", "failed"].includes(target.status) &&
    !(target.retryAfterAt > Date.now()) && !(target.nextAt > Date.now() && /HTTP 429\b/.test(target.error || ""));
}

function keys(detectionKey) {
  const root = detectionKey.replace("/tiktok-detection/", "/tiktok-publishing/").replace(/\.json$/, "");
  return { settings: root + "/settings.json", jobs: root + "/jobs.json" };
}

async function read(bucket, key, fallback) {
  const object = await bucket.get(key);
  return { value: object ? await object.json() : fallback, etag: object?.httpEtag };
}

function write(bucket, key, data, onlyIf) {
  return bucket.put(key, JSON.stringify(data), {
    ...(onlyIf ? { onlyIf } : {}),
    httpMetadata: { contentType: "application/json", cacheControl: "no-store" }
  });
}

export async function publishingStatus(bucket, detectionKey) {
  const { settings, jobs } = keys(detectionKey);
  const [config, state] = await Promise.all([read(bucket, settings, {}), read(bucket, jobs, {})]);
  const latest = Object.values(state.value).sort((a, b) => b.detectedAt - a.detectedAt).slice(0, 30);
  return {
    runnable: Object.values(state.value).reduce((count, job) => count + Object.entries(job.targets)
      .filter(([platform, target]) => isDue(target, config.value[platform])).length, 0),
    settings: Object.fromEntries(platforms.map(platform => [platform, config.value[platform] || { enabled: false }])),
    jobs: latest.map(job => ({
      id: job.id, url: job.url, caption: job.caption, detectedAt: job.detectedAt,
      targets: Object.fromEntries(Object.entries(job.targets).map(([platform, target]) => [platform, {
        status: !target.postId && !isAuthorized(config.value[platform], target) && !completed.has(target.status)
          ? "paused" : target.status,
        error: target.error, link: target.link, nextAt: target.nextAt || 0,
        retryable: Boolean(canRetry(config.value[platform], target))
      }]))
    }))
  };
}

export async function setPublishingPlatform(bucket, detectionKey, call, platform, enabled, visibility, fetchPosts = detectTikTokPosts) {
  const { settings } = keys(detectionKey);
  const previous = await read(bucket, settings, {});
  const stored = previous.value[platform];
  if (stored?.enabled === enabled || (!stored && !enabled)) return;

  let setting = { enabled: false };
  if (enabled) {
    const listing = await listPublishingAccounts(call);
    if (listing.overLimit) throw new Error("Keep at most two connected Zernio accounts for free-tier posting.");
    const options = listing.accounts.filter(account => account.platform === platform);
    if (options.length !== 1) throw new Error("Connect exactly one " + platform + " account in Zernio.");
    const feed = await fetchPosts();
    const watermark = feed.reduce((highest, post) => BigInt(post.id) > highest ? BigInt(post.id) : highest, existingThroughId);
    setting = {
      enabled: true, accountId: options[0].id, label: options[0].label,
      enabledAt: Date.now(), activation: crypto.randomUUID(), watermark: String(watermark),
      ...(platform === "youtube" ? { visibility } : {})
    };
  }
  const onlyIf = new Headers(previous.etag ? { "If-Match": previous.etag } : { "If-None-Match": "*" });
  if (!(await write(bucket, settings, { ...previous.value, [platform]: setting }, onlyIf))) {
    throw new Error("Publishing settings changed. Refresh and try again.");
  }
}

function isAuthorized(current, target) {
  return current?.enabled === true && current.activation === target.activation && current.accountId === target.accountId;
}

export function enqueueDetected(jobs, feed, settings) {
  let dirty = false;
  for (const post of feed) {
    const id = BigInt(post.id);
    if (id <= existingThroughId) continue;
    // The high bits contain the creation time, including posts that appeared late in the embed.
    const createdAt = Number(id >> 32n) * 1000;
    for (const platform of platforms) {
      const config = settings[platform];
      if (!config?.enabled || post.detectedAt <= config.enabledAt || createdAt <= config.enabledAt ||
          createdAt > post.detectedAt + minute || id <= BigInt(config.watermark)) continue;
      const job = jobs[post.id] ||= { ...post, targets: {} };
      if (job.targets[platform]) continue;
      job.targets[platform] = {
        activation: config.activation, accountId: config.accountId,
        ...(config.visibility ? { visibility: config.visibility } : {}),
        status: "queued", nextAt: 0
      };
      dirty = true;
    }
  }
  return dirty;
}

function updateTarget(target, post, platform) {
  if (!/^[a-f\d]{24}$/i.test(post?._id || "")) throw new Error("Zernio did not return the saved post ID.");
  target.postId = post._id;
  const placement = post.platforms?.find(entry => entry.platform === platform);
  if (!placement) {
    target.status = "review";
    target.error = "The Zernio post is missing this platform.";
    return;
  }
  const accountId = typeof placement.accountId === "string" ? placement.accountId : placement.accountId?._id;
  if (accountId && accountId !== target.accountId) {
    target.status = "review";
    target.error = "This TikTok was already submitted to a different destination account.";
    return;
  }
  target.error = "";
  delete target.retryAfterAt;
  target.remoteCategory = placement.errorCategory || "";
  if (placement.status === "published") {
    target.status = "published";
    target.link = placement.platformPostUrl || "";
  } else if (placement.status === "failed") {
    target.status = placement.platformPostId || placement.platformPostUrl ? "review" : "failed";
    target.error = placement.platformPostId || placement.platformPostUrl
      ? "Zernio returned a platform post ID with the failure. Check the platform before retrying."
      : "Zernio reported a publishing failure" + (placement.errorCategory ? " (" + placement.errorCategory + ")" : "") + ".";
    target.nextAt = Date.now() + 15 * minute;
  } else if (placement.status === "cancelled" || post.status === "cancelled") {
    target.status = "cancelled";
  } else {
    target.status = "submitted";
    target.nextAt = Date.now() + 3 * minute;
  }
}

function failLater(target, error, trace) {
  const ambiguous = !error.status || error.status >= 500 || error.status === 409 || error.status === 429;
  target.status = target.postId ? "submitted" : ambiguous ? "queued" : "failed";
  target.error = trace?.clean(error.message) || "Publishing request failed.";
  target.nextAt = Date.now() + Math.max(15 * minute, error.retryAfter || 0);
  if (error.retryAfter || error.status === 429) target.retryAfterAt = target.nextAt;
}

async function syncPost(call, target, platform) {
  const data = await call("/posts/" + target.postId);
  updateTarget(target, data.post, platform);
}

async function findRemote(call, job, platform) {
  const result = await call("/posts?limit=2&externalId=" + encodeURIComponent(externalId(job.id, platform)));
  if (!Array.isArray(result.posts)) throw new Error("Zernio returned an invalid post list.");
  return result.posts;
}

async function stageVideo(call, job, lookupMetadata, fetchMedia, stageMedia, signal, trace) {
  if (mediaFresh(job)) return;
  const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(6500)]);
  const mediaRequest = fetchMedia(job.url, AbortSignal.any([signal, AbortSignal.timeout(27_000)]), trace).catch(error => {
    trace?.failure("tiktok.mp4", error);
    throw error;
  });
  const [officialMetadata, media] = await Promise.all([Promise.resolve().then(() => lookupMetadata(job.url, lookupSignal)).catch(error => { trace?.failure("tiktok.metadata", error); return null; }), mediaRequest]);
  const metadata = officialMetadata && (!officialMetadata.postId || officialMetadata.postId === job.id) ? officialMetadata : {};
  if (!officialMetadata || (officialMetadata.postId && officialMetadata.postId !== job.id)) trace?.event("tiktok.metadata.fallback", { postId: job.id });
  if (media?.images?.length) throw new Error("This TikTok is a slideshow. A video MP4 is required.");
  if (!media?.videoUrl || media.expiresAt <= Date.now()) throw new Error("The temporary TikTok MP4 is unavailable.");
  job.caption = metadata.caption || media.caption || job.caption || "";
  job.videoInfo = {
    width: media.width || metadata.videoInfo?.width || 0,
    height: media.height || metadata.videoInfo?.height || 0,
    duration: media.duration || metadata.videoInfo?.duration || 0
  };
  trace?.event("tiktok.mp4.resolved", { postId: job.id });
  job.media = await stageMedia(call, job.id, media, metadata.thumbnailUrl || media.thumbnailUrl || "", signal, trace);
}

export async function processPublishing({
  bucket, detectionKey, call, lookupMetadata,
  fetchMedia = publishingMediaLookup(bucket),
  stageMedia = stageTikTokMedia, retry, trace
}) {
  const { settings, jobs } = keys(detectionKey);
  const lockKey = jobs + ".lock";
  const lease = await acquireLease(bucket, lockKey);
  if (!lease) return { busy: true };

  try {
    const [config, ledger, source] = await Promise.all([
      read(bucket, settings, {}), read(bucket, jobs, {}), read(bucket, detectionKey, {})
    ]);
    const work = ledger.value;
    const save = () => write(bucket, jobs, work);
    if (enqueueDetected(work, source.value.detected || [], config.value)) await save();

    const candidates = Object.values(work).flatMap(job => Object.entries(job.targets)
      .map(([platform, target]) => ({ job, platform, target })));
    const manual = retry && candidates.find(entry => entry.job.id === retry.id && entry.platform === retry.platform);
    if (retry && (!manual || !canRetry(config.value[manual.platform], manual.target))) {
      return { error: "This destination is not retryable yet. Check its status and retry time." };
    }

    // Reconcile remote and staged jobs first. Each run has one bounded video-probe
    // budget; do not exhaust it on a second unstaged video and mark that video failed.
    const due = manual ? [manual] : candidates.filter(({ target, platform }) =>
      isDue(target, config.value[platform])).sort((a, b) =>
        Number(Boolean(b.target.postId || mediaFresh(b.job))) - Number(Boolean(a.target.postId || mediaFresh(a.job))) ||
        a.job.detectedAt - b.job.detectedAt);
    const results = Object.fromEntries(platforms.map(platform => [platform, { processed: 0, failed: 0 }]));
    if (!due.length) {
      trace?.event("zernio.publishing.idle", { enabled: platforms.filter(platform => config.value[platform]?.enabled).length });
      return { processed: 0, platforms: results };
    }
    const signal = AbortSignal.timeout(runBudget);
    let listing;
    const canSend = async (platform, target) => {
      const current = await read(bucket, settings, {});
      if (!isAuthorized(current.value[platform], target)) return false;
      if (!listing) {
        listing = await listPublishingAccounts(call);
        trace?.event("zernio.accounts", { overLimit: listing.overLimit, connected: listing.accounts.length });
      }
      if (listing.overLimit) throw new Error("More than two Zernio accounts are connected. Publishing is paused.");
      if (!listing.accounts.some(account => account.id === target.accountId && account.platform === platform)) {
        throw new Error("Reconnect the original destination account in Zernio.");
      }
      return true;
    };
    let processed = 0;
    let attemptedUnstaged = false;
    for (const { job, platform, target } of due) {
      if (signal.aborted || processed >= maxWorkPerCheck) break;
      if (!target.postId && !mediaFresh(job) && attemptedUnstaged) continue;
      const started = Date.now();
      let failed = false;
      trace?.event("zernio." + platform + ".start", { postId: job.id, state: target.status });
      try {
        const authorized = isAuthorized(config.value[platform], target);
        if (target.postId) {
          const shouldRetry = authorized && target.status === "failed";
          await syncPost(call, target, platform);
          if (shouldRetry && target.status === "failed" && await canSend(platform, target)) {
            target.retries = (target.retries || 0) + 1;
            target.status = "submitted";
            target.nextAt = Date.now() + 15 * minute;
            await save();
            // A retry targets an existing failed post. Published platforms are never recreated.
            const result = await call("/posts/" + target.postId + "/retry", {
              body: { platforms: [{ platform, accountId: target.accountId }] }, signal
            });
            updateTarget(target, result.post, platform);
          }
        } else if (authorized) {
          const matches = await findRemote(call, job, platform);
          if (matches.length > 1) {
            target.status = "review";
            target.error = "Multiple Zernio posts match this TikTok. Check Zernio.";
          } else if (matches.length === 1) updateTarget(target, matches[0], platform);
          else if (target.firstAttempt && Date.now() - target.firstAttempt >= safeReplayWindow) {
            target.status = "review";
            target.error = "The previous submission could not be confirmed. Check Zernio before reposting.";
          } else if (await canSend(platform, target)) {
            if (!mediaFresh(job)) attemptedUnstaged = true;
            await stageVideo(call, job, lookupMetadata, fetchMedia, stageMedia, signal, trace);
            // Persist the uploaded asset before attempting the post, so a timeout
            // during submission does not require the entire MP4 to be staged again.
            await save();
            if (!(await canSend(platform, target))) continue;
            if (platform === "youtube" && (job.videoInfo?.duration > 180 ||
                (job.videoInfo?.height && job.videoInfo.width > job.videoInfo.height))) {
              target.status = "skipped";
              target.error = "YouTube Shorts requires a square or vertical video up to three minutes.";
              await save();
              processed++;
              results[platform].processed++;
              continue;
            }
            target.firstAttempt ||= Date.now();
            await save();
            try {
              const result = await call("/posts", {
                body: buildZernioPost(job, platform, target), idempotency: await postIdempotencyKey(job.id, platform), signal
              });
              if (!result.post && /^[a-f\d]{24}$/i.test(result.postId || "")) {
                target.postId = result.postId;
                target.status = "submitted";
                target.nextAt = Date.now() + 3 * minute;
              } else updateTarget(target, result.post, platform);
            } catch (error) {
              if (!error.existingPostId) throw error;
              target.postId = error.existingPostId;
              target.status = "submitted";
              target.nextAt = 0;
            }
          }
        }
      } catch (error) {
        failLater(target, error, trace);
        failed = true;
        trace?.failure("zernio." + platform, error);
      }
      await save();
      processed++;
      results[platform].processed++;
      if (failed || target.status === "failed") results[platform].failed++;
      if (target.status === "failed" && !target.error?.startsWith("Zernio returned HTTP")) {
        trace?.event("zernio." + platform + ".remote_failure", { postId: job.id, category: trace?.clean(target.remoteCategory || "unknown") });
      }
      trace?.event("zernio." + platform + ".finish", {
        postId: job.id, state: target.status, elapsedMs: Date.now() - started
      });
    }
    return { processed, platforms: results };
  } finally {
    await releaseLease(bucket, lockKey, lease);
  }
}

async function inspectRecentTikTokMp4(bucket, ids, signal, trace) {
  for (const id of ids) {
    try {
      const result = await selectPublishingTikTokMp4(bucket, "https://www.tiktok.com/@repsscentral_/video/" + id, signal, trace);
      return { ...result, id };
    } catch (error) {
      if (!error.slideshow) throw error;
      trace?.event("tiktok.mp4.slideshow", { postId: id });
    }
  }
  return null;
}

export async function inspectPublishing({ bucket, detectionKey, call, sampleId, sampleIds = [], trace, detectedIds = [] }) {
  const stateKeys = keys(detectionKey);
  const candidates = [...new Set([sampleId, ...sampleIds])].filter(id => /^\d{1,25}$/.test(id || "")).slice(0, 3);
  const signal = AbortSignal.timeout(27_000);
  const [accountsResult, stateResult, mediaResult] = await Promise.allSettled([
    call ? listPublishingAccounts(call) : Promise.reject(new Error("ZERNIO_API_KEY is missing from this deployment.")),
    Promise.all([read(bucket, stateKeys.settings, {}), read(bucket, stateKeys.jobs, {}), read(bucket, detectionKey, {})]),
    inspectRecentTikTokMp4(bucket, candidates, signal, trace)
  ]);
  const stages = [];
  const listing = accountsResult.value;
  if (accountsResult.status === "fulfilled") {
    trace.event("zernio.accounts", { connected: listing.accounts.length, overLimit: listing.overLimit });
    stages.push({ stage: "Zernio accounts", state: listing.overLimit ? "warning" : "passed", httpStatus: 200,
      detail: listing.accounts.length + " supported connected account(s)" + (listing.overLimit ? ". Free-tier account limit exceeded." : ".") });
  } else {
    trace.failure("zernio.accounts", accountsResult.reason);
    stages.push({ stage: "Zernio accounts", state: "failed", httpStatus: accountsResult.reason.status,
      detail: trace.clean(accountsResult.reason.message) });
  }
  if (mediaResult.status === "rejected") {
    trace.failure("tiktok.mp4", mediaResult.reason);
    stages.push({ stage: "Temporary TikTok MP4", state: "failed", httpStatus: mediaResult.reason.status,
      detail: trace.clean(mediaResult.reason.message) });
  } else if (mediaResult.value) {
    stages.push({ stage: "Temporary TikTok MP4", state: "passed", httpStatus: mediaResult.value.status,
      detail: "Read-only check passed for TikTok " + mediaResult.value.id + " (" + mediaResult.value.bytes +
        " bytes via " + mediaResult.value.retrieval + ")." +
        (mediaResult.value.media.width ? " " + mediaResult.value.media.width + "×" + mediaResult.value.media.height + "." : "") +
        (mediaResult.value.media.bitrate ? " " + Math.round(mediaResult.value.media.bitrate / 1000) + " kbps." : "") +
        (mediaResult.value.media.codec ? " " + mediaResult.value.media.codec + "." : "") });
  } else {
    stages.push({ stage: "Temporary TikTok MP4", state: "skipped", detail: candidates.length ? "Recent samples were slideshows." : "The detector did not return a sample video." });
  }

  let settings, ledger;
  if (stateResult.status === "fulfilled") {
    const [config, jobs, detector] = stateResult.value;
    settings = config.value;
    ledger = jobs.value;
    const simulated = detectedIds.filter(id => /^\d{1,25}$/.test(id)).slice(0, 9)
      .map(id => ({ id, url: "https://www.tiktok.com/@repsscentral_/video/" + id, detectedAt: Date.now() }));
    enqueueDetected(ledger, [...(detector.value.detected || []), ...simulated], settings);
  } else {
    trace.failure("zernio.state", stateResult.reason);
  }
  for (const platform of platforms) {
    const stage = platform === "youtube" ? "YouTube Shorts" : "Instagram Reels";
    const config = settings?.[platform];
    const account = listing?.accounts.find(item => item.platform === platform &&
      (config?.accountId ? config.accountId === item.id : true));
    const pending = Object.values(ledger || {}).filter(job => {
      const target = job.targets[platform];
      return target && !completed.has(target.status) && isAuthorized(config, target);
    }).length;
    let state = "passed";
    let detail = pending + " candidate(s) would need processing. No post submitted.";
    if (!settings) {
      state = "failed";
      detail = "The publishing settings could not be read.";
    } else if (!config?.enabled) {
      state = "skipped";
      detail = "Automatic publishing is off." + (account ? " A connected account was found." : "");
    } else if (!account || listing.overLimit) {
      state = "failed";
      detail = "The configured destination is unavailable or over the free-tier limit.";
    } else if (!mediaResult.value) {
      state = "warning";
      detail += mediaResult.status === "rejected" ? " The sample MP4 check failed." : " No sample MP4 was available.";
    }
    trace.event("zernio." + platform + ".diagnostic", { state, enabled: Boolean(config?.enabled), pending });
    stages.push({ stage, state, detail });
  }
  return { stages };
}
