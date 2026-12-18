import { isScheduler } from "../../lib/tiktok-scheduler-auth.js";
import { automationTrace } from "../../lib/automation-observability.js";
import { acquireLease, releaseLease, tiktokStateKey } from "../../lib/tiktok-detection.js";
import { runTikTokDetection } from "../../lib/run-tiktok-detection.js";
import { lookupTikTokMetadata } from "../../functions/api/tiktok-meta.js";
import { inspectPublishing, processPublishing } from "../../lib/tiktok-publishing.js";
import { zernioClient } from "../../lib/zernio.js";

const londonTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const checkTimes = new Set(["21:15", "21:30", "21:45", "22:00", "22:15"]);

// Cloudflare Cron Triggers use UTC. Filter each scheduled tick in UK local time.
export function shouldCheckTikTok(scheduledTime) {
  return checkTimes.has(londonTime.format(new Date(scheduledTime)));
}

// The extra invocations are publishing-only, with a fresh subrequest budget.
export function shouldDrainPublishing(scheduledTime) {
  const time = londonTime.format(new Date(scheduledTime));
  return time >= "21:20" && time <= "22:30" && !checkTimes.has(time);
}

const londonDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });

function simulatedTime(now = Date.now()) {
  const parts = Object.fromEntries(londonDate.formatToParts(new Date(now)).map(part => [part.type, part.value]));
  const utc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), 21, 45);
  return londonTime.format(new Date(utc)) === "21:45" ? utc : utc - 3_600_000;
}

async function runStage(stages, label, trace, run) {
  try {
    const { status, detail, data } = await run();
    trace.event("scheduler.stage", { operation: label, status });
    if (Array.isArray(data?.stages)) {
      stages.push(...data.stages);
    } else {
      const state = status < 400 ? "passed" : status === 409 ? "warning" : "failed";
      stages.push({ stage: label, state, httpStatus: status, detail });
    }
    return data;
  } catch (error) {
    trace.failure(label, error);
    stages.push({ stage: label, state: "failed", httpStatus: error.status, detail: trace.clean(error.message) });
  }
}

// Cron and the private diagnostics endpoint share the same R2 lease and runner.
export async function runAutomation(env, scheduledTime, diagnostic = false, runId, publishingOnly = false) {
  const trace = automationTrace(env, runId);
  const started = Date.now();
  const stages = [];
  const result = { mode: diagnostic ? "diagnostic" : publishingOnly ? "publishing-only" : "scheduled", runId: trace.runId,
    ukTime: londonTime.format(new Date(scheduledTime)), stages };
  trace.event("scheduler.start", { mode: result.mode, ukTime: result.ukTime });

  const bucket = env.CATALOG_INDEX_BUCKET;
  let lockKey, lease;
  try {
    if (!bucket) throw new Error("Bind CATALOG_INDEX_BUCKET to the existing Pages R2 bucket on the scheduler Worker.");
    const stateKey = tiktokStateKey(env.TIKTOK_STATE_ENV);
    lockKey = stateKey + ".automation-lock";
    lease = await acquireLease(bucket, lockKey, 180_000);
    if (!lease) {
      trace.event("scheduler.busy");
      return { ...result, status: 409, error: "A scheduled check is already running." };
    }
    stages.push({ stage: "Scheduler", state: "passed",
      detail: diagnostic ? "The deployed scheduler acquired the R2 lease and is simulating 21:45 UK time." : "UK schedule matched and the scheduler acquired the R2 lease." });

    const detection = publishingOnly ? undefined : await runStage(stages, "TikTok and RepsCentral drafts", trace, async () => {
      const data = await runTikTokDetection({ env, stateKey, trace, dryRun: diagnostic });
      if (data.busy) return { status: 409, detail: "A TikTok check is already running." };
      if (diagnostic) return { status: 200, data };
      if (!data.feedAvailable) return { status: 502, detail: "The TikTok embed could not be read." };
      if (data.failed) return { status: 503, detail: "Some drafts are still queued for retry." };
      return { status: 200, detail: "Check completed." };
    });

    await runStage(stages, "Zernio publishing", trace, async () => {
      const call = env.ZERNIO_API_KEY ? zernioClient(env.ZERNIO_API_KEY, fetch, trace) : null;
      if (diagnostic) {
        return { status: 200, data: await inspectPublishing({ bucket, detectionKey: stateKey, call,
          sampleIds: detection?.sampleIds, detectedIds: detection?.detectedIds, trace }) };
      }
      if (!call) return { status: 503, detail: "ZERNIO_API_KEY is missing on the scheduler Worker." };
      const data = await processPublishing({ bucket, detectionKey: stateKey, call, lookupMetadata: lookupTikTokMetadata, trace });
      if (data.busy) return { status: 409, detail: "A publishing check is already running." };
      for (const platform of ["youtube", "instagram"]) {
        const counts = data.platforms?.[platform];
        if (!counts) continue;
        trace.event("scheduler." + platform, { processed: counts.processed, failed: counts.failed });
        if (counts.failed > 0) stages.push({ stage: platform, state: "failed", detail: "Publishing needs attention." });
      }
      return { status: 200, detail: "Check completed." };
    });
    return { ...result, status: 200 };
  } catch (error) {
    trace.failure("scheduler.execution", error);
    stages.push({ stage: "Scheduler", state: "failed", httpStatus: error.status, detail: trace.clean(error.message) });
    return { ...result, status: 503 };
  } finally {
    if (lease) await releaseLease(bucket, lockKey, lease);
    trace.event("scheduler.finish", { elapsedMs: Date.now() - started, failedStages: stages.filter(stage => stage.state === "failed").length });
  }
}

export default {
  async scheduled(controller, env) {
    const scheduledTime = controller.scheduledTime;
    const detection = shouldCheckTikTok(scheduledTime);
    if (!detection && !shouldDrainPublishing(scheduledTime)) return;
    const result = await runAutomation(env, scheduledTime, false, undefined, !detection);
    if (result.status >= 500 || result.stages.some(stage => stage.state === "failed")) {
      throw new Error("TikTok automation had a failed stage. Run ID: " + result.runId);
    }
  },
  async fetch(request, env) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/diagnostics") return new Response(null, { status: 404 });
    if (!(await isScheduler(request, env.TIKTOK_CHECK_SECRET))) {
      return Response.json({ error: "Scheduler service authentication failed." }, { status: 401 });
    }
    const result = await runAutomation(env, simulatedTime(), true, request.headers.get("X-RepsCentral-Run-ID"));
    return Response.json(result, { status: result.status, headers: { "Cache-Control": "no-store" } });
  }
};
