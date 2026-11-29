import { playbackCacheInput } from "../../lib/tiktok-playback-store.js";
import { resolveTikTokMp4 } from "../../lib/tiktok-video-source.js";
import refresher from "../../workers/tiktok-playback-refresher/worker.js";

export async function onRequestGet({ request, env }) {
  if (new URL(request.url).hostname !== "dev.repscentral.pages.dev" || !env.CATALOG_INDEX_BUCKET) {
    return new Response(null, { status: 404 });
  }
  const bucket = env.CATALOG_INDEX_BUCKET;
  const [state, feed] = await Promise.all([
    bucket.get("private/tiktok-playback-refresher/v1.json"),
    bucket.get("catalog/public-videos-feed-v2.json")
  ]);
  const saved = state ? await state.json() : {};
  const { videos } = feed ? await feed.json() : {};
  const now = Date.now();
  const posts = [];
  const candidates = [];
  for (const video of Array.isArray(videos) ? videos : []) {
    if (video.isActive === false || video.mediaUrl) continue;
    const post = playbackCacheInput(video.id, video.tiktokUrl);
    if (!post || new URL(post.source).pathname.includes("/photo/")) continue;
    if (candidates.length < 3) candidates.push({ id: video.id, source: post.source });
    const object = await bucket.get(post.key);
    const record = object ? await object.json() : null;
    const media = record?.source === post.source ? record.media : null;
    const valid = Boolean(media?.videoUrl && media.expiresAt > now);
    posts.push({ id: video.id, valid, lifetimeMinutes: valid ? Math.round((media.expiresAt - object.uploaded.getTime()) / 60000) : null,
      remainingMinutes: valid ? Math.round((media.expiresAt - now) / 60000) : null });
  }
  const mode = new URL(request.url).searchParams.get("probe");
  const probes = [];
  if (mode === "sample" || mode === "legacy" || mode === "latest") {
    for (const post of mode === "latest" ?
      [{ id: "tiktok-7713335593220066582", source: "https://www.tiktok.com/@repsscentral_/video/7713335593220066582" }] :
      candidates.slice(0, 1)) {
      const start = Date.now();
      const details = [];
      const record = (stage, data = {}) => {
        details.push({ stage, provider: data.provider, status: data.status, result: data.result, providerCode: data.providerCode,
          reason: typeof data.reason === "string" ? data.reason.replace(/https?:\/\/\S+/gi, "[url]").replace(/[A-Za-z0-9_%=-]{24,}/g, "[redacted]").slice(0, 180) : undefined });
      };
      const trace = { event: record, failure: (stage, error) => record(stage, { status: error.status, reason: error.message }) };
      try {
        const result = await resolveTikTokMp4(null, post.source, AbortSignal.timeout(mode !== "legacy" ? 34_000 : 20_000), trace, {
          preferWatchWithoutApp: mode !== "legacy", watchTimeoutMs: mode !== "legacy" ? 14_000 : 6_500,
          tikwmTimeoutMs: mode !== "legacy" ? 16_000 : 4_000,
          playbackOnly: mode !== "legacy", diagnose: record,
          async request(input, init) {
            const host = new URL(input).hostname;
            record("provider_attempt", { provider: host });
            const result = await fetch(input, init);
            record("provider_http", { provider: host, status: result.status });
            return result;
          }
        });
        probes.push({ id: post.id, provider: result.retrieval, status: result.status, bytes: result.bytes,
          lifetimeMinutes: Math.round((result.media.expiresAt - Date.now()) / 60000), durationMs: Date.now() - start, details });
      } catch (error) {
        record("refresh_failed", { status: error.status, reason: error.message });
        probes.push({ id: post.id, failed: true, durationMs: Date.now() - start, details });
      }
    }
  }
  return Response.json({ lastRun: saved.lastRun || null, coverage: posts, probes }, { headers: { "Cache-Control": "no-store" } });
}

export async function onRequestPost({ request, env }) {
  if (new URL(request.url).hostname !== "dev.repscentral.pages.dev" || !env.CATALOG_INDEX_BUCKET) {
    return new Response(null, { status: 404 });
  }
  const token = request.headers.get("X-RepsCentral-Audit");
  if (!/^[a-f0-9]{64}$/.test(token || "")) return new Response(null, { status: 401 });
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const digest = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
  if (digest !== "58c2a945cad42e41a2233c0a344f71d66bd6982fdb248b66262747115b6f6de1") return new Response(null, { status: 401 });
  await refresher.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, env);
  return onRequestGet({ request, env });
}
