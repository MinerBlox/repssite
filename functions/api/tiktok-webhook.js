import { lookupTikTokMetadata, validateTikTokUrl } from "./tiktok-meta.js";
import { queueTikTokDraft, webhookFirestore } from "../../lib/tiktok-drafts.js";

const maxBodyBytes = 4096;

function reply(status, body, headers = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

async function authorized(request, secret) {
  const value = request.headers.get("Authorization") || "";
  if (!value.startsWith("Bearer ") || value.length > 512) return false;
  const encoder = new TextEncoder();
  const [supplied, expected] = await Promise.all([value.slice(7), secret].map(
    text => crypto.subtle.digest("SHA-256", encoder.encode(text)).then(hash => new Uint8Array(hash))
  ));
  return supplied.reduce((difference, byte, index) => difference | (byte ^ expected[index]), 0) === 0;
}

async function readWebhookBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let byteLength = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      byteLength += value.byteLength;
      if (byteLength > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function postId(url) {
  return new URL(url).pathname.match(/\/(?:video|photo)\/(\d+)\/?$/i)?.[1] || "";
}

function withoutTracking(url) {
  const clean = new URL(url);
  clean.search = "";
  return clean.href;
}

export async function onRequest({ request, env }) {
  if (request.method !== "POST") {
    return reply(405, { error: "Use POST." }, { Allow: "POST" });
  }
  const secret = env.TIKTOK_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    return reply(503, { error: "TikTok webhook is not configured." });
  }
  if (!(await authorized(request, secret))) {
    return reply(401, { error: "Invalid webhook authorization." }, { "WWW-Authenticate": "Bearer" });
  }
  const type = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return reply(415, { error: "Send application/json." });
  if (Number(request.headers.get("Content-Length")) > maxBodyBytes) {
    return reply(413, { error: "Request body is too large." });
  }
  const body = await readWebhookBody(request);
  if (body === undefined) return reply(413, { error: "Request body is too large." });
  const validated = typeof body?.url === "string" && validateTikTokUrl(body.url);
  if (!validated) return reply(400, { error: "Send a valid public TikTok post URL in the url field." });
  if (!env.FIREBASE_WEB_API_KEY || !env.FIREBASE_SYNC_EMAIL || !env.FIREBASE_SYNC_PASSWORD) {
    return reply(503, { error: "Firebase access for the webhook is not configured." });
  }

  const submittedUrl = withoutTracking(validated);
  const deadline = AbortSignal.timeout(10_000);
  let metadata;
  const loadMetadata = () => metadata ||= lookupTikTokMetadata(submittedUrl, AbortSignal.timeout(5_500));
  try {
    const id = postId(submittedUrl) || (await loadMetadata())?.postId;
    if (!/^\d+$/.test(id || "")) return reply(502, { error: "Could not resolve the TikTok post ID." });
    const store = await webhookFirestore(env, deadline);
    const resolvePost = async () => {
      const details = await loadMetadata();
      if (!details?.thumbnailUrl || (details.postId && details.postId !== id)) {
        throw new Error("TIKTOK_METADATA_UNAVAILABLE");
      }
      return {
        id,
        tiktokUrl: withoutTracking(validateTikTokUrl(details.url) || submittedUrl),
        caption: details.caption || "",
        thumbnailUrl: details.thumbnailUrl,
        suggestedTitle: details.title || "",
        postedAt: 0
      };
    };
    let created;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        created = await queueTikTokDraft(store, id, resolvePost);
        break;
      } catch (error) {
        if (attempt || error.status !== 409) throw error;
      }
    }
    return reply(created ? 201 : 200, {
      ok: true, status: created ? "awaiting_confirmation" : "duplicate", tiktokId: id,
      ...(created ? { draftId: "tiktok-" + id } : {})
    });
  } catch (error) {
    if (error.message === "TIKTOK_METADATA_UNAVAILABLE") {
      return reply(502, { error: "TikTok did not return usable post metadata. Try again later." });
    }
    console.error("TikTok webhook import failed", error.message);
    return reply(503, { error: "Could not save the TikTok draft. Try again later." });
  }
}
