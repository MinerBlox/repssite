import { isAdmin } from "./catalog-index.js";
import { lookupTikTokMetadata } from "./tiktok-meta.js";
import { openTikTokDraftStore, queueTikTokDrafts } from "../../lib/tiktok-drafts.js";
import { checkTikTokUploads } from "../../lib/tiktok-detection.js";

function reply(status, body, headers = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

async function isScheduler(request, secret) {
  const value = request.headers.get("X-RepsCentral-TikTok-Check") || "";
  if (!value || value.length > 512 || typeof secret !== "string" || secret.length < 32) return false;
  const encoder = new TextEncoder();
  const [supplied, expected] = await Promise.all([value, secret].map(
    text => crypto.subtle.digest("SHA-256", encoder.encode(text)).then(hash => new Uint8Array(hash))
  ));
  return supplied.reduce((difference, byte, index) => difference | (byte ^ expected[index]), 0) === 0;
}

function stateKey(request) {
  const host = new URL(request.url).hostname;
  const production = ["repscentral.com", "www.repscentral.com", "repscentral.pages.dev"].includes(host);
  return "private/tiktok-detection/" + (production ? "production" : "preview") + ".json";
}

export async function onRequest({ request, env }) {
  if (request.method !== "POST") return reply(405, { error: "Use POST." }, { Allow: "POST" });
  const scheduled = await isScheduler(request, env.TIKTOK_CHECK_SECRET);
  if (!scheduled && !(await isAdmin(request))) return reply(401, { error: "Admin sign-in required." });
  if (!env.CATALOG_INDEX_BUCKET) return reply(503, { error: "TikTok detection storage is unavailable." });
  if (scheduled && (!env.FIREBASE_WEB_API_KEY || !env.FIREBASE_SYNC_EMAIL || !env.FIREBASE_SYNC_PASSWORD)) {
    return reply(503, { error: "Firebase access for scheduled checks is not configured." });
  }

  try {
    const adminToken = scheduled ? "" : request.headers.get("Authorization").slice(7).trim();
    const result = await checkTikTokUploads({
      bucket: env.CATALOG_INDEX_BUCKET,
      stateKey: stateKey(request),
      async importDrafts(candidates) {
        const deadline = AbortSignal.timeout(40_000);
        const store = await openTikTokDraftStore(env, deadline, adminToken);
        return queueTikTokDrafts(store, candidates, async ({ id, url }) => {
          const signal = AbortSignal.any([deadline, AbortSignal.timeout(6_000)]);
          const details = await lookupTikTokMetadata(url, signal);
          if (!details?.thumbnailUrl || (details.postId && details.postId !== id)) return null;
          return {
            id, tiktokUrl: url, caption: details.caption || "",
            thumbnailUrl: details.thumbnailUrl, suggestedTitle: details.title || "", postedAt: 0
          };
        });
      }
    });
    if (result.busy) return reply(409, { error: "A TikTok check is already running." });
    const status = !result.feedAvailable ? 502 : result.failed ? 503 : 200;
    return reply(status, result);
  } catch (error) {
    console.error("TikTok check failed:", error.message);
    return reply(503, { error: "Could not finish the TikTok check. Try again later." });
  }
}
