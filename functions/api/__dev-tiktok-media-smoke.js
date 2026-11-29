import { resolveTikTokMp4 } from "../../lib/tiktok-video-source.js";

const posts = { latest: "7713335593220066582", previous: "7712964485253778710", published: "7710366388480773398" };

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const sample = url.searchParams.get("sample") || "latest";
  if (url.hostname !== "dev.repscentral.pages.dev" || !Object.hasOwn(posts, sample)) return new Response(null, { status: 404 });
  const details = [];
  const trace = {
    event(stage, result) { details.push({ stage, status: result.status }); },
    failure(stage, error) { details.push({ stage, status: error.status, type: error.name }); }
  };
  const id = posts[sample];
  try {
    const { status, bytes, retrieval } = await resolveTikTokMp4(env.CATALOG_INDEX_BUCKET,
      "https://www.tiktok.com/@repsscentral_/video/" + id, AbortSignal.timeout(19_000), trace);
    return Response.json({ id, status, bytes, retrieval, details });
  } catch (error) {
    return Response.json({ id, failed: true, slideshow: error.slideshow === true, type: error.name, details }, { status: 502 });
  }
}
