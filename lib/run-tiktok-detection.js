import { lookupTikTokMetadata } from "../functions/api/tiktok-meta.js";
import { openTikTokDraftStore, queueTikTokDrafts } from "./tiktok-drafts.js";
import { checkTikTokUploads } from "./tiktok-detection.js";

export async function runTikTokDetection({ env, stateKey, trace, dryRun, adminToken = "" }) {
  return checkTikTokUploads({
    bucket: env.CATALOG_INDEX_BUCKET, stateKey, trace, dryRun,
    async importDrafts(candidates) {
      const stages = [];
      const deadline = AbortSignal.timeout(40_000);
      let store;
      try {
        store = await openTikTokDraftStore(env, deadline, adminToken, trace);
        trace.event("firebase.authentication", { state: "passed", account: adminToken ? "admin" : "sync" });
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
}
