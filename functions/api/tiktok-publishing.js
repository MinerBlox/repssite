import { isAdmin } from "./catalog-index.js";
import { isScheduler } from "../../lib/tiktok-scheduler-auth.js";
import { traceFromRequest } from "../../lib/automation-observability.js";
import { lookupTikTokMetadata } from "./tiktok-meta.js";
import { detectionStateKey } from "../../lib/tiktok-detection.js";
import { platforms, listPublishingAccounts, zernioClient } from "../../lib/zernio.js";
import { inspectPublishing, processPublishing, publishingStatus, setPublishingPlatform } from "../../lib/tiktok-publishing.js";

function reply(status, data, headers = {}) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function onRequest({ request, env }) {
  if (!["GET", "POST"].includes(request.method)) {
    return reply(405, { error: "Use GET or POST." }, { Allow: "GET, POST" });
  }
  const scheduled = request.method === "POST" && await isScheduler(request, env.TIKTOK_CHECK_SECRET);
  if (!scheduled && !(await isAdmin(request))) return reply(401, { error: "Admin sign-in required." });
  const dryRun = request.headers.get("X-RepsCentral-Automation-Test") === "1";
  if (dryRun && !scheduled) return reply(403, { error: "The scheduler must authorise this test." });
  const trace = traceFromRequest(env, request);
  const bucket = env.CATALOG_INDEX_BUCKET;
  if (!bucket) return reply(503, { error: "Publishing storage is unavailable." });
  const detectionKey = detectionStateKey(request);
  const configured = Boolean(env.ZERNIO_API_KEY);
  const call = configured ? zernioClient(env.ZERNIO_API_KEY, fetch, trace) : null;

  try {
    if (dryRun) {
      const sampleId = request.headers.get("X-RepsCentral-TikTok-Sample");
      const detectedIds = (request.headers.get("X-RepsCentral-Detected-IDs") || "").split(",").slice(0, 9);
      return reply(200, await inspectPublishing({ bucket, detectionKey, call, sampleId, trace, detectedIds }));
    }
    if (request.method === "GET") {
      const data = await publishingStatus(bucket, detectionKey);
      if (configured && new URL(request.url).searchParams.has("accounts")) {
        data.connections = await listPublishingAccounts(call);
        trace.event("zernio.accounts", { connected: data.connections.accounts.length, overLimit: data.connections.overLimit });
      }
      return reply(200, { ...data, configured });
    }

    const input = scheduled ? { action: "run" } : await request.json().catch(() => null);
    if (!["settings", "retry", "run"].includes(input?.action)) return reply(400, { error: "Invalid publishing action." });
    if (input.action === "settings") {
      if (!platforms.includes(input.platform) || typeof input.enabled !== "boolean" ||
          (input.enabled && input.platform === "youtube" && !["private", "unlisted", "public"].includes(input.visibility))) {
        return reply(400, { error: "Invalid publishing settings." });
      }
      if (input.enabled && !configured) return reply(503, { error: "Set ZERNIO_API_KEY in Cloudflare Preview first." });
      await setPublishingPlatform(bucket, detectionKey, call, input.platform, input.enabled, input.visibility);
      return reply(200, { ...await publishingStatus(bucket, detectionKey), configured });
    }

    if (!configured) return reply(200, scheduled ? { processed: 0 } :
      { ...await publishingStatus(bucket, detectionKey), configured });
    if (input.action === "retry" && (!/^\d{1,25}$/.test(input.id || "") || !platforms.includes(input.platform))) {
      return reply(400, { error: "Invalid TikTok post or destination." });
    }
    const result = await processPublishing({
      bucket, detectionKey, call, lookupMetadata: lookupTikTokMetadata, trace,
      retry: input.action === "retry" ? input : undefined
    });
    if (result.busy) return reply(409, { error: "A publishing check is already running." });
    if (result.error) return reply(409, result);
    return reply(200, scheduled ? result : { ...await publishingStatus(bucket, detectionKey), configured, run: result });
  } catch (error) {
    trace.failure("zernio.publishing", error);
    return reply(503, { error: trace.clean(error.message || "Zernio publishing could not be checked.") });
  }
}
