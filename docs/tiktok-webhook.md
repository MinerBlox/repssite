# TikTok imports from IFTTT

RepsCentral accepts a public TikTok post URL, fetches its public caption and thumbnail with the same metadata importer used by Video Manager, and queues a draft. An admin still edits the draft and chooses **Go Live**. A repeat delivery for a queued, published, or dismissed TikTok post returns a successful duplicate response.

## 1. Set up the Firebase sync account

In the `reps-central` Firebase project, reuse the dedicated Email/Password sync account if you configured it before. Otherwise create one in **Authentication → Users → Add user**, save its password privately, and copy its UID. Keep using your normal admin account for Video Manager.

In **Firestore Database → Rules**, add these rules inside the existing `match /databases/{database}/documents` block, substituting the dedicated UID. Preserve the existing site rules. If the previous Worker rules already grant this UID these exact permissions, reuse them.

```text
function isTikTokWebhook() {
  return request.auth != null && request.auth.uid == "REPLACE_WITH_SYNC_USER_UID";
}

match /videos/{id} {
  allow read: if isTikTokWebhook();
}

match /videoDrafts/{id} {
  allow read: if isTikTokWebhook();
  allow create: if isTikTokWebhook()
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

## 2. Configure Cloudflare Pages

In Cloudflare, open **Workers & Pages → repscentral → Settings → Variables and Secrets**. Select **Preview** for `dev`, and add these encrypted secrets.

| Name | Value |
| --- | --- |
| `TIKTOK_WEBHOOK_SECRET` | A new random secret at least 32 characters long |
| `FIREBASE_WEB_API_KEY` | The web API key from Firebase project settings |
| `FIREBASE_SYNC_EMAIL` | The dedicated Firebase sync user's email |
| `FIREBASE_SYNC_PASSWORD` | Its password |

The Firebase project ID defaults to `reps-central`. Redeploy the `dev` Preview build after saving the settings. The current `dev` build uses the shared Firebase project, so a test import creates a real draft. Leave it in Awaiting Confirmation until ready to publish.

## 3. Set the IFTTT action

Keep the existing TikTok **New video** trigger. Use **Webhooks → Make a web request** as its action.

| Field | Value |
| --- | --- |
| URL | `https://dev.repscentral.pages.dev/api/tiktok-webhook` |
| Method | `POST` |
| Content Type | `application/json` |
| Additional Headers | `Authorization: Bearer YOUR_WEBHOOK_SECRET` |
| Body | `{"url":"<<<{{ShareUrl}}>>>"}` |

Replace `YOUR_WEBHOOK_SECRET` with the exact value configured in Cloudflare. Use **Add ingredient → Share url** to insert `ShareUrl` in the body if IFTTT does not resolve a typed ingredient. Keep the JSON quotes and the triple-angle escaping around the ingredient.

Open **Video Manager → View Videos → Awaiting Confirmation** after IFTTT processes a new upload. A new draft returns HTTP `201`. A duplicate returns HTTP `200`. Invalid authorization returns `401`, an invalid body or TikTok URL returns `400`, and an unsupported content type returns `415`. TikTok metadata failures return `502`. Missing configuration or a temporary Firebase failure returns `503`.

## 4. Switch to the production endpoint

Deploy this code to the branch serving `repscentral.com`, add the four secrets to the Cloudflare Pages **Production** environment, and redeploy. Change the IFTTT action URL to `https://repscentral.com/api/tiktok-webhook`. Use the production webhook secret in its Authorization header.

If the old `repscentral-tiktok-inbox` Worker was deployed, remove its Cron Trigger in the Cloudflare dashboard. The media playback cache warmer and manual metadata import remain part of the site.
