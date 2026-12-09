import { fetchWithoutRedirect } from "./edge-fetch.js";
import { fetchTikTokAvcSources } from "../functions/api/tiktok-meta.js";
import { fetchTemporaryTikTokMedia, normalizeTikTokMedia } from "./tiktok-media.js";
import { findSharedTikTokMp4 } from "./tiktok-playback-store.js";

export const tiktokMp4Limit = 95 * 1024 * 1024;

function trustedMediaUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const cdn = /(?:^|\.)(?:tikwm\.com|tiktokcdn(?:-[a-z]+)?\.com|tiktokv\.com|muscdn\.com|byteoversea\.com)$/i.test(url.hostname);
    const official = url.hostname === "www.tiktok.com" && url.pathname === "/aweme/v1/play/";
    const webCdn = /^v\d+-webapp-prime\.tiktok\.com$/i.test(url.hostname) && url.pathname.startsWith("/video/tos/");
    return cdn || official || webCdn ? url : null;
  } catch {
    return null;
  }
}

export async function openTikTokAsset(value, signal, { range = false, request = fetch } = {}) {
  let url = trustedMediaUrl(value);
  let status;
  for (let hop = 0; hop < 4 && url; hop++) {
    const response = await request(url, {
      redirect: "manual", signal, credentials: "omit",
      ...(range ? { headers: { Range: typeof range === "string" ? range : "bytes=0-31" } } : {})
    });
    status = response.status;
    if (response.ok) return response;
    const location = response.headers.get("Location");
    await response.body?.cancel().catch(() => {});
    if (![301, 302, 303, 307, 308].includes(status) || !location) break;
    url = trustedMediaUrl(location, url);
  }
  throw Object.assign(new Error("The temporary TikTok media URL could not be opened."), { status });
}

async function probeTikTokMp4(media, signal, trace, request, playbackOnly) {
  if (!media?.videoUrl || media.expiresAt <= Date.now()) {
    throw new Error("The temporary TikTok MP4 is missing or expired.");
  }
  const response = await openTikTokAsset(media.videoUrl, signal, { range: true, request });
  try {
    const mime = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    const range = response.headers.get("Content-Range")?.match(/^bytes 0-\d+\/(\d+)$/i);
    const bytes = Number(response.status === 206 ? range?.[1] : response.headers.get("Content-Length"));
    trace?.event("tiktok.mp4.http", { status: response.status, bytes });
    const knownSize = Number.isSafeInteger(bytes) && bytes > 0;
    const supportedMime = ["video/mp4", "application/octet-stream"].includes(mime);
    if (!response.body || (!playbackOnly && (!supportedMime || !knownSize || bytes > tiktokMp4Limit)) ||
        (playbackOnly && mime && !supportedMime)) {
      throw Object.assign(new Error("TikTok MP4 has an unsupported format or size."), { status: response.status });
    }
    const reader = response.body.getReader();
    try {
      const { value } = await reader.read();
      if (!value?.byteLength) throw new Error("The TikTok MP4 response had no video bytes.");
      if (playbackOnly && mime !== "video/mp4" &&
          (value[4] !== 102 || value[5] !== 116 || value[6] !== 121 || value[7] !== 112)) {
        throw Object.assign(new Error("The CDN response did not contain an MP4 file header."), { status: response.status });
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return { status: response.status, bytes };
  } finally {
    if (!response.body?.locked) await response.body?.cancel().catch(() => {});
  }
}

export async function fetchWatchWithoutAppMp4(source, signal, trace, request = fetch, diagnose) {
  const response = await fetchWithoutRedirect("https://www.watchwithoutapp.com/api/video-downloader", {
    method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ url: source }), credentials: "omit", signal
  }, request);
  trace?.event("tiktok.mp4.fallback_http", { status: response.status, retryAfter: response.headers.get("Retry-After") });
  if (!response.ok) {
    const size = Number(response.headers.get("Content-Length"));
    if (diagnose && size > 0 && size <= 4096 && response.headers.get("Content-Type")?.includes("application/json")) {
      const payload = await response.json().catch(() => ({}));
      const reason = [payload.error, payload.message, payload.msg].find(value => typeof value === "string");
      if (reason) diagnose("provider_rejected", { provider: "WatchWithoutApp", status: response.status, reason });
    } else {
      await response.body?.cancel().catch(() => {});
    }
    throw Object.assign(new Error("WatchWithoutApp did not return TikTok media."), { status: response.status });
  }
  const payload = await response.json();
  if (payload.success !== true || payload.data?.type !== "video" || !trustedMediaUrl(payload.data.videoUrl)) {
    diagnose?.("provider_rejected", { provider: "WatchWithoutApp", status: response.status,
      reason: payload.success !== true ? "Provider did not return a successful result." :
        payload.data?.type !== "video" ? "Provider result is not a video." : "Provider did not return a trusted media URL." });
    return null;
  }
  return normalizeTikTokMedia(source, { play: payload.data.videoUrl });
}

export async function resolveTikTokMp4(bucket, source, signal, trace, {
  request = fetch, providerAvailable = () => true, acceptCandidate = () => true,
  preferWatchWithoutApp = false, watchTimeoutMs = 6_500, tikwmTimeoutMs = 4_000, probeTimeoutMs = 3_500, playbackOnly = false, diagnose
} = {}) {
  const seen = new Set();
  let lastError;
  let slideshow = false;
  let tikwmLimited = false;

  async function check(media, retrieval) {
    if (media?.images?.length) slideshow = true;
    if (!media?.videoUrl) {
      diagnose?.("provider_rejected", { provider: retrieval, reason: media?.images?.length ? "Slideshow result." : "Provider returned no MP4 URL." });
      return null;
    }
    if (seen.has(media.videoUrl)) {
      diagnose?.("candidate_rejected", { provider: retrieval, replacementExpiresAt: media.expiresAt, reason: "Duplicate provider result." });
      return null;
    }
    if (!acceptCandidate(media, retrieval)) return null;
    seen.add(media.videoUrl);
    let result;
    try {
      result = await probeTikTokMp4(media, AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]), trace, request, playbackOnly);
      diagnose?.("mp4_validation", { provider: retrieval, status: result.status, replacementExpiresAt: media.expiresAt, result: "passed" });
    } catch (error) {
      diagnose?.("mp4_validation", { provider: retrieval, status: error.status, replacementExpiresAt: media.expiresAt,
        result: "failed", reason: error.message });
      throw error;
    }
    trace?.event("tiktok.mp4.resolved", { retrieval });
    return { media, ...result, retrieval };
  }

  async function trySource(name, resolve) {
    try {
      return await resolve();
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
      if (error.providerLimited) tikwmLimited = true;
      trace?.failure("tiktok.mp4." + name, error);
      return null;
    }
  }

  const cached = await trySource("shared_playback", async () =>
    check(await findSharedTikTokMp4(bucket, source), "shared playback cache"));
  if (cached) return cached;

  const watchWithoutApp = () => providerAvailable("watchwithoutapp") && trySource("watchwithoutapp", async () => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(watchTimeoutMs)]);
    return check(await fetchWatchWithoutAppMp4(source, deadline, trace, request, diagnose), "WatchWithoutApp fallback");
  });
  if (preferWatchWithoutApp) {
    const direct = await watchWithoutApp();
    if (direct) return direct;
  }

  const playback = providerAvailable("tikwm") && await trySource("tikwm", async () => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(tikwmTimeoutMs)]);
    return check(await fetchTemporaryTikTokMedia(source, deadline, trace, { request }), "TikWM playback");
  });
  if (playback) return playback;
  if (slideshow) throw Object.assign(new Error("This TikTok is a slideshow and has no video MP4."), { slideshow: true });

  const official = providerAvailable("tiktok") && await trySource("tiktok", async () => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const addresses = await fetchTikTokAvcSources(source, deadline, request);
    for (const url of addresses.filter(value => trustedMediaUrl(value)).slice(0, 3)) {
      const candidate = await trySource("tiktok_cdn", () =>
        check(normalizeTikTokMedia(source, { play: url }), "TikTok H.264 playback"));
      if (candidate) return candidate;
      if (!providerAvailable("tiktok")) break;
    }
    return null;
  });
  if (official) return official;

  if (!tikwmLimited && providerAvailable("tikwm")) {
    const standard = await trySource("tikwm_standard", async () => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
      return check(await fetchTemporaryTikTokMedia(source, deadline, trace, { hd: false, request }), "TikWM standard playback");
    });
    if (standard) return standard;
  }
  if (slideshow) throw Object.assign(new Error("This TikTok is a slideshow and has no video MP4."), { slideshow: true });

  const fallback = !preferWatchWithoutApp && await watchWithoutApp();
  if (fallback) return fallback;
  throw Object.assign(new Error("No playable MP4 was available from the shared cache or TikTok playback sources."), { status: lastError?.status });
}
