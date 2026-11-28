import { fetchWithoutRedirect } from "../../lib/edge-fetch.js";
import { isScheduler } from "../../lib/tiktok-scheduler-auth.js";
import { automationTrace } from "../../lib/automation-observability.js";

const londonTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const checkTimes = new Set(["21:15", "21:30", "21:45", "22:00", "22:15"]);

// Cloudflare Cron Triggers use UTC. Filter each scheduled tick in UK local time.
export function shouldCheckTikTok(scheduledTime) {
  return checkTimes.has(londonTime.format(new Date(scheduledTime)));
}

const londonDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });

function simulatedTime(now = Date.now()) {
  const parts = Object.fromEntries(londonDate.formatToParts(new Date(now)).map(part => [part.type, part.value]));
  const utc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), 21, 45);
  return londonTime.format(new Date(utc)) === "21:45" ? utc : utc - 3_600_000;
}

function targetUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !["dev.repscentral.pages.dev", "repscentral.com", "www.repscentral.com", "repscentral.pages.dev"].includes(url.hostname) ||
      url.pathname !== "/api/tiktok-check" || url.search || url.hash) {
    throw new Error("TIKTOK_CHECK_URL must be a RepsCentral TikTok check endpoint.");
  }
  return url;
}

// Cron and the private diagnostics endpoint invoke the same runner.
export async function runAutomation(env, scheduledTime, diagnostic = false, runId) {
  const trace = automationTrace(env, runId);
  const started = Date.now();
  const stages = [];
  const result = { mode: diagnostic ? "diagnostic" : "scheduled", runId: trace.runId,
    ukTime: londonTime.format(new Date(scheduledTime)), stages };
  trace.event("scheduler.start", { mode: result.mode, ukTime: result.ukTime });

  let base, lease;
  const headers = {
    "X-RepsCentral-TikTok-Check": env.TIKTOK_CHECK_SECRET,
    "X-RepsCentral-Run-ID": trace.runId,
    ...(diagnostic ? { "X-RepsCentral-Automation-Test": "1" } : {})
  };
  async function invoke(path, extra = {}, body, timeout = 55_000) {
    const response = await fetchWithoutRedirect(new URL(path, base), {
      method: "POST", headers: { ...headers, ...extra, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout)
    });
    trace.event("scheduler.http", { operation: path, status: response.status });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, data };
  }

  try {
    if (typeof env.TIKTOK_CHECK_SECRET !== "string" || env.TIKTOK_CHECK_SECRET.length < 32) {
      throw new Error("TIKTOK_CHECK_SECRET is missing or too short on the scheduler Worker.");
    }
    if (!env.TIKTOK_CHECK_URL) throw new Error("TIKTOK_CHECK_URL is missing on the scheduler Worker.");
    base = targetUrl(env.TIKTOK_CHECK_URL);
    const lock = await invoke("/api/tiktok-automation-lock", {}, { action: "acquire" }, 8000);
    if (lock.status === 409) {
      trace.event("scheduler.busy");
      return { ...result, status: 409, error: "A scheduled check is already running." };
    }
    if (!lock.ok || typeof lock.data.lease !== "string") {
      throw Object.assign(new Error("The scheduler could not acquire its Pages lock."), { status: lock.status });
    }
    lease = lock.data.lease;
    stages.push({ stage: "Scheduler", state: "passed", httpStatus: lock.status,
      detail: diagnostic ? "The deployed scheduler is simulating 21:45 UK time." : "UK schedule matched." });

    async function runStage(path, label, extra) {
      try {
        const step = await invoke(path, extra);
        const reported = Array.isArray(step.data.stages) ? step.data.stages : [];
        if (diagnostic && reported.length) {
          for (const item of reported) stages.push({ stage: trace.clean(item.stage), state: item.state,
            httpStatus: Number.isInteger(item.httpStatus) ? item.httpStatus : undefined, detail: trace.clean(item.detail) });
        } else {
          stages.push({ stage: label, state: step.ok ? "passed" : step.status === 409 ? "warning" : "failed",
            httpStatus: step.status, detail: step.ok ? "Check completed." : trace.clean(step.data.error || "The Pages check did not finish.") });
        }
        if (!diagnostic && step.ok && step.data.platforms) {
          for (const platform of ["youtube", "instagram"]) {
            const counts = step.data.platforms[platform];
            if (!counts) continue;
            trace.event("scheduler." + platform, { processed: counts.processed, failed: counts.failed });
            if (counts.failed > 0) stages.push({ stage: platform, state: "failed", detail: "Publishing needs attention." });
          }
        }
        return step.data;
      } catch (error) {
        trace.failure(label, error);
        stages.push({ stage: label, state: "failed", httpStatus: error.status, detail: trace.clean(error.message) });
        return {};
      }
    }

    const detection = await runStage("/api/tiktok-check", "TikTok and RepsCentral drafts");
    const sample = /^\d{1,25}$/.test(detection.sampleId || "") ? detection.sampleId : "";
    const ids = (Array.isArray(detection.detectedIds) ? detection.detectedIds : [])
      .filter(id => /^\d{1,25}$/.test(id)).slice(0, 9);
    await runStage("/api/tiktok-publishing", "Zernio publishing", diagnostic ? {
      "X-RepsCentral-TikTok-Sample": sample, "X-RepsCentral-Detected-IDs": ids.join(",")
    } : {});
    return { ...result, status: 200 };
  } catch (error) {
    trace.failure("scheduler.execution", error);
    stages.push({ stage: "Scheduler", state: "failed", httpStatus: error.status, detail: trace.clean(error.message) });
    return { ...result, status: 503 };
  } finally {
    if (lease) {
      try {
        const released = await invoke("/api/tiktok-automation-lock", {}, { action: "release", lease }, 8000);
        if (!released.ok) throw Object.assign(new Error("Scheduler lock release failed."), { status: released.status });
      } catch (error) {
        trace.failure("scheduler.lock.release", error);
      }
    }
    trace.event("scheduler.finish", { elapsedMs: Date.now() - started, failedStages: stages.filter(stage => stage.state === "failed").length });
  }
}

export default {
  async scheduled(controller, env) {
    const scheduledTime = controller.scheduledTime;
    if (!shouldCheckTikTok(scheduledTime)) return;
    const result = await runAutomation(env, scheduledTime);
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
