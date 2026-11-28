import { fetchWithoutRedirect } from "./edge-fetch.js";

const api = "https://zernio.com/api/v1";
export const platforms = ["youtube", "instagram"];
const captionLimits = { youtube: 5000, instagram: 2200 };

function limitText(value, max) {
  return value.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

export function buildZernioPost(job, platform, target, now = Date.now()) {
  const content = limitText(job.caption, captionLimits[platform]);
  const title = limitText(job.caption.split(/\r?\n/).find(line => line.trim())?.replace(/[<>]/g, "").trim() ||
    "RepsCentral TikTok " + job.id, 100);
  const media = { type: "video", url: job.media.url };
  const account = { platform, accountId: target.accountId };
  if (platform === "youtube") {
    account.platformSpecificData = { title, visibility: target.visibility };
    if (job.media.thumbnail) media.thumbnail = job.media.thumbnail;
  } else if (job.media.thumbnail) {
    account.platformSpecificData = { instagramThumbnail: job.media.thumbnail };
  }
  return {
    content, mediaItems: [media], platforms: [account],
    externalId: externalId(job.id, platform),
    scheduledFor: new Date(now + 120_000).toISOString(), timezone: "UTC"
  };
}

export function externalId(id, platform) {
  return "repscentral-tiktok-" + id + "-" + platform;
}

export async function postIdempotencyKey(id, platform) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(externalId(id, platform))));
  digest[6] = (digest[6] & 15) | 64;
  digest[8] = (digest[8] & 63) | 128;
  const hex = [...digest.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
}

function retryDelay(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

export function zernioClient(key, request = fetch, trace) {
  return async (path, { body, idempotency, signal } = {}) => {
    const response = await fetchWithoutRedirect(api + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + key,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(idempotency ? { "Idempotency-Key": idempotency } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal || AbortSignal.timeout(10_000)
    }, request);
    trace?.event("zernio.http", {
      operation: path.split("?")[0].replace(/\/[a-f\d]{24}(?=\/|$)/ig, "/:post"),
      method: body === undefined ? "GET" : "POST", status: response.status
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const code = /^[\w-]{1,100}$/.test(data.code || "") ? data.code : "";
      const error = new Error("Zernio returned HTTP " + response.status + (code ? " (" + code + ")" : "") + ".");
      error.status = response.status;
      error.code = code;
      error.retryAfter = retryDelay(response.headers.get("Retry-After"));
      const existing = data.existingPostId || data.details?.existingPostId;
      if (/^[a-f\d]{24}$/i.test(existing || "")) error.existingPostId = existing;
      throw error;
    }
    return data;
  };
}

export async function listPublishingAccounts(call) {
  const data = await call("/accounts?status=connected&includeOverLimit=true&limit=3");
  if (!Array.isArray(data.accounts)) throw new Error("Zernio returned an invalid account list.");
  const overLimit = data.accounts.length > 2 || Boolean(data.pagination?.nextCursor);
  return {
    overLimit,
    accounts: data.accounts.filter(account => platforms.includes(account.platform) &&
      account.enabled !== false && account.isActive !== false && /^[a-f\d]{24}$/i.test(account._id || ""))
      .map(account => ({ id: account._id, platform: account.platform,
        label: account.displayName || account.username || account.platform }))
  };
}

function publicHttps(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

function trustedMediaHost(hostname) {
  return /(?:^|\.)(?:tikwm\.com|tiktokcdn(?:-[a-z]+)?\.com|tiktokv\.com|muscdn\.com|byteoversea\.com)$/i.test(hostname);
}

async function openTikTokAsset(value, signal, method = "GET") {
  let url = publicHttps(value);
  for (let i = 0; i < 4 && url && trustedMediaHost(url.hostname); i++) {
    const response = await fetch(url.href, { method, redirect: "manual", signal });
    if (response.ok) return response;
    const location = response.headers.get("Location");
    await response.body?.cancel().catch(() => {});
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    url = publicHttps(new URL(location, url).href);
  }
  throw new Error("The temporary TikTok media URL is unavailable.");
}

async function stageAsset(call, source, name, extensions, limit, signal, trace) {
  const remote = await openTikTokAsset(source, signal);
  const contentType = remote.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  const size = Number(remote.headers.get("Content-Length"));
  trace?.event("tiktok.media.fetch", { status: remote.status, bytes: size });
  try {
    if (!remote.body || !Object.hasOwn(extensions, contentType || "") ||
        !Number.isSafeInteger(size) || size < 1 || size > limit) {
      throw new Error("TikTok media has an unsupported format or file size.");
    }
    const upload = await call("/media/presign", {
      body: { filename: name + "." + extensions[contentType], contentType, size }, signal
    });
    const put = publicHttps(upload.uploadUrl);
    const publicUrl = publicHttps(upload.publicUrl);
    if (!put || !publicUrl || !put.hostname.endsWith(".r2.cloudflarestorage.com") ||
        publicUrl.hostname !== "media.zernio.com") throw new Error("Zernio returned invalid upload URLs.");
    const stream = new FixedLengthStream(size);
    const abort = new AbortController();
    const transferSignal = AbortSignal.any([signal, abort.signal]);
    const pipe = remote.body.pipeTo(stream.writable, { signal: transferSignal });
    const transfer = fetchWithoutRedirect(put.href, {
      method: "PUT", headers: { "Content-Type": contentType },
      body: stream.readable, signal: transferSignal
    }).then(response => {
      trace?.event("zernio.media.transfer", { status: response.status });
      if (!response.ok) throw Object.assign(new Error("Zernio media transfer returned HTTP " + response.status + "."), { status: response.status });
    });
    try {
      await Promise.all([pipe, transfer]);
    } finally {
      abort.abort();
    }
    return publicUrl.href;
  } finally {
    if (!remote.body?.locked) await remote.body?.cancel().catch(() => {});
  }
}

export async function stageTikTokMedia(call, id, media, thumbnailUrl, signal, trace) {
  const url = await stageAsset(call, media.videoUrl, "tiktok-" + id,
    { "video/mp4": "mp4", "application/octet-stream": "mp4" }, 95 * 1024 * 1024, signal, trace);
  let thumbnail = "";
  if (thumbnailUrl) {
    try {
      thumbnail = await stageAsset(call, thumbnailUrl, "tiktok-cover-" + id,
        { "image/jpeg": "jpg", "image/png": "png" }, 2 * 1024 * 1024,
        AbortSignal.any([signal, AbortSignal.timeout(5000)]), trace);
    } catch (error) {
      trace?.failure("zernio.cover", error);
      // A supported cover is optional. An unavailable cover must not block the video.
    }
  }
  return { url, thumbnail, stagedAt: Date.now() };
}

export async function inspectTikTokMp4(media, signal, trace) {
  if (!media || media.images?.length || !media.videoUrl || media.expiresAt <= Date.now()) {
    throw new Error("The temporary TikTok MP4 is unavailable.");
  }
  const response = await openTikTokAsset(media.videoUrl, signal, "HEAD");
  const mime = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  const bytes = Number(response.headers.get("Content-Length"));
  trace?.event("tiktok.mp4.http", { status: response.status, bytes });
  if (!["video/mp4", "application/octet-stream"].includes(mime) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 95 * 1024 * 1024) {
    throw new Error("The temporary video has an unsupported format or size.");
  }
  return { status: response.status, bytes };
}
