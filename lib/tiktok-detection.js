import { fetchWithoutRedirect } from "./edge-fetch.js";
const embedUrl = "https://www.tiktok.com/embed/@repsscentral_";
export const existingThroughId = 7712964485253778710n;
const importLimit = 9;
const leaseLifetimeMs = 120_000;

export function extractTikTokPosts(html) {
  const urls = new Set(html.match(/https:\/\/www\.tiktok\.com\/@repsscentral_\/video\/\d+/g) || []);
  return [...urls].map(url => ({ id: url.slice(url.lastIndexOf("/") + 1), url }));
}

export async function detectTikTokPosts(fetchPage = fetch) {
  const response = await fetchWithoutRedirect(embedUrl, { signal: AbortSignal.timeout(8_000) }, fetchPage);
  if (!response.ok) throw new Error("TikTok embed returned HTTP " + response.status + ".");
  const posts = extractTikTokPosts(await response.text());
  if (!posts.length) throw new Error("TikTok embed did not contain any video links.");
  return posts;
}

function priority({ id: first }, { id: second }) {
  return BigInt(first) < BigInt(second) ? -1 : BigInt(first) > BigInt(second) ? 1 : 0;
}

export async function acquireLease(bucket, key) {
  const previous = await bucket.head(key);
  if (previous?.customMetadata?.active === "yes" &&
      Date.now() - previous.uploaded.getTime() < leaseLifetimeMs) return null;
  return bucket.put(key, crypto.randomUUID(), {
    onlyIf: new Headers(previous ? { "If-Match": previous.httpEtag } : { "If-None-Match": "*" }),
    customMetadata: { active: "yes" }
  });
}

export async function releaseLease(bucket, key, lease) {
  await bucket.put(key, "", {
    onlyIf: new Headers({ "If-Match": lease.httpEtag }),
    customMetadata: { active: "no" }
  }).catch(error => console.warn("TikTok lease release failed:", error.message));
}

export function detectionStateKey(request) {
  const host = new URL(request.url).hostname;
  const production = ["repscentral.com", "www.repscentral.com", "repscentral.pages.dev"].includes(host);
  return "private/tiktok-detection/" + (production ? "production" : "preview") + ".json";
}

export async function checkTikTokUploads({ bucket, stateKey, importDrafts, fetchPosts = detectTikTokPosts }) {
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
      console.warn("TikTok embed check failed:", error.message);
    }

    function saveState() {
      return bucket.put(stateKey, JSON.stringify({ seen: [...seen], pending: [...todo.values()], detected }), {
        httpMetadata: { contentType: "application/json", cacheControl: "no-store" }
      });
    }

    // A post can fall out of the embed feed before its metadata or Firestore is available.
    if (changed) await saveState();
    let created = [];
    let duplicates = [];
    let failed = false;
    if (todo.size) {
      const batch = [...todo.values()].slice(0, importLimit);
      try {
        ({ created, duplicates } = await importDrafts(batch));
        failed = created.length + duplicates.length < batch.length;
      } catch (error) {
        failed = true;
        console.warn("TikTok draft import failed:", error.message);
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
      pending: todo.size, failed
    };
  } finally {
    await releaseLease(bucket, lockKey, lease);
  }
}
