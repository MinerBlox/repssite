import { onRequestGet as publishedVideoFeed } from "../../functions/api/videos-feed.js";
import { playbackCacheInput } from "../../lib/tiktok-playback-store.js";
import { resolveTikTokMp4 } from "../../lib/tiktok-video-source.js";

const minute = 60_000;
const interval = 5 * minute;
const stateKey = "private/tiktok-playback-refresher/v1.json";
const leaseTime = 3 * minute;
const maxChecks = 50;
const maxLookups = 3;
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

function isImprovement(candidate, current, now) {
  return Number.isFinite(candidate.expiresAt) && candidate.expiresAt > now && (!current ||
    (candidate.expiresAt > current.expiresAt &&
      (candidate.videoUrl !== current.videoUrl || current.expiresAt <= now)));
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
  const lease = await bucket.put(stateKey, JSON.stringify({ entries, cooldowns, leaseUntil: started + leaseTime }), {
    onlyIf: conditions(saved?.httpEtag)
  });
  if (!lease) return { busy: true };

  const stats = { published: 0, checked: 0, refreshed: 0, deferred: 0, failed: 0, providerRequests: 0 };
  const boundedRequest = (input, init) => {
    if (stats.providerRequests >= maxProviderRequests) throw new Error("Refresh request budget exhausted.");
    stats.providerRequests++;
    return request(input, init);
  };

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
            !["tikwm", "tiktok", "watchwithoutapp"].some(providerAvailable)) {
          stats.deferred++;
          continue;
        }
        lookups++;
        const { media } = await resolveTikTokMp4(null, post.source, AbortSignal.timeout(20_000),
          providerTrace(cooldowns, at), {
            request: boundedRequest,
            providerAvailable,
            acceptCandidate: candidate => isImprovement(candidate, current, now())
          });

        const refreshedAt = now();
        if (!isImprovement(media, current, refreshedAt)) {
          throw new Error("A fresher playback URL was unavailable.");
        }
        const replaced = await bucket.put(post.key, JSON.stringify({ source: post.source, media }), {
          onlyIf: conditions(object?.httpEtag),
          httpMetadata: { contentType: "application/json" }
        });
        if (!replaced) {
          // A visitor saved a link in the meantime. Reconsider that record next tick.
          schedule(refreshedAt);
          continue;
        }
        stats.refreshed++;
        schedule(nextRefresh(media.expiresAt, replaced.uploaded.getTime()));
      } catch (error) {
        if (error.slideshow) {
          schedule(now() + 24 * 60 * minute);
          continue;
        }
        stats.failed++;
        failures++;
        schedule(nextRetry(failures, current?.expiresAt, now()), failures);
        console.warn("tiktok_playback_refresh_retry", { videoId: post.id, failures, status: error.status });
      }
    }
    stats.deferred += Math.max(0, due.length - maxChecks);
    return stats;
  } finally {
    const released = await bucket.put(stateKey, JSON.stringify({ entries, cooldowns }), { onlyIf: conditions(lease.httpEtag) });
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
