# Schedule RepsCentral’s TikTok upload checks

The scheduler and **Check TikTok now** in Video Manager share the same detection code. The scheduler reads the creator’s public embed page, uses the existing R2 bucket directly, and queues drafts in Firestore for review. The scheduled Worker uses one UTC Cron Trigger. Its handler checks the scheduled time in `Europe/London` and makes requests only at **21:15, 21:30, 21:45, 22:00 and 22:15**, through GMT and BST.

The first successful check records the existing feed through post `7712964485253778710` as historical. Newer IDs are eligible for import. Detection state is stored in the existing private `CATALOG_INDEX_BUCKET` R2 binding. Preview and production use different state keys. Manual and scheduled checks of the same environment share a lock and retry queue. Pending URLs stay queued even if they leave the embed feed. A check processes up to nine pending posts, and unsuccessful posts rotate behind the remaining queue. The public feed exposes a limited set of recent posts, so only uploads visible in a successful feed check can be discovered.

## 1. Verify the dev manual check

Deploy the `dev` branch to Cloudflare Pages Preview. Make sure the existing R2 bucket is bound as `CATALOG_INDEX_BUCKET`. Sign in to [Dev Video Manager](https://dev.repscentral.pages.dev/admin/video-manager/), open **View Videos**, and click **Check TikTok now**. The manual check uses the Firebase admin session. A successful first check reports that existing uploads were recorded. A subsequent check imports any new posts visible on the public embed page.

## 2. Give the scheduled check permission to create drafts

In the `reps-central` Firebase project, reuse the dedicated Email/Password sync account if you configured it before. Otherwise create one in **Authentication → Users → Add user**, save its password privately, and copy its UID. Keep using your normal admin account for Video Manager.

In **Firestore Database → Rules**, add these rules inside the existing `match /databases/{database}/documents` block, substituting the dedicated UID. Preserve the existing site rules. Reuse these permissions if they were set up for the previous sync account.

```text
function isTikTokDetector() {
  return request.auth != null && request.auth.uid == "REPLACE_WITH_SYNC_USER_UID";
}

match /videos/{id} {
  allow read: if isTikTokDetector();
}

match /videoDrafts/{id} {
  allow read: if isTikTokDetector();
  allow create: if isTikTokDetector()
    && request.resource.data.keys().hasOnly([
      "status", "tiktokId", "tiktokUrl", "title", "suggestedTitle", "caption",
      "thumbnailUrl", "postedAt", "captionAuto", "thumbnailAuto",
      "itemIds", "items", "createdAt", "updatedAt"
    ])
    && request.resource.data.status == "awaiting"
    && request.resource.data.tiktokId.matches("^[0-9]+$")
    && id == "tiktok-" + request.resource.data.tiktokId
    && request.resource.data.title == ""
    && request.resource.data.items == []
    && request.resource.data.itemIds == []
    && request.resource.data.createdAt == request.time
    && request.resource.data.updatedAt == request.time;
}
```

Your administrator still needs its own permissions to review and publish drafts. If Firebase denies access, check the sync UID, the relevant Firestore rules, and any App Check enforcement for these server calls.


## 3. Configure Preview secrets in Cloudflare

Under **Workers & Pages → repscentral → Settings → Variables and Secrets**, add these encrypted secrets to **Preview** and redeploy the Pages preview.

| Secret | Value |
| --- | --- |
| `TIKTOK_CHECK_SECRET` | A new random secret at least 32 characters long |
| `FIREBASE_WEB_API_KEY` | The existing Firebase project's web API key |
| `FIREBASE_SYNC_EMAIL` | The dedicated Firebase sync user's email |
| `FIREBASE_SYNC_PASSWORD` | The dedicated Firebase sync user's password |

## 4. Deploy the dev scheduler

Deploy `repscentral-tiktok-detector-dev` from the `dev` GitHub branch. The Worker config binds `CATALOG_INDEX_BUCKET` to the existing `repscentral-catalog` bucket and selects the existing Preview state keys. Keep the Pages Preview bindings and secrets for Video Manager.

In **Workers & Pages → repscentral-tiktok-detector-dev → Settings → Variables and Secrets**, add the following as encrypted **Secret** values. Use the same values configured for Pages Preview.

- `FIREBASE_WEB_API_KEY`
- `FIREBASE_SYNC_EMAIL`
- `FIREBASE_SYNC_PASSWORD`
- `ZERNIO_API_KEY`

Keep the existing `TIKTOK_CHECK_SECRET` on the Worker. It must match Pages Preview for the service binding call. The Worker does not need a Pages URL.

At the next scheduled UK time, look in the Worker’s **Observability → Logs** for the `tiktok_automation` run. Drafts appear under **Awaiting Confirmation**. Manual and scheduled detection share the existing retry queue and per-operation locks. Cron and the browser diagnostic also share a scheduler-wide R2 lease. This workload fits the Cloudflare Free allowances on its own. Account-wide usage still counts toward those allowances.

## 5. Switch to production

Deploy the Pages changes to the production branch. Before deploying the production Worker, add the production Pages `CATALOG_INDEX_BUCKET` bucket mapping to `env.production.r2_buckets` in the Worker config. Keep `TIKTOK_STATE_ENV` set to `production`. Configure the equivalent Production secrets on both Pages and the Worker, including the same production `TIKTOK_CHECK_SECRET`. If you want the browser diagnostic in production, bind `TIKTOK_SCHEDULER` in Pages Production to the production scheduler. Remove the dev scheduler’s Cron Trigger once you finish testing if you want a single active schedule.

Turn off the old IFTTT applet after the new scheduler is working. Public TikTok playback and manual URL import remain available.

## Cross-platform publishing through Zernio

Add `ZERNIO_API_KEY` as an encrypted runtime secret in both **Cloudflare Pages Preview** and **repscentral-tiktok-detector-dev** so both the Video Manager and the scheduler can use Zernio. In the Worker dashboard, use **Settings → Variables and Secrets → Add → Secret**. Workers Builds settings are for the build process. Wrangler keeps dashboard variables and encrypted secrets on deploy, and the dev scheduler build fails if the runtime Zernio secret is absent. Restore a missing key through the dashboard and run the Git build again.

New submissions compare TikTok encodes, TikWM HD and standard links, WatchWithoutApp and the shared cache. Small MP4 range reads measure source dimensions, codec and bitrate when available. The selected original file is streamed to Zernio. The Worker logs `publishing.mp4_selected` with the selected provider, quality, file size and whether the probe budget was exhausted. The browser diagnostic exercises this selector without staging or publishing media.

Connect one YouTube channel and one Instagram Creator or Business account in Zernio. The first two connected accounts include publishing and API access. The integration pauses submissions if its account list exceeds two connections. Do not connect TikTok in Zernio for this workflow.

In Video Manager, open **Cross-platform publishing** and click **Check Zernio accounts**. Both destinations start off. Enabling one explicitly records the newest existing TikTok ID and the activation time. Only posts published and detected after that cutoff qualify for that destination. YouTube defaults to **Private** in the control. Select the visibility before enabling it. Instagram uses the connected account's audience settings. Disabling a platform stops new submissions and retries for that activation. Zernio may finish a post it already accepted.

The scheduler reads the same R2 playback cache as Video Manager. For an uncached post, it reuses the site’s TikWM playback request and TikTok H.264 metadata. WatchWithoutApp is the last fallback if these sources cannot supply a playable MP4. The scheduler verifies the link by reading a small byte range. The browser diagnostic stops at that read. A normal enabled publishing run streams the file to Zernio and submits one record per destination. Compatible original covers are included. A caption that exceeds a platform’s cap is shortened at that cap. Posts already submitted are reconciled by their Zernio IDs. Failed posts are retried in place, and ambiguous creates use an idempotency key within Zernio's retry window. A **Needs review** status means the prior outcome could not be confirmed safely.

For a read-only check, leave both destinations off. Use **Check Zernio accounts** to verify the account names. No video gets sent to Zernio until you enable a destination and a qualifying new TikTok is detected. Check the next scheduled Worker run or click **Check publishing now** to refresh statuses.

[Zernio account limits](https://docs.zernio.com/pricing) · [Instagram setup](https://docs.zernio.com/platforms/instagram) · [YouTube setup](https://docs.zernio.com/platforms/youtube)

## Run a read-only scheduler test from the browser

On the Cloudflare **repscentral** Pages project, select **Preview → Settings → Bindings → Add → Service binding**. Name the binding `TIKTOK_SCHEDULER` and select `repscentral-tiktok-detector-dev`. Redeploy Pages after saving the binding. The scheduled Worker keeps its existing settings, and Pages and the Worker share the same existing `TIKTOK_CHECK_SECRET`.

In Dev Video Manager, sign in and choose **REPURPOSE → Run scheduled check now**. This invokes the deployed scheduler as 21:45 UK time. Pages authenticates the admin and invokes the Worker over the private service binding with the shared check secret. The Worker acquires the R2 lease directly and uses its own Firebase sync credentials and Zernio API key. There is no HTTP callback to Pages. It checks the embed, the draft candidates and Firestore read permissions, the sample MP4, the connected accounts, and each enabled destination. It uses the normal scheduler lock and does not commit drafts, create posts, retry a real post, or change any switches. The result includes a Run ID that you can search in the Worker and Pages Observability logs under `tiktok_automation`.
