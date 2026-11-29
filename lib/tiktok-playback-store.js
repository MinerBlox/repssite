import { validateTikTokUrl } from "../functions/api/tiktok-meta.js";

const prefix = "tiktok-playback/v3/";

export function canonicalTikTokSource(value) {
  const validated = validateTikTokUrl(value);
  if (!validated) return "";
  const url = new URL(validated);
  url.search = "";
  return url.href;
}

export function playbackCacheInput(id, value) {
  const source = typeof value === "string" && value.length <= 512 && canonicalTikTokSource(value);
  return typeof id === "string" && /^[\w-]{1,128}$/.test(id) && source
    ? { source, key: prefix + id + ".json" }
    : null;
}

export async function readPlaybackRecord(bucket, key) {
  const object = await bucket.get(key);
  return object ? { etag: object.httpEtag, record: await object.json() } : {};
}

export function validPlaybackRecord(record, source) {
  return record?.source === source && record.media?.expiresAt > Date.now();
}

export async function findSharedTikTokMp4(bucket, source) {
  const canonical = canonicalTikTokSource(source);
  if (!bucket || !canonical) return null;
  const manifest = await bucket.get("catalog/video-playback-manifest.json");
  const { posts } = manifest ? await manifest.json() : {};
  let post = Array.isArray(posts) && posts.find(item => canonicalTikTokSource(item?.url) === canonical);
  if (!post) {
    // The public feed can already contain a newly published record before the daily manifest runs.
    const feed = await bucket.get("catalog/public-videos-feed-v2.json");
    const { videos } = feed ? await feed.json() : {};
    post = Array.isArray(videos) && videos.find(item => canonicalTikTokSource(item?.tiktokUrl) === canonical);
  }
  const input = post && playbackCacheInput(post.id, canonical);
  if (!input) return null;
  const { record } = await readPlaybackRecord(bucket, input.key);
  return validPlaybackRecord(record, canonical) && !record.media.images?.length && record.media.videoUrl
    ? record.media : null;
}
