import { acquireLease, releaseLease, detectTikTokPosts, existingThroughId } from "./tiktok-detection.js";
import { fetchTemporaryTikTokMedia } from "./tiktok-media.js";
import { platforms, buildZernioPost, externalId, postIdempotencyKey, listPublishingAccounts, stageTikTokMedia } from "./zernio.js";

const minute = 60_000;
const safeReplayWindow = 23 * 60 * minute;
const maxWorkPerCheck = 4;
const maxPlatformRetries = 3;
const transient = new Set(["system_error", "platform_error", "platform_rate_limit",
  "platformratelimit", "quota_exhausted", "unknown"]);
const completed = new Set(["published", "cancelled", "skipped", "review"]);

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
    settings: Object.fromEntries(platforms.map(platform => [platform, config.value[platform] || { enabled: false }])),
    jobs: latest.map(job => ({
      id: job.id, url: job.url, caption: job.caption, detectedAt: job.detectedAt,
      targets: Object.fromEntries(Object.entries(job.targets).map(([platform, target]) => [platform, {
        status: !target.postId && !isAuthorized(config.value[platform], target) && !completed.has(target.status)
          ? "paused" : target.status,
        error: target.error, link: target.link,
        retryable: Boolean(target.status === "failed" &&
          isAuthorized(config.value[platform], target))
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

function failLater(target, error) {
  const ambiguous = !error.status || error.status >= 500 || error.status === 409 || error.status === 429;
  target.status = target.postId ? "submitted" : ambiguous ? "queued" : "failed";
  target.error = error.message;
  target.nextAt = Date.now() + Math.max(15 * minute, error.retryAfter || 0);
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

async function stageVideo(call, job, lookupMetadata, fetchMedia, stageMedia, signal) {
  if (job.media?.stagedAt > Date.now() - 6 * 24 * 60 * minute) return;
  const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(6500)]);
  const [metadata, media] = await Promise.all([lookupMetadata(job.url, lookupSignal), fetchMedia(job.url, lookupSignal)]);
  if (!metadata || (metadata.postId && metadata.postId !== job.id)) throw new Error("TikTok caption and cover are unavailable.");
  if (media?.images?.length) throw new Error("This TikTok is a slideshow. A video MP4 is required.");
  if (!media?.videoUrl || media.expiresAt <= Date.now()) throw new Error("The temporary TikTok MP4 is unavailable.");
  job.caption = metadata.caption || "";
  job.videoInfo = { ...metadata.videoInfo, duration: metadata.videoInfo?.duration || media.duration || 0 };
  job.media = await stageMedia(call, job.id, media, metadata.thumbnailUrl, signal);
}

export async function processPublishing({
  bucket, detectionKey, call, lookupMetadata, fetchMedia = fetchTemporaryTikTokMedia,
  stageMedia = stageTikTokMedia, retry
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
    if (retry && (!manual || manual.target.status !== "failed" ||
        !isAuthorized(config.value[manual.platform], manual.target))) {
      return { error: "This destination does not have a failed post you can retry." };
    }

    const due = manual ? [manual] : candidates.filter(({ target, platform }) => {
      if (completed.has(target.status) || target.nextAt > Date.now()) return false;
      const authorized = isAuthorized(config.value[platform], target);
      return target.status === "submitted" || (authorized && (target.status === "queued" ||
        target.status === "failed" && target.postId && transient.has(target.remoteCategory) &&
          (target.retries || 0) < maxPlatformRetries));
    }).slice(0, maxWorkPerCheck);
    if (!due.length) return { processed: 0 };
    const signal = AbortSignal.timeout(42_000);
    let listing;
    const canSend = async (platform, target) => {
      const current = await read(bucket, settings, {});
      if (!isAuthorized(current.value[platform], target)) return false;
      listing ||= await listPublishingAccounts(call);
      if (listing.overLimit) throw new Error("More than two Zernio accounts are connected. Publishing is paused.");
      if (!listing.accounts.some(account => account.id === target.accountId && account.platform === platform)) {
        throw new Error("Reconnect the original destination account in Zernio.");
      }
      return true;
    };
    let processed = 0;
    for (const { job, platform, target } of due) {
      if (signal.aborted) break;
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
            await stageVideo(call, job, lookupMetadata, fetchMedia, stageMedia, signal);
            if (!(await canSend(platform, target))) continue;
            if (platform === "youtube" && (job.videoInfo?.duration > 180 ||
                (job.videoInfo?.height && job.videoInfo.width > job.videoInfo.height))) {
              target.status = "skipped";
              target.error = "YouTube Shorts requires a square or vertical video up to three minutes.";
              await save();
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
        failLater(target, error);
      }
      await save();
      processed++;
    }
    return { processed };
  } finally {
    await releaseLease(bucket, lockKey, lease);
  }
}
