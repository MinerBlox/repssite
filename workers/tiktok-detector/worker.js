import { fetchWithoutRedirect } from "../../lib/edge-fetch.js";

const londonTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const checkTimes = new Set(["21:15", "21:30", "21:45", "22:00", "22:15"]);

// Cloudflare Cron Triggers use UTC. Filter each scheduled tick in UK local time.
export function shouldCheckTikTok(scheduledTime) {
  return checkTimes.has(londonTime.format(new Date(scheduledTime)));
}

export default {
  async scheduled(controller, env) {
    if (!shouldCheckTikTok(controller.scheduledTime)) return;
    if (!env.TIKTOK_CHECK_SECRET || !env.TIKTOK_CHECK_URL) {
      throw new Error("Set TIKTOK_CHECK_SECRET and TIKTOK_CHECK_URL on the Worker.");
    }
    const headers = { "X-RepsCentral-TikTok-Check": env.TIKTOK_CHECK_SECRET };
    async function run(url, label) {
      const response = await fetchWithoutRedirect(url, {
        method: "POST", headers, signal: AbortSignal.timeout(55_000)
      });
      const result = await response.json().catch(() => ({}));
      console.info(label, response.status, result);
      return response.ok || response.status === 409;
    }

    let detectionOk = false;
    try {
      detectionOk = await run(env.TIKTOK_CHECK_URL, "TikTok check result");
    } finally {
      // Pending cross-posts can progress even when the embed is temporarily unavailable.
      const publishingUrl = new URL("/api/tiktok-publishing", env.TIKTOK_CHECK_URL);
      const publishingOk = await run(publishingUrl, "Zernio publishing result");
      if (!publishingOk) throw new Error("Zernio publishing check failed.");
    }
    if (!detectionOk) throw new Error("TikTok check failed. Pending drafts can retry on the next run.");
  }
};
