# TikTok playback URL refresher

The Worker checks playback deadlines every five minutes. It uses the Videos page’s published feed and stores validated replacements in the existing `tiktok-playback/v3/` R2 records. Missing URLs are queued automatically. For longer-lived links the refresh window is 30 minutes. For links lasting 30 minutes or less it shrinks with their lifetime. Links or outages shorter than the five-minute interval can still use the site’s normal on-open recovery.

Each run makes up to three media lookups and 24 provider requests. Unprocessed videos roll over to future runs. Failures back off per video, and provider cooldowns carry across runs. The Worker verifies replacements with a small range read and only saves URL metadata. A conditional R2 write protects links saved concurrently by the normal playback route.

## Deploy from GitHub

1. Open the [Cloudflare Workers & Pages dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages). Click **Create application → Import a repository**, choose GitHub and select **MinerBlox/repssite**. If the import screen does not let you pick a branch before deploying, create a **Hello World** Worker with the name below, then open **Settings → Builds → Connect** and select the repository. Select `dev` before deploying the repository.
2. Set **Worker name** to `repscentral-tiktok-playback-refresher-dev`, **Production branch** to `dev`, and **Root directory** to `workers/tiktok-playback-refresher`. Leave **Build command** blank. Use `npx wrangler deploy` as the **Deploy command** in the dashboard. Cloudflare runs it from GitHub.
3. Deploy. In the new Worker, check **Settings → Bindings** for R2 binding `CATALOG_INDEX_BUCKET` pointing to `repscentral-catalog`, and **Settings → Triggers** for `*/5 * * * *`. The GitHub configuration declares both. The Worker requires no runtime secrets, public URL, or Pages service binding.
4. Open **Observability → Logs** and look for `tiktok_playback_refresh` after the first tick. `published` is the number of eligible videos. `checked` counts cache records examined, `refreshed` counts successful replacements, and `deferred` or `failed` work carries over to future ticks. A cold cache fills over several ticks.

The dev Worker is configured for the existing `repscentral-catalog` bucket, which the site already uses for shared playback. Once deployed, any site environment bound to that bucket will see successful URL refreshes. The Worker creates no video drafts and does not publish anything.
