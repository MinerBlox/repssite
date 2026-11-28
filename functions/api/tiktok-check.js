import { isScheduler } from "../../lib/tiktok-scheduler-auth.js";
import { traceFromRequest } from "../../lib/automation-observability.js";
import { isAdmin } from "./catalog-index.js";
import { lookupTikTokMetadata } from "./tiktok-meta.js";
import { openTikTokDraftStore, queueTikTokDrafts } from "../../lib/tiktok-drafts.js";
import { checkTikTokUploads, detectionStateKey } from "../../lib/tiktok-detection.js";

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
    const result = await checkTikTokUploads({
      bucket: env.CATALOG_INDEX_BUCKET, stateKey: detectionStateKey(request), trace, dryRun,
      async importDrafts(candidates) {
        const stages = [];
        const deadline = AbortSignal.timeout(40_000);
        let store;
        try {
          store = await openTikTokDraftStore(env, deadline, adminToken, trace);
          trace.event("firebase.authentication", { state: "passed", account: scheduled ? "sync" : "admin" });
          stages.push({ stage: "Firebase authentication", state: "passed", httpStatus: 200, detail: "The scheduled sync account signed in." });
        } catch (error) {
          trace.failure("firebase.authentication", error);
          if (!dryRun) throw error;
          return [
            { stage: "Firebase authentication", state: "failed", httpStatus: error.status, detail: trace.clean(error.message) },
            { stage: "RepsCentral drafts", state: "skipped", detail: "Firebase sign-in is required to check drafts." }
          ];
        }
        try {
          const outcome = await queueTikTokDrafts(store, candidates, async ({ id, url }) => {
            const signal = AbortSignal.any([deadline, AbortSignal.timeout(6_000)]);
            const details = await lookupTikTokMetadata(url, signal);
            if (!details?.thumbnailUrl || (details.postId && details.postId !== id)) return null;
            return {
              id, tiktokUrl: url, caption: details.caption || "",
              thumbnailUrl: details.thumbnailUrl, suggestedTitle: details.title || "", postedAt: 0
            };
          }, { dryRun, trace });
          if (!dryRun) return outcome;
          const missing = candidates.length - outcome.created.length - outcome.duplicates.length;
          stages.push({ stage: "RepsCentral drafts", state: missing ? "warning" : "passed",
            detail: outcome.created.length + " draft(s) ready, " + outcome.duplicates.length +
              " duplicate(s), " + missing + " waiting for metadata. Firestore reads checked. No drafts written." });
        } catch (error) {
          trace.failure("repscentral.drafts", error);
          if (!dryRun) throw error;
          stages.push({ stage: "RepsCentral drafts", state: "failed", httpStatus: error.status, detail: trace.clean(error.message) });
        }
        return stages;
      }
    });
    if (result.busy) return reply(409, { error: "A TikTok check is already running." });
    const status = dryRun ? 200 : !result.feedAvailable ? 502 : result.failed ? 503 : 200;
    trace.event("tiktok.check.finish", { status, dryRun });
    return reply(status, result);
  } catch (error) {
    trace.failure("tiktok.check", error);
    return reply(503, { error: "Could not finish the TikTok check. Try again later." });
  }
}
