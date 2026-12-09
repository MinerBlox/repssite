import { fetchWithoutRedirect } from "./edge-fetch.js";
export const tikwmOrigin = "https://www.tikwm.com";
const unknownLifetime = 15 * 60 * 1000;
const refreshBuffer = 60 * 1000;

function safeUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value, tikwmOrigin);
    return url.protocol === "https:" && !url.username && !url.password && !url.port ? url.href : "";
  } catch {
    return "";
  }
}

function expiry(value, now) {
  const url = new URL(value);
  // Signed TikTok MP4 routes put Unix seconds in hex after the path signature.
  const signedPath = /(?:^|\.)tiktokcdn(?:-[a-z]+)?\.com$/i.test(url.hostname)
    && url.pathname.match(/^\/[a-f\d]{32}\/([a-f\d]{8})\/video\//i);
  const deadlines = signedPath ? [parseInt(signedPath[1], 16) * 1000] : [];
  for (const key of ["x-expires", "Expires", "expires", "expire"]) {
    const seconds = url.searchParams.get(key);
    if (/^\d{10}$/.test(seconds)) deadlines.push(Number(seconds) * 1000);
  }
  return deadlines.length ? Math.min(...deadlines) : now + unknownLifetime;
}

export function normalizeTikTokMedia(key, data, now = Date.now()) {
  const images = Array.isArray(data?.images) ? data.images.map(safeUrl).filter(Boolean) : [];
  const isPhoto = new URL(key).pathname.includes("/photo/") || Boolean(data?.images?.length);
  const videoUrl = images.length || isPhoto ? "" : safeUrl(data?.play) || safeUrl(data?.hdplay);
  if (!videoUrl && !images.length) return null;
  const audioUrl = images.length ? safeUrl(data?.music || data?.music_info?.play || data?.audioUrl) : "";
  const authorAvatar = safeUrl(data?.author?.avatar || data?.authorAvatar);
  const authorHandle = String(data?.author?.unique_id || data?.authorHandle || "");
  const authorName = String(data?.author?.nickname || data?.authorName || "");
  const links = videoUrl ? [videoUrl] : [...images, ...(audioUrl ? [audioUrl] : [])];
  const expiresAt = Math.min(...links.map(url => expiry(url, now))) - refreshBuffer;
  return { videoUrl, images, audioUrl, authorAvatar, authorHandle, authorName, expiresAt };
}

export function signedVideoKey(value) {
  const url = safeUrl(value);
  if (!url) return "";
  const parsed = new URL(url);
  if (!/(?:^|\.)tiktokcdn(?:-[a-z]+)?\.com$/i.test(parsed.hostname) || parsed.searchParams.has("video_id")) return "";
  return parsed.pathname.match(/^\/[a-f\d]{32}\/[a-f\d]{8}\/video\/tos\/[\w-]+\/[\w-]+\/([\w-]+)\/?$/i)?.[1] || "";
}

export function officialVideoKey(value) {
  const url = safeUrl(value);
  if (!url) return "";
  const parsed = new URL(url);
  const path = parsed.pathname.match(/\/video\/tos\/[\w-]+\/[\w-]+\/([\w-]+)(?:\/|$)/i)?.[1];
  return path || parsed.searchParams.get("video_id") || "";
}

export function isTikTokAsset(value) {
  const url = safeUrl(value);
  return Boolean(url && /(?:^|\.)tiktokcdn(?:-[a-z]+)?\.com$/i.test(new URL(url).hostname));
}

export function normalizeSharedSlideshow(source, payload) {
  if (!Array.isArray(payload?.images) || !payload.images.length || payload.images.length > 35) return null;
  if (!payload.images.every(isTikTokAsset) || (payload.audioUrl && !isTikTokAsset(payload.audioUrl))) return null;
  const authorAvatar = isTikTokAsset(payload.authorAvatar) ? payload.authorAvatar : "";
  return normalizeTikTokMedia(source, { ...payload, authorAvatar });
}

export async function fetchTikWMData(source, signal, trace, { hd = true, request = fetch } = {}) {
  const response = await fetchWithoutRedirect(tikwmOrigin + "/api/", {
    method: "POST",
    headers: { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(hd ? { url: source, hd: "1" } : { url: source }).toString(),
    credentials: "omit",
    signal
  }, request);
  trace?.event("tiktok.mp4.provider_http", { status: response.status, retryAfter: response.headers.get("Retry-After") });
  if (!response.ok) return null;
  const result = await response.json();
  trace?.event("tiktok.mp4.provider_result", {
    providerCode: /^-?\d{1,8}$/.test(String(result.code)) ? Number(result.code) : undefined,
    hasVideo: Boolean(result.data?.play || result.data?.hdplay),
    isSlideshow: Boolean(result.data?.images?.length)
  });
  if (String(result.code) !== "0") {
    if (trace && /free api limit|too many requests/i.test(String(result.msg || ""))) {
      throw Object.assign(new Error("TikWM’s playback API limit was reached."), { status: 429, providerLimited: true });
    }
    return null;
  }
  return result.data || null;
}

export async function fetchTemporaryTikTokMedia(source, signal, trace, options) {
  const data = await fetchTikWMData(source, signal, trace, options);
  const media = normalizeTikTokMedia(source, data);
  if (!media) return null;
  return { ...media, duration: Number(data?.duration) || 0 };
}
