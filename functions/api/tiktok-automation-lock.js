import { acquireLease, releaseLease, detectionStateKey } from "../../lib/tiktok-detection.js";
import { isScheduler } from "../../lib/tiktok-scheduler-auth.js";
import { traceFromRequest } from "../../lib/automation-observability.js";

export async function onRequest({ request, env }) {
  const reply = (status, data) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return reply(405, { error: "Use POST." });
  if (!(await isScheduler(request, env.TIKTOK_CHECK_SECRET))) return reply(401, { error: "Scheduler authentication required." });
  const bucket = env.CATALOG_INDEX_BUCKET;
  if (!bucket) return reply(503, { error: "Scheduler lock storage is unavailable." });
  const trace = traceFromRequest(env, request);
  const lockKey = detectionStateKey(request) + ".automation-lock";
  const input = await request.json().catch(() => null);
  try {
    if (input?.action === "acquire") {
      const acquired = await acquireLease(bucket, lockKey, 180_000);
      return acquired ? reply(200, { lease: acquired.httpEtag }) : reply(409, { error: "A scheduled check is already running." });
    }
    if (input?.action === "release" && /^"[a-z\d-]{1,80}"$/i.test(input.lease || "")) {
      await releaseLease(bucket, lockKey, { httpEtag: input.lease });
      return reply(200, { ok: true });
    }
    return reply(400, { error: "Invalid scheduler lock request." });
  } catch (error) {
    trace.failure("scheduler.lock", error);
    return reply(503, { error: "Scheduler lock is unavailable." });
  }
}
