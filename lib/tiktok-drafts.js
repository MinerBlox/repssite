import { fetchWithoutRedirect } from "./edge-fetch.js";
async function firebaseToken(env, signal, trace) {
  if (!env.FIREBASE_WEB_API_KEY || !env.FIREBASE_SYNC_EMAIL || !env.FIREBASE_SYNC_PASSWORD) {
    throw new Error("Firebase sync credentials are incomplete.");
  }
  const url = new URL("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword");
  url.searchParams.set("key", env.FIREBASE_WEB_API_KEY);
  const response = await fetchWithoutRedirect(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      email: env.FIREBASE_SYNC_EMAIL,
      password: env.FIREBASE_SYNC_PASSWORD,
      returnSecureToken: true
    })
  });
  trace?.event("firebase.authentication.http", { status: response.status });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.idToken || !(Number(data.expiresIn) > 0)) {
    throw Object.assign(new Error("Firebase sync account sign-in failed."), { status: response.status });
  }
  return data.idToken;
}

function firestoreClient(project, token, signal, trace) {
  const database = "projects/" + project + "/databases/(default)";
  const base = "https://firestore.googleapis.com/v1/" + database + "/documents";
  return {
    get: (collection, id) => database + "/documents/" + collection + "/tiktok-" + id,
    document: id => database + "/documents/videoDrafts/tiktok-" + id,
    async call(method, body) {
      const response = await fetchWithoutRedirect(base + ":" + method, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        signal: method === "rollback" ? AbortSignal.timeout(1000) : signal,
        body: JSON.stringify(body)
      });
      trace?.event("firestore.http", { operation: method, status: response.status });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        const status = typeof payload.error?.status === "string" && /^[A-Z_]{1,50}$/.test(payload.error.status) ? payload.error.status : "";
        const error = new Error("Firestore " + method + " failed (" + response.status + ")" + (status ? ": " + status : "") + ".");
        error.status = response.status;
        throw error;
      }
      return response.json();
    }
  };
}

function existingId(fields) {
  return fields?.tiktokId?.stringValue
    || fields?.tiktokUrl?.stringValue?.match(/\/(?:video|photo)\/(\d+)(?:[/?#]|$)/)?.[1];
}

function draftWrite(store, post, tiktokUrl) {
  const strings = Object.fromEntries(Object.entries({
    status: "awaiting", tiktokId: post.id, tiktokUrl, title: "",
    suggestedTitle: post.suggestedTitle, caption: post.caption, thumbnailUrl: post.thumbnailUrl
  }).map(([key, value]) => [key, { stringValue: value }]));

  return {
    currentDocument: { exists: false },
    update: {
      name: store.document(post.id),
      fields: {
        ...strings,
        captionAuto: { booleanValue: Boolean(post.caption) },
        thumbnailAuto: { booleanValue: Boolean(post.thumbnailUrl) },
        postedAt: { integerValue: String(post.postedAt) },
        itemIds: { arrayValue: { values: [] } },
        items: { arrayValue: { values: [] } }
      }
    },
    updateTransforms: ["createdAt", "updatedAt"].map(fieldPath => ({
      fieldPath, setToServerValue: "REQUEST_TIME"
    }))
  };
}

export async function openTikTokDraftStore(env, signal, adminToken = "", trace) {
  return firestoreClient(env.FIREBASE_PROJECT_ID || "reps-central", adminToken || await firebaseToken(env, signal, trace), signal, trace);
}

export async function queueTikTokDrafts(store, candidates, resolvePost, { dryRun = false, trace } = {}) {
  // Match the web SDK's optimistic transaction model: read documents, then
  // atomically verify their absence and create new drafts with preconditions.
  const documents = new Map(candidates.flatMap(({ id }) =>
    ["videoDrafts", "videos"].map(collection => [store.get(collection, id), id])));
  const matches = documents.size ? await store.call("batchGet", { documents: [...documents.keys()] }) : [];
  const known = new Set(matches.flatMap(entry => entry.found && documents.has(entry.found.name)
    ? [documents.get(entry.found.name)] : []));
  const missing = new Set(matches.map(entry => entry.missing).filter(Boolean));
  if (known.size < candidates.length || (dryRun && !candidates.length)) {
    // Keep legacy duplicate checks for videos saved under generated document IDs.
    const lists = await Promise.all(["videos", "videoDrafts"].map(collectionId =>
      store.call("runQuery", {
        structuredQuery: {
          from: [{ collectionId }],
          ...(!candidates.length ? { limit: 1 } : {}),
          select: { fields: [{ fieldPath: "tiktokId" }, { fieldPath: "tiktokUrl" }] }
        }
      })
    ));
    for (const records of lists) {
      for (const record of records) {
        const id = existingId(record.document?.fields);
        if (id) known.add(id);
      }
    }
  }
  const duplicates = candidates.filter(post => known.has(post.id)).map(post => post.id);
  const newPosts = candidates.filter(post => !known.has(post.id));
  const ready = [];
  for (let index = 0; index < newPosts.length; index += 3) {
    const results = await Promise.allSettled(newPosts.slice(index, index + 3).map(resolvePost));
    for (const [offset, result] of results.entries()) {
      if (result.status === "fulfilled" && result.value) ready.push(result.value);
      else if (result.status === "rejected") trace?.failure("repscentral.draft.metadata", result.reason);
      else trace?.event("repscentral.draft.metadata_missing", { postId: newPosts[index + offset].id });
    }
  }
  if (ready.length && !dryRun) {
    const writes = [];
    for (const post of ready) {
      const live = store.get("videos", post.id), draft = store.document(post.id);
      if (!missing.has(live) || !missing.has(draft)) throw new Error("Could not verify that both TikTok documents are absent.");
      // Verify that the canonical published video has not appeared since the read.
      // The draft write also requires exists:false, so no existing draft is overwritten.
      writes.push({ verify: live, currentDocument: { exists: false } }, draftWrite(store, post, post.tiktokUrl));
    }
    await store.call("commit", { writes });
  }
  trace?.event("repscentral.drafts", { candidates: candidates.length, ready: ready.length, duplicates: duplicates.length, dryRun });
  return { created: ready.map(post => post.id), duplicates };
}
