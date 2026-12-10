import { fetchWithoutRedirect } from "./edge-fetch.js";
const embedUrl = "https://www.tiktok.com/embed/@repsscentral_";
export const existingThroughId = 7712964485253778710n;
const importLimit = 9;
const leaseLifetimeMs = 120_000;

export function extractTikTokPosts(html) {
  const urls = new Set(html.match(/https:\/\/www\.tiktok\.com\/@repsscentral_\/video\/\d+/g) || []);
  return [...urls].map(url => ({ id: url.slice(url.lastIndexOf("/") + 1), url }));
}

export async function detectTikTokPosts(fetchPage = fetch, trace) {
  const response = await fetchWithoutRedirect(embedUrl, { signal: AbortSignal.timeout(8_000) }, fetchPage);
  trace?.event("tiktok.embed.http", { status: response.status });
  if (!response.ok) throw Object.assign(new Error("TikTok embed returned HTTP " + response.status + "."), { status: response.status });
  const posts = extractTikTokPosts(await response.text());
  if (!posts.length) throw new Error("TikTok embed did not contain any video links.");
  return posts;
}

function priority({ id: first }, { id: second }) {
  return BigInt(first) < BigInt(second) ? -1 : BigInt(first) > BigInt(second) ? 1 : 0;
}

export async function acquireLease(bucket, key, lifetimeMs = leaseLifetimeMs) {
  const previous = await bucket.head(key);
  if (previous?.customMetadata?.active === "yes" &&
      Date.now() - previous.uploaded.getTime() < lifetimeMs) return null;
  return bucket.put(key, crypto.randomUUID(), {
    onlyIf: new Headers(previous ? { "If-Match": previous.httpEtag } : { "If-None-Match": "*" }),
    customMetadata: { active: "yes" }
  });
}

export async function releaseLease(bucket, key, lease) {
  await bucket.put(key, "", {
    onlyIf: new Headers({ "If-Match": lease.httpEtag }),
    customMetadata: { active: "no" }
  }).catch(() => console.warn("TikTok lease release failed."));
}

export function detectionStateKey(request) {
  const host = new URL(request.url).hostname;
  const production = ["repscentral.com", "www.repscentral.com", "repscentral.pages.dev"].includes(host);
  return tiktokStateKey(production ? "production" : "preview");
}

export function tiktokStateKey(environment) {
  if (environment !== "production" && environment !== "preview") {
    throw new Error("TIKTOK_STATE_ENV must be preview or production.");
  }
  return "private/tiktok-detection/" + environment + ".json";
}

export async function checkTikTokUploads({ bucket, stateKey, importDrafts,
  fetchPosts = () => detectTikTokPosts(fetch, trace), trace, dryRun = false
}) {
  if (dryRun) return inspectTikTokUploads(bucket, stateKey, fetchPosts, trace, importDrafts);
  const lockKey = stateKey + ".lock";
  const lease = await acquireLease(bucket, lockKey);
  if (!lease) return { busy: true };

  try {
    const stored = await bucket.get(stateKey);
    const state = stored ? await stored.json() : { seen: [], pending: [] };
    const seen = new Set(state.seen);
    const todo = new Map(state.pending.map(post => [post.id, post]));
    const detected = state.detected || [];
    let discovered = 0;
    let feedAvailable = true;
    let changed = false;
    try {
      for (const post of (await fetchPosts()).sort(priority)) {
        if (seen.has(post.id)) continue;
        seen.add(post.id);
        changed = true;
        if (BigInt(post.id) <= existingThroughId) continue;
        todo.set(post.id, post);
        detected.push({ ...post, detectedAt: Date.now() });
        discovered += 1;
      }
    } catch (error) {
      feedAvailable = false;
      trace?.failure("tiktok.embed", error);
    }

    function saveState() {
      return bucket.put(stateKey, JSON.stringify({ seen: [...seen], pending: [...todo.values()], detected }), {
        httpMetadata: { contentType: "application/json", cacheControl: "no-store" }
      });
    }

    trace?.event("tiktok.detection", { feedAvailable, discovered, pending: todo.size });

    // A post can fall out of the embed feed before its metadata or Firestore is available.
    if (changed) await saveState();
    let created = [];
    let duplicates = [];
    let failed = false;
    let pendingReason = "";
    if (todo.size) {
      const batch = [...todo.values()].slice(0, importLimit);
      try {
        ({ created, duplicates } = await importDrafts(batch));
        failed = created.length + duplicates.length < batch.length;
        if (failed) pendingReason = "Some posts still lack a caption or cover from the publishing cache, TikTok and TikWM.";
      } catch (error) {
        failed = true;
        trace?.failure("repscentral.drafts", error);
        pendingReason = trace?.clean(error.message || "Draft import failed.") || "Draft import failed.";
      }
      const completed = new Set([...created, ...duplicates]);
      for (const post of batch) {
        todo.delete(post.id);
        if (!completed.has(post.id)) todo.set(post.id, post);
      }
      if (completed.size || todo.size > importLimit) await saveState();
    }
    return {
      seeded: !stored && feedAvailable,
      feedAvailable, discovered, imported: created.length, duplicates: duplicates.length,
      pending: todo.size, failed, pendingReason
    };
  } finally {
    await releaseLease(bucket, lockKey, lease);
  }
}

async function inspectTikTokUploads(bucket, stateKey, fetchPosts, trace, importDrafts) {
  const saved = await bucket.get(stateKey);
  const state = saved ? await saved.json() : { seen: [], pending: [] };
  const seen = new Set(state.seen);
  const todo = new Map(state.pending.map(post => [post.id, post]));
  const stages = [];
  let sampleIds = [];
  const detectedIds = [];
  let discovered = 0;
  try {
    const posts = (await fetchPosts()).sort(priority);
    sampleIds = posts.slice(-3).reverse().map(post => post.id);
    for (const post of posts) {
      if (BigInt(post.id) <= existingThroughId || seen.has(post.id)) continue;
      todo.set(post.id, post);
      detectedIds.push(post.id);
      discovered++;
    }
    const info = { visible: posts.length, discovered, pending: todo.size };
    trace?.event("tiktok.detection", info);
    stages.push({ stage: "TikTok embed", state: "passed", httpStatus: 200, detail: posts.length + " public video(s) found." });
    stages.push({ stage: "Video detection", state: "passed", detail: discovered + " new and " + todo.size + " total draft candidate(s)." });
  } catch (error) {
    trace?.failure("tiktok.embed", error);
    stages.push({ stage: "TikTok embed", state: "failed", httpStatus: error.status, detail: "The public embed could not be read. Check this run in Cloudflare logs." });
    stages.push({ stage: "Video detection", state: "skipped", detail: "No fresh feed. Existing draft candidates can still be checked." });
  }
  stages.push(...await importDrafts([...todo.values()].slice(0, importLimit)));
  return { sampleId: sampleIds[0] || "", sampleIds, detectedIds: detectedIds.slice(0, importLimit), stages };
}
