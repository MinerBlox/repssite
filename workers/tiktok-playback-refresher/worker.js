import { onRequestGet as publishedVideoFeed } from "../../functions/api/videos-feed.js";
import { playbackCacheInput } from "../../lib/tiktok-playback-store.js";
import { resolveTikTokMp4 } from "../../lib/tiktok-video-source.js";

const minute = 60_000;
const interval = 5 * minute;
const stateKey = "private/tiktok-playback-refresher/v1.json";
const stateVersion = 2;
const leaseTime = 3 * minute;
const maxChecks = 50;
const maxLookups = 10;
const runTimeLimit = 130_000;
const maxProviderRequests = 24;

function conditions(etag) {
  return new Headers(etag ? { "If-Match": etag } : { "If-None-Match": "*" });
}

export function refreshWindow(lifetime) {
  if (lifetime > 30 * minute) return 30 * minute;
  return Math.min(lifetime / 2, Math.max(interval, lifetime / 3));
}

function nextRefresh(expiresAt, cachedAt) {
  return expiresAt - refreshWindow(Math.max(0, expiresAt - cachedAt));
}

function nextRetry(failures, currentExpiry, now) {
  const delay = Math.min(60 * minute, interval * 2 ** Math.min(failures - 1, 4));
  return currentExpiry > now ? Math.min(now + delay, currentExpiry) : now + delay;
}

function replacementRejection(candidate, current, now) {
  if (!Number.isFinite(candidate.expiresAt) || candidate.expiresAt <= now) return "Replacement is expired or has no valid expiry.";
  if (!current) return "";
  if (candidate.expiresAt <= current.expiresAt) return "Replacement expires no later than the cached URL.";
  if (current.expiresAt > now && candidate.videoUrl === current.videoUrl) return "Provider returned the same still-current URL.";
  return "";
}

function cleanReason(value) {
  return String(value || "")
    .replace(/https?:\/\/[^\s)]+/gi, "[url]")
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, "[redacted]")
    .replace(/\b(?:authorization|password|api[_ -]?key|token|secret|signature|cookie)\s*[:=]\s*[^\s,;]+/gi, "[redacted]")
    .replace(/[A-Za-z0-9_%=-]{28,}(?:\.[A-Za-z0-9_%=-]+)*/g, "[redacted]")
    .replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 240);
}

function providerFor(input) {
  const host = new URL(input).hostname;
  if (host === "www.watchwithoutapp.com") return "WatchWithoutApp";
  if (host === "www.tikwm.com") return "TikWM";
  if (host === "www.tiktok.com") return "TikTok";
  return "TikTok CDN";
}

function auditDate(value) {
  return Number.isFinite(value) && value > 0 && value < 8.64e15 ? new Date(value).toISOString() : null;
}

function logAttempt(videoId, currentExpiry, audit) {
  return (stage, detail) => {
    const entry = { videoId, stage, provider: detail.provider, status: detail.status,
      result: detail.result, reason: detail.reason ? cleanReason(detail.reason) : undefined,
      currentExpiresAt: auditDate(currentExpiry), replacementExpiresAt: auditDate(detail.replacementExpiresAt) };
    console.info("tiktok_playback_refresh_detail", entry);
    if (audit.length < 45) audit.push(entry);
  };
}

function rateLimitUntil(retryAfter, now) {
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return now + seconds * 1000;
  const date = Date.parse(retryAfter);
  return date > now ? date : now + 60 * minute;
}

function providerTrace(cooldowns, now) {
  function limit(provider, until) {
    cooldowns[provider] = Math.max(cooldowns[provider] || 0, until);
  }
  return {
    event(stage, { status, retryAfter }) {
      if (status !== 429) return;
      if (stage === "tiktok.mp4.provider_http") limit("tikwm", rateLimitUntil(retryAfter, now));
      if (stage === "tiktok.mp4.fallback_http") limit("watchwithoutapp", rateLimitUntil(retryAfter, now));
    },
    failure(stage, error) {
      if (error.providerLimited) limit("tikwm", now + 24 * 60 * minute);
      if (error.status !== 429) return;
      if (stage === "tiktok.mp4.tiktok" || stage === "tiktok.mp4.tiktok_cdn") limit("tiktok", rateLimitUntil(error.retryAfter, now));
      if (stage === "tiktok.mp4.watchwithoutapp" && !(cooldowns.watchwithoutapp > now)) {
        limit("watchwithoutapp", now + 60 * minute);
      }
    }
  };
}

function publishedPosts(videos) {
  const posts = [];
  for (const video of videos) {
    if (video.isActive === false || video.mediaUrl) continue;
    const entry = playbackCacheInput(video.id, video.tiktokUrl);
    if (entry && !new URL(entry.source).pathname.includes("/photo/")) posts.push({ ...entry, id: video.id });
  }
  return posts;
}

export async function refreshPlaybackUrls(env, { now = Date.now, request = fetch } = {}) {
  const bucket = env.CATALOG_INDEX_BUCKET;
  if (!bucket) throw new Error("Bind the existing CATALOG_INDEX_BUCKET to the playback refresher.");
  const saved = await bucket.get(stateKey);
  const state = saved ? await saved.json() : {};
  const started = now();
  if (state.leaseUntil > started) return { busy: true };

  const entries = Object.assign(Object.create(null), state.entries);
  const cooldowns = state.cooldowns || {};
  // Retry misses once on upgrade after correcting the previous provider deadlines.
  if (state.version !== stateVersion) {
    for (const entry of Object.values(entries)) {
      if (entry.failures > 0) Object.assign(entry, { failures: 0, nextAt: started });
    }
  }
  const lease = await bucket.put(stateKey, JSON.stringify({ version: stateVersion, entries, cooldowns, lastRun: state.lastRun, leaseUntil: started + leaseTime }), {
    onlyIf: conditions(saved?.httpEtag)
  });
  if (!lease) return { busy: true };

  const stats = { published: 0, checked: 0, refreshed: 0, deferred: 0, failed: 0, providerRequests: 0 };
  const audit = [];
  const refreshedLifetimes = [];
  let nextLookupAt = 0;

  try {
    // The same function serves /api/videos-feed. Calling it here reuses its R2 snapshot
    // and its normal refresh after Video Manager invalidates the feed.
    const feed = await publishedVideoFeed({ env });
    if (!feed.ok) throw new Error("Published video feed unavailable (HTTP " + feed.status + ").");
    const posts = publishedPosts((await feed.json()).videos);
    const ids = new Set(posts.map(post => post.id));
    for (const id of Object.keys(entries)) if (!ids.has(id)) delete entries[id];
    stats.published = posts.length;

    const due = posts.map(post => ({
      ...post, previous: entries[post.id]?.source === post.source ? entries[post.id] : null
    })).filter(post => !post.previous || post.previous.nextAt <= started)
      .sort((a, b) => (a.previous?.nextAt || 0) - (b.previous?.nextAt || 0));

    let lookups = 0;
    for (const post of due.slice(0, maxChecks)) {
      let current;
      let failures = post.previous?.failures || 0;
      const schedule = (nextAt, failureCount = 0) => {
        entries[post.id] = { source: post.source, nextAt, failures: failureCount };
      };
      try {
        const object = await bucket.get(post.key);
        stats.checked++;
        const record = object ? await object.json() : null;
        const at = now();
        if (record?.source === post.source) {
          if (record.media?.images?.length) {
            schedule(at + 24 * 60 * minute);
            continue;
          }
          if (record.media?.videoUrl && Number.isFinite(record.media.expiresAt)) current = record.media;
        }
        if (current) {
          const dueAt = nextRefresh(current.expiresAt, object.uploaded.getTime());
          if (dueAt > at) {
            schedule(dueAt);
            continue;
          }
        }

        const providerAvailable = provider => !(cooldowns[provider] > now());
        if (lookups >= maxLookups || stats.providerRequests >= maxProviderRequests ||
            now() - started >= runTimeLimit ||
            !["tikwm", "tiktok", "watchwithoutapp"].some(providerAvailable)) {
          stats.deferred++;
          continue;
        }
        lookups++;
        const delay = nextLookupAt - now();
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        nextLookupAt = now() + 1_100;
        const detail = logAttempt(post.id, current?.expiresAt, audit);
        const cooldownTrace = providerTrace(cooldowns, at);
        const trace = {
          event(stage, data) {
            cooldownTrace.event(stage, data);
            if (stage === "tiktok.mp4.provider_result" && Number.isInteger(data.providerCode) && data.providerCode !== 0) {
              detail("provider_rejected", { provider: "TikWM", status: 200, reason: "TikWM reported result code " + data.providerCode + "." });
            }
          },
          failure(stage, error) {
            cooldownTrace.failure(stage, error);
            detail("provider_failure", { provider: stage.replace("tiktok.mp4.", ""), status: error.status, reason: error.message });
          }
        };
        const remaining = Math.max(1, runTimeLimit - (now() - started));
        const { media, retrieval } = await resolveTikTokMp4(null, post.source, AbortSignal.timeout(Math.min(34_000, remaining)), trace, {
          request: async (input, init) => {
            if (stats.providerRequests >= maxProviderRequests) throw new Error("Refresh request budget exhausted.");
            stats.providerRequests++;
            const provider = providerFor(input);
            detail("provider_attempt", { provider });
            try {
              const response = await request(input, init);
              detail("provider_http", { provider, status: response.status,
                reason: response.ok ? undefined : "HTTP " + response.status + (response.statusText ? " " + response.statusText : "") });
              return response;
            } catch (error) {
              detail("provider_failure", { provider, status: error.status, reason: error.message });
              throw error;
            }
          },
          providerAvailable,
          preferWatchWithoutApp: true,
          watchTimeoutMs: 14_000,
          tikwmTimeoutMs: 16_000,
          playbackOnly: true,
          probeTimeoutMs: 6_000,
          diagnose: detail,
          acceptCandidate(candidate, provider) {
            const reason = replacementRejection(candidate, current, now());
            detail(reason ? "candidate_rejected" : "candidate_received", {
              provider, replacementExpiresAt: candidate.expiresAt, reason
            });
            return !reason;
          }
        });

        const refreshedAt = now();
        const rejection = replacementRejection(media, current, refreshedAt);
        if (rejection) {
          detail("candidate_rejected", { provider: retrieval, replacementExpiresAt: media.expiresAt, reason: rejection });
          throw new Error(rejection);
        }
        const replaced = await bucket.put(post.key, JSON.stringify({ source: post.source, media }), {
          onlyIf: conditions(object?.httpEtag),
          httpMetadata: { contentType: "application/json" }
        });
        if (!replaced) {
          // A visitor saved a link in the meantime. Reconsider that record next tick.
          detail("candidate_rejected", { provider: retrieval, replacementExpiresAt: media.expiresAt,
            reason: "The cache was updated concurrently." });
          schedule(refreshedAt);
          continue;
        }
        stats.refreshed++;
        const cachedAt = replaced.uploaded.getTime();
        refreshedLifetimes.push(media.expiresAt - cachedAt);
        detail("cache_updated", { provider: retrieval, replacementExpiresAt: media.expiresAt });
        schedule(nextRefresh(media.expiresAt, cachedAt));
      } catch (error) {
        if (error.slideshow) {
          schedule(now() + 24 * 60 * minute);
          continue;
        }
        stats.failed++;
        failures++;
        schedule(nextRetry(failures, current?.expiresAt, now()), failures);
        const detail = { videoId: post.id, stage: "refresh_failed", failures, status: error.status,
          reason: cleanReason(error.message), currentExpiresAt: auditDate(current?.expiresAt) };
        console.warn("tiktok_playback_refresh_retry", detail);
        if (audit.length < 45) audit.push(detail);
      }
    }
    stats.deferred += Math.max(0, due.length - maxChecks);
    return stats;
  } finally {
    const released = await bucket.put(stateKey, JSON.stringify({ version: stateVersion, entries, cooldowns,
      lastRun: { at: started, durationMs: now() - started, stats, refreshedLifetimes, audit }
    }), { onlyIf: conditions(lease.httpEtag) });
    if (!released) console.warn("tiktok_playback_refresh_lease_changed");
  }
}

// Scheduled by the five-minute Cron Trigger in wrangler.jsonc.
export default {
  async scheduled(controller, env) {
    const stats = await refreshPlaybackUrls(env);
    console.info("tiktok_playback_refresh", stats);
  }
};
