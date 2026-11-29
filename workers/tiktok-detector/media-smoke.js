import { resolveTikTokMp4 } from "../../lib/tiktok-video-source.js";

const posts = { latest: "7713335593220066582", previous: "7712964485253778710", published: "7710366388480773398" };

export async function runMediaSmoke(request, env) {
  const url = new URL(request.url);
  const sample = url.searchParams.get("sample") || "latest";
  if (!Object.hasOwn(posts, sample)) return new Response(null, { status: 404 });
  const details = [];
  const trace = {
    event(stage, result) { details.push({ stage, ...result }); },
    failure(stage, error) { details.push({ stage, status: error.status, type: error.name }); }
  };
  const id = posts[sample];
  try {
    const { status, bytes, retrieval } = await resolveTikTokMp4(env.CATALOG_INDEX_BUCKET,
      "https://www.tiktok.com/@repsscentral_/video/" + id, AbortSignal.timeout(19_000), trace);
    return Response.json({ id, status, bytes, retrieval, details });
  } catch (error) {
    let provider;
    try {
      const form = new URLSearchParams({ url: "https://www.tiktok.com/@repsscentral_/video/" + id, hd: "1" }).toString();
      const response = await fetch("https://www.tikwm.com/api/", {
        method: "POST", body: form, redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        signal: AbortSignal.timeout(4_000)
      });
      const payload = await response.json();
      provider = { status: response.status, code: payload.code,
        message: String(payload.msg || "").replace(/https?:\/\/\S+/gi, "[url]").replace(/[^A-Za-z0-9 :.,!?_-]/g, "").slice(0, 160) };
    } catch {}
    return Response.json({ id, failed: true, slideshow: error.slideshow === true, type: error.name, details, provider }, { status: 502 });
  }
}
