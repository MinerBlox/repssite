import { selectPublishingTikTokMp4 } from "../../lib/tiktok-publishing-media.js";

export async function onRequestGet({ request, env }) {
  if (new URL(request.url).hostname !== "dev.repscentral.pages.dev") return new Response(null, { status: 404 });
  const source = "https://www.tiktok.com/@repsscentral_/video/7713335593220066582";
  let quality;
  const trace = { event(stage, data) { if (stage === "publishing.mp4_selected") quality = data; }, failure() {} };
  try {
    await selectPublishingTikTokMp4(env.CATALOG_INDEX_BUCKET, source, AbortSignal.timeout(27_000), trace);
    return Response.json({ ok: true, ...quality }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return Response.json({ ok: false, error: error.name === "TimeoutError" ? "Media check timed out." : "No usable MP4 was verified." },
      { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
