async function firebaseToken(env, signal) {
  const url = new URL("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword");
  url.searchParams.set("key", env.FIREBASE_WEB_API_KEY);
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      email: env.FIREBASE_SYNC_EMAIL,
      password: env.FIREBASE_SYNC_PASSWORD,
      returnSecureToken: true
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.idToken || !(Number(data.expiresIn) > 0)) {
    throw new Error("Firebase sign-in failed.");
  }
  return data.idToken;
}

function firestoreClient(project, token, signal) {
  const database = "projects/" + project + "/databases/(default)";
  const base = "https://firestore.googleapis.com/v1/" + database + "/documents";
  return {
    get: (collection, id) => database + "/documents/" + collection + "/tiktok-" + id,
    document: id => database + "/documents/videoDrafts/tiktok-" + id,
    async call(method, body) {
      const response = await fetch(base + ":" + method, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        signal: method === "rollback" ? AbortSignal.timeout(1000) : signal,
        body: JSON.stringify(body)
      });
      if (!response.ok) {
        const error = new Error("Firestore " + method + " failed (" + response.status + ").");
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

export async function webhookFirestore(env, signal) {
  return firestoreClient(env.FIREBASE_PROJECT_ID || "reps-central", await firebaseToken(env, signal), signal);
}

export async function queueTikTokDraft(store, id, resolvePost) {
  const { transaction } = await store.call("beginTransaction", {});
  let committed = false;
  try {
    const documents = await store.call("batchGet", {
      transaction,
      documents: ["videoDrafts", "videos"].map(collection => store.get(collection, id))
    });
    if (documents.some(entry => entry.found)) return false;

    // Older manual imports may use a generated document ID and store only the post URL.
    const present = await Promise.all(["videos", "videoDrafts"].map(collectionId =>
      store.call("runQuery", {
        transaction,
        structuredQuery: {
          from: [{ collectionId }],
          select: { fields: [{ fieldPath: "tiktokId" }, { fieldPath: "tiktokUrl" }] }
        }
      })
    ));
    if (present.some(records => records.some(record => existingId(record.document?.fields) === id))) return false;

    const post = await resolvePost();
    await store.call("commit", { transaction, writes: [draftWrite(store, post, post.tiktokUrl)] });
    committed = true;
    return true;
  } finally {
    if (!committed) await store.call("rollback", { transaction }).catch(() => {});
  }
}
