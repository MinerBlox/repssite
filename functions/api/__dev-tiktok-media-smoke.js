import { fetchWithoutRedirect } from "../../lib/edge-fetch.js";

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  if (url.hostname !== "dev.repscentral.pages.dev") return new Response(null, { status: 404 });
  const sample = url.searchParams.get("sample") || "latest";
  if (!["latest", "previous", "published"].includes(sample)) return new Response(null, { status: 404 });
  if (!env.TIKTOK_SCHEDULER || !env.TIKTOK_CHECK_SECRET) return new Response(null, { status: 503 });
  const response = await fetchWithoutRedirect("https://scheduler.internal/media-smoke?sample=" + sample, {
    method: "POST", headers: { "X-RepsCentral-TikTok-Check": env.TIKTOK_CHECK_SECRET },
    signal: AbortSignal.timeout(22_000)
  }, (input, init) => env.TIKTOK_SCHEDULER.fetch(new Request(input, init)));
  return new Response(response.body, { status: response.status, headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", "X-Media-Test-Runtime": "detector-worker"
  } });
}
