import { fetchTikTokVideoVariants } from "../functions/api/tiktok-meta.js";
import { fetchTikWMData, normalizeTikTokMedia } from "./tiktok-media.js";
import { findSharedTikTokMp4 } from "./tiktok-playback-store.js";
import { fetchWatchWithoutAppMp4, openTikTokAsset } from "./tiktok-video-source.js";
import { mp4VideoInfo } from "./mp4-video-info.js";

export const publishingMp4Limit = 300_000_000;
const maxRequests = 22;
const prefixSize = 32 * 1024;
const overflowSize = 128 * 1024;

function limitSignal(signal, ms) {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

async function readRange(url, offset, limit, signal, request) {
  const response = await openTikTokAsset(url, signal, { range: "bytes=" + offset + "-" + (offset + limit - 1), request });
  const mime = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  const range = response.headers.get("Content-Range")?.match(/^bytes (\d+)-\d+\/(\d+)$/i);
  const size = Number(response.status === 206 ? range?.[2] : response.headers.get("Content-Length"));
  if (!response.body || (mime && !["video/mp4", "application/octet-stream"].includes(mime)) ||
      !Number.isSafeInteger(size) || size < 1 || size > publishingMp4Limit ||
      (response.status === 206 ? Number(range?.[1]) !== offset : offset !== 0)) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error("The publishing source did not return a usable MP4 range or file size."), { status: response.status });
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(Math.min(limit, size - offset));
  let read = 0;
  try {
    while (read < bytes.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, bytes.length - read);
      bytes.set(chunk, read);
      read += chunk.length;
    }
    return { bytes: bytes.subarray(0, read), size, status: response.status, mime };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function inspectMp4(url, signal, request) {
  const first = await readRange(url, 0, prefixSize, signal, request);
  let info = mp4VideoInfo(first.bytes);
  if (!first.bytes.length || (!info.hasFileType && first.mime !== "video/mp4")) {
    throw new Error("The publishing source did not return MP4 bytes.");
  }
  const offset = info.movieOffset ?? info.nextOffset;
  if (!info.width && Number.isInteger(offset) && offset >= 0 && offset + 8 < first.size) {
    try {
      const extra = await readRange(url, offset, overflowSize, signal, request);
      if (extra.size === first.size) info = mp4VideoInfo(extra.bytes);
    } catch {
      // A valid file can still be used when the CDN cannot expose its metadata range.
    }
  }
  return { ...info, size: first.size, status: first.status };
}

function pixels(value) {
  return (value.width || 0) * (value.height || 0);
}

function rank(left, right) {
  return pixels(right) - pixels(left) ||
    (right.bitrate || 0) - (left.bitrate || 0) ||
    Number(right.codec === "H.264") - Number(left.codec === "H.264") ||
    Number(Boolean(left.watermarked)) - Number(Boolean(right.watermarked));
}

export async function selectPublishingTikTokMp4(bucket, source, signal, trace, {
  request = fetch, budget = { remaining: maxRequests }
} = {}) {
  const bounded = (url, init) => {
    if (budget.remaining <= 0) throw new Error("Publishing MP4 request budget exhausted.");
    budget.remaining--;
    return request(url, init);
  };
  const settled = await Promise.allSettled([
    fetchTikTokVideoVariants(source, limitSignal(signal, 7_000), bounded),
    fetchTikWMData(source, limitSignal(signal, 14_000), trace, { request: bounded }),
    fetchWatchWithoutAppMp4(source, limitSignal(signal, 14_000), trace, bounded),
    findSharedTikTokMp4(bucket, source)
  ]);
  const [official, tikwm, fallback, cached] = settled.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    trace?.failure(["publishing.variants.tiktok", "publishing.variants.tikwm", "publishing.variants.watchwithoutapp",
      "publishing.variants.playback_cache"][index], result.reason);
    return null;
  });
  if (new URL(source).pathname.includes("/photo/") || tikwm?.images?.length) {
    throw Object.assign(new Error("This TikTok is a slideshow. A video MP4 is required."), { slideshow: true });
  }

  const rankedOfficial = (official || []).sort((left, right) =>
    right.hintWidth * right.hintHeight - left.hintWidth * left.hintHeight || right.hintBitrate - left.hintBitrate);
  const bestOfficial = rankedOfficial.shift();
  const variants = [
    { provider: "TikWM HD", urls: [tikwm?.hdplay], duration: Number(tikwm?.duration) },
    bestOfficial,
    { provider: "WatchWithoutApp", urls: [fallback?.videoUrl] },
    { provider: "TikWM", urls: [tikwm?.play], duration: Number(tikwm?.duration) },
    { provider: "Shared playback cache", urls: [cached?.videoUrl], duration: cached?.duration },
    ...rankedOfficial,
    { provider: "TikWM watermarked", urls: [tikwm?.wmplay], duration: Number(tikwm?.duration), watermarked: true }
  ].filter(variant => variant?.urls.some(Boolean));

  const seen = new Set();
  async function inspectVariant(variant) {
    // Alternate URLs for the same TikTok encode are delivery mirrors.
    for (const url of variant.urls.filter(Boolean)) {
      if (signal.aborted || budget.remaining <= 0) break;
      const media = normalizeTikTokMedia(source, { play: url });
      if (!media?.videoUrl || media.expiresAt <= Date.now() || seen.has(media.videoUrl)) continue;
      seen.add(media.videoUrl);
      try {
        const info = await inspectMp4(media.videoUrl, limitSignal(signal, 4_500), bounded);
        if (info.codec && !["H.264", "HEVC"].includes(info.codec)) continue;
        const duration = info.duration || variant.duration || 0;
        const bitrate = info.videoBitrate || (duration > 0 ? Math.round(info.size * 8 / duration) : 0);
        return { ...media, ...variant, ...info, duration, bitrate,
          bitrateSource: info.videoBitrateSource || (bitrate ? "file size / duration" : "unknown") };
      } catch (error) {
        trace?.failure("publishing.variant_probe", error);
      }
    }
    return null;
  }

  const verified = [];
  for (let i = 0; i < variants.length && !signal.aborted && budget.remaining > 0; i += 3) {
    verified.push(...(await Promise.all(variants.slice(i, i + 3).map(inspectVariant))).filter(Boolean));
  }
  const chosen = verified.sort(rank).find(candidate => candidate.expiresAt > Date.now());
  if (!chosen) throw new Error("No usable TikTok MP4 was available for publishing.");
  const { videoUrl, expiresAt, width, height, bitrate, bitrateSource, codec, size, duration, provider, status } = chosen;
  trace?.event("publishing.mp4_selected", { postId: new URL(source).pathname.match(/\/video\/(\d+)/)?.[1],
    provider, width, height, bitrate, bitrateSource, codec, bytes: size,
    variants: variants.length, verified: verified.length, budgetExhausted: budget.remaining <= 0 });
  const requestedId = new URL(source).pathname.match(/\/video\/(\d+)/)?.[1];
  const fallbackMetadata = requestedId && String(tikwm?.id || "") === requestedId ? tikwm : null;
  const caption = typeof fallbackMetadata?.title === "string" ? fallbackMetadata.title.trim() : "";
  const cover = fallbackMetadata?.cover || fallbackMetadata?.origin_cover || "";
  let thumbnailUrl = "";
  try { const u = new URL(cover, "https://www.tikwm.com"); if (cover && u.protocol === "https:" && !u.username && !u.password && !u.port && /(?:^|\.)(?:tikwm\.com|tiktokcdn(?:-[a-z]+)?\.com|tiktokv\.com|muscdn\.com|byteoversea\.com)$/i.test(u.hostname)) thumbnailUrl = u.href; } catch {}
  return { media: { videoUrl, expiresAt, width, height, duration, bitrate, codec, size, provider, caption, thumbnailUrl }, status, bytes: size, retrieval: provider };
}

export function publishingMediaLookup(bucket) {
  const budget = { remaining: maxRequests };
  return (source, signal, trace) => selectPublishingTikTokMp4(bucket, source, signal, trace, { budget })
    .then(result => result.media);
}
