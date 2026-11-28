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
    const response = await fetch(env.TIKTOK_CHECK_URL, {
      method: "POST",
      redirect: "error",
      headers: { "X-RepsCentral-TikTok-Check": env.TIKTOK_CHECK_SECRET },
      signal: AbortSignal.timeout(55_000)
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 409) {
      console.info("TikTok check already running.");
      return;
    }
    console.info("TikTok check result", response.status, result);
    if (!response.ok) throw new Error("TikTok check failed. Pending drafts can retry on the next run.");
  }
};
