# Schedule RepsCentral’s TikTok upload checks

The scheduler calls the same Cloudflare Pages function as **Check TikTok now** in Video Manager. That function reads the creator’s public embed page and queues drafts in Firestore for review. The scheduled Worker uses one UTC Cron Trigger. Its handler checks the scheduled time in `Europe/London` and makes requests only at **21:15, 21:30, 21:45, 22:00 and 22:15**, through GMT and BST.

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

From this directory under the `dev` branch, run the commands below with your Cloudflare account. Paste the same `TIKTOK_CHECK_SECRET` from Preview when Wrangler prompts.

```sh
npx wrangler login
npx wrangler deploy
npx wrangler secret put TIKTOK_CHECK_SECRET
```

In Cloudflare, open **repscentral-tiktok-detector-dev → Observability → Logs** at the next scheduled UK time. Look for **TikTok check result** and then check **Awaiting Confirmation**. The manual button also retries pending posts. The dev preview uses the site's existing Firebase collections, so test imports create real drafts. Leave them unpublished until ready.

The scheduler uses a single Cron Trigger and no public Worker URL. It makes five Pages requests per day, plus any manual checks, and reuses the existing R2 binding. This workload fits the Cloudflare Free allowances on its own. Account-wide usage still counts toward those allowances.

## 5. Switch to production

Deploy the Pages changes to the production branch. Set the same four secret names in Pages **Production**, with the production check secret. From this directory deploy the production scheduler using `npx wrangler deploy --env production` and set its secret using `npx wrangler secret put TIKTOK_CHECK_SECRET --env production`. Use your production Pages check secret for that prompt. Remove the dev scheduler’s Cron Trigger once you finish testing if you want a single active schedule.

Turn off the old IFTTT applet after the new scheduler is working. Public TikTok playback and manual URL import remain available.
