const runHeader = "X-RepsCentral-Run-ID";

export function validRunId(value) {
  return typeof value === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);
}

export function automationTrace(env, supplied) {
  const runId = validRunId(supplied) ? supplied : crypto.randomUUID();
  const secrets = [env.TIKTOK_CHECK_SECRET, env.ZERNIO_API_KEY, env.FIREBASE_WEB_API_KEY,
    env.FIREBASE_SYNC_EMAIL, env.FIREBASE_SYNC_PASSWORD].filter(value => typeof value === "string" && value.length);
  return {
    runId,
    clean(value) { return redact(value, secrets); },
    event(stage, detail = {}) {
      console.info("tiktok_automation", { runId, stage, ...detail });
    },
    failure(stage, error) {
      const message = redact(error?.message || String(error), secrets);
      console.error("tiktok_automation", {
        runId, stage, message, status: Number.isInteger(error?.status) ? error.status : undefined,
        stack: redact(error?.stack || "", secrets)
      });
    }
  };
}

export function traceFromRequest(env, request) {
  return automationTrace(env, request.headers.get(runHeader));
}

function redact(value, secrets) {
  let text = String(value);
  for (const secret of secrets) text = text.split(secret).join("[redacted]");
  return text.replace(/https?:\/\/[^\s)]+/gi, "[url]")
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, "[redacted]")
    .replace(/\b(?:authorization|password|api[_ -]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi, "[redacted]")
    .replace(/[A-Za-z0-9_=-]{32,}(?:\.[A-Za-z0-9_=-]+)*/g, "[redacted]")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").slice(0, 1800);
}
