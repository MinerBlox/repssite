import { playbackCacheInput } from "../../lib/tiktok-playback-store.js";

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
  for (const video of Array.isArray(videos) ? videos : []) {
    if (video.isActive === false || video.mediaUrl) continue;
    const post = playbackCacheInput(video.id, video.tiktokUrl);
    if (!post || new URL(post.source).pathname.includes("/photo/")) continue;
    const object = await bucket.get(post.key);
    const record = object ? await object.json() : null;
    const media = record?.source === post.source ? record.media : null;
    const valid = Boolean(media?.videoUrl && media.expiresAt > now);
    posts.push({ id: video.id, valid, lifetimeMinutes: valid ? Math.round((media.expiresAt - object.uploaded.getTime()) / 60000) : null,
      remainingMinutes: valid ? Math.round((media.expiresAt - now) / 60000) : null });
  }
  return Response.json({ lastRun: saved.lastRun || null, coverage: posts }, { headers: { "Cache-Control": "no-store" } });
}
