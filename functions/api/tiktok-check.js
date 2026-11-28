import { isScheduler } from "../../lib/tiktok-scheduler-auth.js";
import { traceFromRequest } from "../../lib/automation-observability.js";
import { isAdmin } from "./catalog-index.js";
import { runTikTokDetection } from "../../lib/run-tiktok-detection.js";
import { detectionStateKey } from "../../lib/tiktok-detection.js";

function reply(status, body, headers = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function onRequest({ request, env }) {
  if (request.method !== "POST") return reply(405, { error: "Use POST." }, { Allow: "POST" });
  const scheduled = await isScheduler(request, env.TIKTOK_CHECK_SECRET);
  if (!scheduled && !(await isAdmin(request))) return reply(401, { error: "Admin sign-in required." });
  const dryRun = request.headers.get("X-RepsCentral-Automation-Test") === "1";
  if (dryRun && !scheduled) return reply(403, { error: "The scheduler must authorise this test." });
  if (!env.CATALOG_INDEX_BUCKET) return reply(503, { error: "TikTok detection storage is unavailable." });
  const trace = traceFromRequest(env, request);
  trace.event("tiktok.check.start", { scheduled, dryRun });

  try {
    const adminToken = scheduled ? "" : request.headers.get("Authorization").slice(7).trim();
    const result = await runTikTokDetection({ env, stateKey: detectionStateKey(request), trace, dryRun, adminToken });
    if (result.busy) return reply(409, { error: "A TikTok check is already running." });
    const status = dryRun ? 200 : !result.feedAvailable ? 502 : result.failed ? 503 : 200;
    trace.event("tiktok.check.finish", { status, dryRun });
    return reply(status, result);
  } catch (error) {
    trace.failure("tiktok.check", error);
    return reply(503, { error: "Could not finish the TikTok check. Try again later." });
  }
}
