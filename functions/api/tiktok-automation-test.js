import { isAdmin } from "./catalog-index.js";
import { fetchWithoutRedirect } from "../../lib/edge-fetch.js";
import { automationTrace, validRunId } from "../../lib/automation-observability.js";

export async function onRequest({ request, env }) {
  const reply = (status, data) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return reply(405, { error: "Use POST." });
  if (!(await isAdmin(request))) return reply(401, { error: "Admin sign-in required." });
  if (!env.TIKTOK_SCHEDULER?.fetch) {
    return reply(503, { error: "Add the TIKTOK_SCHEDULER service binding to Cloudflare Pages Preview, then redeploy Pages." });
  }
  if (typeof env.TIKTOK_CHECK_SECRET !== "string" || env.TIKTOK_CHECK_SECRET.length < 32) {
    return reply(503, { error: "Set TIKTOK_CHECK_SECRET in Pages Preview." });
  }
  const trace = automationTrace(env);
  try {
    const response = await fetchWithoutRedirect("https://scheduler.internal/diagnostics", {
      method: "POST", headers: {
        "X-RepsCentral-TikTok-Check": env.TIKTOK_CHECK_SECRET, "X-RepsCentral-Run-ID": trace.runId
      },
      signal: AbortSignal.timeout(130_000)
    }, (url, options) => env.TIKTOK_SCHEDULER.fetch(new Request(url, options)));
    trace.event("scheduler.service.http", { status: response.status });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) return reply(503, { error: "Pages and the scheduler Worker need the same TIKTOK_CHECK_SECRET." });
    if (data.mode !== "diagnostic" || !Array.isArray(data.stages)) {
      return reply(503, { error: "The bound Worker did not return a diagnostic result. Confirm its deployment." });
    }
    return reply(response.status, {
      mode: "diagnostic", runId: validRunId(data.runId) ? data.runId : trace.runId, ukTime: trace.clean(data.ukTime),
      error: data.error ? trace.clean(data.error) : undefined,
      stages: data.stages.slice(0, 20).map(stage => ({
        stage: trace.clean(stage.stage), state: trace.clean(stage.state),
        httpStatus: Number.isInteger(stage.httpStatus) ? stage.httpStatus : undefined,
        detail: trace.clean(stage.detail)
      }))
    });
  } catch (error) {
    trace.failure("scheduler.service", error);
    return reply(503, { error: "The scheduler service could not complete the diagnostic.", runId: trace.runId });
  }
}
