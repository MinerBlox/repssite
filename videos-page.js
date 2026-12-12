import "/site-analytics.js?v=2026-07-07-videos-firestore";
import { videoSearchText, matchesVideoSearch } from "/lib/video-search.mjs?v=1";
import { assetUrl, fetchVideoMetadata, gridMessage, linkedItems, renderVideoGrid, sortVideos, tiktokUrl } from "/video-grid.js?v=slides-audio";

import { createNativePlayer, createSlideshow, createTikTokPlayer, preloadSlideshow } from "/native-video-player.js?v=inline-playback-20261212";
import { forgetTikTokMedia, lookupSharedTikTokMedia, lookupTikTokMedia, mediaCacheKey, readSharedTikTokMedia, readTikTokMedia } from "/tiktok-playback-cache.js?v=slides-audio";

const get = id => document.getElementById(id);
const grid = get("video-grid");
const dialog = get("video-details");
const priceHelp = get("price-help");
const mobileVideo = matchMedia("(max-width: 700px)");
function isMobilePlayback() {
  return mobileVideo.matches || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}
function sharedLinkNeedsTap() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  const embedded = !ua.includes("Safari/") || /Instagram|FBAN|FBAV|FB_IAB|Snapchat|TikTok|Bytedance|musical_ly|Twitter|MicroMessenger/i.test(ua);
  return ios && embedded;
}
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let pageScrollBeforeVideo = null;
const player = get("details-player");
const poster = get("details-poster");
const play = get("details-play");
const loader = get("details-loader");
const message = get("details-player-message");
const cover = get("details-cover");
const avatar = get("details-avatar");
const list = get("details-items");
const defaultAvatar = "/systemimages/repscentrallogo.png";
const maxProducts = 50;
let videosById = new Map();
let videoSearchIndex = new Map();
const searchInput = get("video-search-input");
const searchClear = get("video-search-clear");
const searchStatus = get("video-search-status");

function applyVideoSearch() {
  const query = searchInput.value.trim();
  searchClear.hidden = !searchInput.value;
  if (!videosLoaded) return;
  let count = 0;
  for (const tile of grid.querySelectorAll("[data-video-id]")) {
    const match = !query || matchesVideoSearch(videoSearchIndex.get(tile.dataset.videoId) || "", query);
    tile.hidden = !match;
    if (match) count++;
  }
  searchStatus.hidden = !query;
  searchStatus.textContent = count ? `${count} matching video${count === 1 ? "" : "s"}` : "No videos match your search. Try another item, title or date.";
}
searchInput.addEventListener("input", applyVideoSearch);
searchClear.addEventListener("click", () => { searchInput.value = ""; applyVideoSearch(); searchInput.focus(); });
let detail = null;
let activePlayer = null;
let ratesPromise;
let rates = {};

function postId(url) {
  if (!url) return "";
  return new URL(url).pathname.match(/\/(?:video|photo)\/(\d+)\/?$/)?.[1] || "";
}

function postHandle(url) {
  if (!url) return "";
  return new URL(url).pathname.match(/^\/@([^/]+)/)?.[1] || "";
}

function setImage(image, url) {
  if (!url) {
    image.hidden = true;
    image.removeAttribute("src");
    return;
  }
  if (image.getAttribute("src") !== url) image.src = url;
  image.hidden = false;
}

function setPlayerMessage(text = "") {
  message.textContent = text;
  message.hidden = !text;
}

function stopPlayback() {
  detail?.resolution?.abort();
  if (detail) detail.resolution = null;
  loader.hidden = true;
  activePlayer?.destroy?.();
  activePlayer?.element.remove();
  activePlayer = null;
  poster.hidden = false;
}

function setPlayerAvailability() {
  play.hidden = !(detail?.mediaUrl || detail?.url);
  const label = detail?.ended ? "Replay video" : "Play video";
  play.setAttribute("aria-label", label);
  play.textContent = detail?.ended ? "↻ Replay" : "▶";
  setPlayerMessage(play.hidden ? "This video has no playback source." : "");
}

function showProfile(video, session) {
  const metadata = session.metadata;
  const media = session.mediaProfile;
  const name = media?.authorName || metadata?.authorName || video.authorName || "Reps Central";
  const handle = media?.authorHandle || metadata?.authorHandle || video.authorHandle || postHandle(session.url);
  get("details-author").textContent = name;
  get("details-handle").textContent = handle ? "@" + handle : "";
  get("details-handle").hidden = !handle;
  const authorImages = [media?.authorAvatar, metadata?.authorAvatar, video.authorAvatar].map(assetUrl);
  setImage(avatar, authorImages.find(url => url && !session.failedAvatars.has(url)) || defaultAvatar);

  const caption = get("details-caption");
  caption.textContent = video.caption || metadata?.caption || "";
  caption.hidden = !caption.textContent;
  const watch = get("details-watch");
  watch.hidden = !session.url;
  if (session.url) watch.href = session.url;
  else watch.removeAttribute("href");
}

function openMedia(video, url, initialCover) {
  stopPlayback();
  const session = {
    id: video.id, url, failedAvatars: new Set(), postId: postId(url), mediaUrl: assetUrl(video.mediaUrl), savedThumbnail: video.thumbnailUrl,
    productKey: "", products: new Map(), slideshow: Boolean(url && new URL(url).pathname.includes("/photo/"))
  };
  detail = session;
  setImage(cover, initialCover || assetUrl(video.thumbnailUrl));
  setPlayerAvailability();
  if (!url) return session;

  void fetchVideoMetadata(url).then(metadata => {
    if (detail !== session || !dialog.open) return;
    session.metadata = metadata;
    const resolvedId = String(metadata?.postId || "");
    session.postId ||= (/^\d+$/.test(resolvedId) ? resolvedId : postId(tiktokUrl(metadata?.url)));
    if (cover.hidden || !cover.getAttribute("src")) setImage(cover, assetUrl(metadata?.thumbnailUrl));
    if (metadata?.url) session.slideshow ||= Boolean(tiktokUrl(metadata.url) && new URL(metadata.url).pathname.includes("/photo/"));
    const current = videosById.get(session.id);
    if (current) showProfile(current, session);
  });
  return session;
}

function preferredCurrency() {
  try {
    return localStorage.getItem("rc-currency") || "CNY";
  } catch {
    return "CNY";
  }
}

function priceLabel(value) {
  if (value == null || value === "") return "Price unavailable";
  const amount = Number(String(value).trim().replace(/^[¥￥]\s*/, ""));
  if (!Number.isFinite(amount)) return String(value);
  const currency = preferredCurrency();
  const rate = Number(rates[currency]);
  if (currency !== "CNY" && rate > 0) {
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency, currencyDisplay: "narrowSymbol" })
        .format(amount * rate) + " · ¥" + amount.toFixed(2);
    } catch {}
  }
  return "¥" + amount.toFixed(2);
}

function loadRates() {
  if (preferredCurrency() === "CNY") return;
  if (ratesPromise) return ratesPromise;
  try {
    rates = JSON.parse(localStorage.getItem("rc-cny-rates") || "null")?.rates || {};
  } catch {}
  ratesPromise = fetch("https://api.frankfurter.dev/v1/latest?base=CNY")
    .then(response => response.ok ? response.json() : null)
    .then(data => { if (data?.rates) rates = data.rates; })
    .catch(() => {});
  return ratesPromise;
}

async function loadProducts(items) {
  async function loadAlbum(album, ids) {
    const requests = [];
    for (let start = 0; start < ids.length; start += maxProducts) {
      const endpoint = new URL("/api/catalog", location.origin);
      endpoint.searchParams.set("album", album);
      for (const id of ids.slice(start, start + maxProducts)) endpoint.searchParams.append("ids", id);
      requests.push(fetch(endpoint, { cache: "no-store" })
        .then(response => response.ok ? response.json() : null)
        .then(data => Array.isArray(data?.products) ? data.products : [])
        .catch(() => []));
    }
    return (await Promise.all(requests)).flat();
  }

  const groups = {
    spreadsheet: items.filter(item => item.collection !== "videoproducts").map(item => item.id),
    video: items.filter(item => item.collection === "videoproducts").map(item => item.id)
  };
  const [spreadsheet, video] = await Promise.all([
    loadAlbum("spreadsheet", groups.spreadsheet), loadAlbum("video", groups.video)
  ]);
  const products = new Map([...spreadsheet, ...video].map(product => [String(product.id), product]));

  // An item can keep its ID when an admin moves it to the other catalogue.
  const replacements = await Promise.all([
    loadAlbum("spreadsheet", groups.video.filter(id => !products.has(id))),
    loadAlbum("video", groups.spreadsheet.filter(id => !products.has(id)))
  ]);
  for (const product of replacements.flat()) products.set(String(product.id), product);
  return products;
}

function productHref(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value, location.origin + "/");
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function drawItems(items, session) {
  const fragment = document.createDocumentFragment();
  const rows = new Map();
  for (const item of items) {
    const linkDead = item.linkDead === true;
    const current = linkDead ? null : session.products.get(item.id);
    const product = { ...item, ...current };
    const row = document.createElement("li");
    row.className = "details-item";
    const picture = document.createElement("span");
    picture.className = "details-item-image";
    const thumbnail = assetUrl(product.imageUrl || item.imageUrl);
    if (linkDead) {
      picture.classList.add("details-item-gravestone");
      const icon = document.createElement("img");
      icon.alt = "";
      icon.src = "/link-dead.svg";
      picture.append(icon);
    } else if (thumbnail) {
      const image = document.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = thumbnail;
      picture.append(image);
    }

    const copy = document.createElement("div");
    const name = document.createElement("p");
    name.className = "details-item-name";
    name.textContent = product.name || "Item " + item.id;
    const price = document.createElement("p");
    price.className = "details-item-price";
    price.textContent = linkDead ? "Link Dead - No longer available" : priceLabel(product.price ?? product.priceCny ?? item.price);
    copy.append(name, price);
    row.append(picture, copy);
    rows.set(item.id, row);
    if (linkDead) continue;

    const outbound = productHref(current ? current.agentUrl || current.productUrl : item.agentUrl);
    const target = outbound || "/items/" + encodeURIComponent(item.id) + "/";
    const link = document.createElement("a");
    link.className = "details-item-link";
    link.textContent = "LINK";
    link.setAttribute("aria-label", "Open link for " + name.textContent);
    if (session.loadingProducts && !outbound) {
      link.setAttribute("aria-disabled", "true");
    } else {
      link.href = target;
    }
    if (outbound) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.dataset.outboundItem = item.id;
    }
    row.append(link);
  }
  const video = videosById.get(session.id);
  const slides = Array.isArray(video?.slides) ? video.slides : [];
  const assigned = new Set();
  function heading(label) {
    const row = document.createElement("li");
    row.className = "details-slide-heading";
    row.textContent = label;
    fragment.append(row);
  }
  slides.forEach((slide, index) => {
    heading("Slide " + (index + 1));
    const slideItems = (Array.isArray(slide?.itemIds) ? slide.itemIds : []).filter(id => rows.has(id));
    if (slide?.noItems || !slideItems.length) {
      const row = document.createElement("li");
      row.className = "details-slide-empty";
      row.textContent = "No items on this slide";
      fragment.append(row);
    } else for (const id of slideItems) {
      fragment.append(rows.get(id).cloneNode(true));
      assigned.add(id);
    }
  });
  const remainder = items.filter(item => !assigned.has(item.id));
  if (slides.length && remainder.length) heading("Other items");
  for (const item of remainder) fragment.append(rows.get(item.id));
  list.replaceChildren(fragment);
  get("details-empty").hidden = items.length > 0 || slides.length > 0;
}

function renderItems(video, session) {
  const items = linkedItems(video).filter(item => item.id !== "." && item.id !== "..");
  const sources = items.filter(item => item.linkDead !== true && item.id.length <= 256 && !item.id.includes("/"));
  const key = JSON.stringify(sources.map(item => [item.id, item.collection || ""]));
  if (session.productKey !== key) {
    session.productKey = key;
    session.loadingProducts = sources.length > 0;
    if (sources.length) {
      void loadProducts(sources).then(products => {
        if (detail !== session || session.productKey !== key || !dialog.open) return;
        session.products = products;
        session.loadingProducts = false;
        const current = videosById.get(session.id);
        if (current) renderItems(current, session);
      });
      const currency = loadRates();
      if (currency) void currency.then(() => {
        if (detail === session && session.productKey === key && dialog.open) {
          const current = videosById.get(session.id);
          if (current) drawItems(linkedItems(current).filter(item => item.id !== "." && item.id !== ".."), session);
        }
      });
    }
  }
  drawItems(items, session);
}

function renderDetails(video, initialCover = "") {
  const url = tiktokUrl(video.tiktokUrl);
  const title = video.title || "Untitled video";
  const session = detail?.id === video.id && detail.url === url && detail.mediaUrl === assetUrl(video.mediaUrl)
    ? detail : openMedia(video, url, initialCover);
  if (session.savedThumbnail !== video.thumbnailUrl) {
    session.savedThumbnail = video.thumbnailUrl;
    setImage(cover, assetUrl(video.thumbnailUrl) || assetUrl(session.metadata?.thumbnailUrl));
  }
  get("details-title").textContent = title;
  const iframe = player.querySelector("iframe");
  if (iframe) iframe.title = title + " on TikTok";
  showProfile(video, session);
  renderItems(video, session);
}

async function resolvePlayback(session, key, allowCached) {
  const resolution = new AbortController();
  session.resolution = resolution;
  const loaderDelay = setTimeout(() => {
    if (session.resolution !== resolution) return;
    poster.hidden = true;
    loader.hidden = false;
  }, 180);
  const timeout = setTimeout(() => resolution.abort(), 13000);
  try {
    return await (allowCached
      ? lookupSharedTikTokMedia(session.id, key, resolution.signal)
      : lookupTikTokMedia(key, resolution.signal));
  } catch {
    return null;
  } finally {
    clearTimeout(loaderDelay);
    clearTimeout(timeout);
    if (session.resolution === resolution) {
      session.resolution = null;
      loader.hidden = true;
    }
  }
}

async function startPlayback(allowCached = true) {
  const session = detail;
  if (!session || session.inlineBlocked || activePlayer || session.resolution || !dialog.open || !(session.mediaUrl || session.url)) return;
  const key = !session.mediaUrl && session.url ? mediaCacheKey(session.url) : "";
  const cached = key && allowCached ? readTikTokMedia(key) : null;
  const media = cached || (key ? await resolvePlayback(session, key, allowCached) : null);
  if (detail !== session || !dialog.open) return;
  const title = get("details-title").textContent;
  const finish = () => {
    if (detail !== session || !dialog.open) return;
    const restoreFocus = !mobileVideo.matches || player.contains(document.activeElement);
    session.ended = true;
    stopPlayback();
    setPlayerAvailability();
    if (restoreFocus) play.focus({ preventScroll: mobileVideo.matches });
  };
  const fail = () => {
    if (detail !== session || !dialog.open) return;
    const restoreFocus = !mobileVideo.matches || player.contains(document.activeElement);
    stopPlayback();
    setPlayerAvailability();
    setPlayerMessage(session.url ? "Playback is unavailable here. Use Watch on TikTok." : "This video file could not load.");
    if (restoreFocus) play.focus({ preventScroll: mobileVideo.matches });
  };

  function handleInlineBlocked() {
    if (detail !== session || !dialog.open) return;
    session.inlineBlocked = true;
    stopPlayback();
    play.hidden = true;
    setPlayerMessage("This in-app browser forces fullscreen. Open this page in Safari or your browser to watch inline.");
  }

  function handleMediaError() {
    if (detail !== session || !dialog.open) return;
    if (media && key) forgetTikTokMedia(key, media);
    if (allowCached && (cached || media?.shared)) {
      stopPlayback();
      void startPlayback(false);
    } else if (session.slideshow && session.postId) {
      stopPlayback();
      mount(createTikTokPlayer(session.postId, title, { onEnded: finish, onError: fail, slideshow: true, inlineOnly: isMobilePlayback() }));
    } else {
      fail();
    }
  }

  function mount(current) {
    activePlayer = current;
    session.ended = false;
    poster.hidden = true;
    player.append(current.element);
    current.start({ focus: !mobileVideo.matches });
  }

  const videoUrl = session.mediaUrl || media?.videoUrl;
  if (media?.images.length) {
    session.slideshow = true;
    session.mediaProfile = media;
    session.imageCount = media.images.length;
    const current = videosById.get(session.id);
    if (current) {
      showProfile(current, session);
      renderItems(current, session);
    }
    mount(createSlideshow(media.images, title, handleMediaError, media.audioUrl));
  } else if (videoUrl) {
    mount(createNativePlayer(videoUrl, title, handleMediaError, finish, { inlineOnly: isMobilePlayback(), onInlineBlocked: handleInlineBlocked }));
  } else if (session.slideshow && session.postId) {
    mount(createTikTokPlayer(session.postId, title, { onEnded: finish, onError: fail, slideshow: true, inlineOnly: isMobilePlayback() }));
  } else {
    fail();
  }
}

play.addEventListener("click", () => void startPlayback());

avatar.addEventListener("error", () => {
  const current = avatar.getAttribute("src");
  const video = videosById.get(detail?.id);
  const candidates = [detail?.mediaProfile?.authorAvatar, detail?.metadata?.authorAvatar, video?.authorAvatar]
    .map(assetUrl).filter(Boolean);
  detail?.failedAvatars?.add(current);
  const next = candidates.find(url => url !== current && !detail?.failedAvatars?.has(url));
  if (current !== defaultAvatar) setImage(avatar, next || defaultAvatar);
});
cover.addEventListener("error", () => {
  setImage(cover, assetUrl(detail?.metadata?.thumbnailUrl) !== cover.getAttribute("src")
    ? assetUrl(detail?.metadata?.thumbnailUrl) : "");
});
list.addEventListener("click", event => {
  const outbound = event.target.closest("[data-outbound-item]");
  if (outbound) window.rcTrackProductInteraction?.(outbound.dataset.outboundItem, "outboundClicks");
});

const prefetchedVideoKeys = new Set();

function prefetchVideoLink(video) {
  const source = tiktokUrl(video?.tiktokUrl);
  if (!source || video.mediaUrl) return;
  const key = mediaCacheKey(source);
  const cached = readTikTokMedia(key);
  if (cached?.images?.length) { preloadSlideshow(cached.images); return; }
  if (cached || prefetchedVideoKeys.has(key)) return;
  prefetchedVideoKeys.add(key);
  const photo = new URL(source).pathname.includes("/photo/");
  void readSharedTikTokMedia(video.id, key, AbortSignal.timeout?.(3500)).then(async entry => {
    const media = entry || (photo ? await lookupTikTokMedia(key) : null);
    if (media?.images?.length) preloadSlideshow(media.images);
  }).catch(() => {});
}

function prefetchFocusedTile(event) {
  const id = event.target.closest("[data-video-id]")?.dataset.videoId;
  if (id) prefetchVideoLink(videosById.get(id));
}

grid.addEventListener("pointerover", prefetchFocusedTile);
grid.addEventListener("focusin", prefetchFocusedTile);

const videoParam = "videoid";
const linkedVideoId = () => new URL(location.href).searchParams.get(videoParam);
let videosLoaded = false;

function updateVideoUrl(id, push = false) {
  const url = new URL(location.href);
  if (id) url.searchParams.set(videoParam, id);
  else url.searchParams.delete(videoParam);
  if (url.href === location.href) return;
  history[push ? "pushState" : "replaceState"](history.state, "", url);
}

function openVideo(video, initialCover = "", { fromSharedLink = false } = {}) {
  if (dialog.open && detail?.id === video.id) return;
  if (priceHelp.open) priceHelp.close();
  renderDetails(video, initialCover);
  if (!dialog.open) {
    pageScrollBeforeVideo ??= window.scrollY;
    document.body.style.setProperty("--video-page-offset", -pageScrollBeforeVideo + "px");
    dialog.showModal();
  }
  dialog.scrollTop = 0;
  if (!(fromSharedLink && sharedLinkNeedsTap())) void startPlayback();
}

function syncVideoFromUrl() {
  if (!videosLoaded || get("modal-overlay")?.style.display === "flex") return;
  const id = linkedVideoId();
  const video = id && videosById.get(id);
  if (video) {
    openVideo(video, "", { fromSharedLink: true });
  } else if (dialog.open) {
    dialog.close();
  }
}

window.addEventListener("popstate", syncVideoFromUrl);
document.addEventListener("rc-tutorial-closed", syncVideoFromUrl);

grid.addEventListener("click", event => {
  const tile = event.target.closest("[data-video-id]");
  const video = videosById.get(tile?.dataset.videoId);
  if (!video) return;
  updateVideoUrl(video.id, true);
  openVideo(video, tile.querySelector("img")?.currentSrc);
});

function isBackdrop(event, modal) {
  if (event.target !== modal) return false;
  const frame = modal.getBoundingClientRect();
  return event.clientX < frame.left || event.clientX > frame.right
    || event.clientY < frame.top || event.clientY > frame.bottom;
}

for (const modal of [dialog, priceHelp]) {
  let pointerStartedOutside = false;
  modal.addEventListener("pointerdown", event => {
    pointerStartedOutside = isBackdrop(event, modal);
  });
  modal.addEventListener("click", event => {
    if (pointerStartedOutside && isBackdrop(event, modal)) modal.close();
    pointerStartedOutside = false;
  });
  modal.addEventListener("close", () => {
    pointerStartedOutside = false;
  });
}

get("price-help-trigger").addEventListener("click", () => priceHelp.showModal());
get("details-items-jump").addEventListener("click", () => {
  const top = dialog.scrollTop + get("details-items-title").getBoundingClientRect().top
    - dialog.getBoundingClientRect().top - 52;
  dialog.scrollTo({ top, behavior: reducedMotion.matches ? "instant" : "smooth" });
});

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  if (priceHelp.open) priceHelp.close();
  if (pageScrollBeforeVideo !== null) {
    document.body.style.removeProperty("--video-page-offset");
    window.scrollTo({ top: pageScrollBeforeVideo, behavior: "instant" });
    pageScrollBeforeVideo = null;
  }
  const closedId = detail?.id;
  if (closedId && linkedVideoId() === closedId) updateVideoUrl(null);
  stopPlayback();
  detail = null;
  const previous = [...grid.querySelectorAll("[data-video-id]")].find(button => button.dataset.videoId === closedId);
  previous?.focus({ preventScroll: true });
});

let feedRequest;
let feedCheckedAt = 0;
let lastFeed = "";

async function loadVideoFeed() {
  if (feedRequest) return feedRequest;
  feedRequest = (async () => {
    let data;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch("/api/videos-feed", { cache: "no-store" });
      if (response.ok) { data = await response.json(); break; }
      if (response.status !== 503 || attempt) throw new Error("Video feed lookup failed.");
    }
    if (!Array.isArray(data?.videos)) throw new Error("Invalid video feed.");
    feedCheckedAt = Date.now();
    const encoded = JSON.stringify(data.videos);
    if (encoded === lastFeed) return;
    lastFeed = encoded;
    const videos = sortVideos(data.videos);
    videosById = new Map(videos.map(video => [video.id, video]));
    videoSearchIndex = new Map(videos.map(video => [video.id, videoSearchText(video)]));
    if (!videosLoaded && !linkedVideoId() && !navigator.connection?.saveData) {
      const fetchFirstLinks = () => {
        if (!document.hidden) videos.slice(0, 4).forEach(prefetchVideoLink);
      };
      if (window.requestIdleCallback) window.requestIdleCallback(fetchFirstLinks, { timeout: 1000 });
      else setTimeout(fetchFirstLinks, 500);
    }
    videosLoaded = true;
    renderVideoGrid(grid, videos, "No videos have been added yet.", { showTitle: false });
    applyVideoSearch();
    if (dialog.open) {
      const current = videosById.get(detail?.id);
      if (current) renderDetails(current);
      else dialog.close();
    } else {
      syncVideoFromUrl();
    }
  })().catch(() => {
    if (!videosLoaded) gridMessage(grid, "Couldn’t load videos. Try refreshing the page.");
  }).finally(() => { feedRequest = null; });
  return feedRequest;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - feedCheckedAt > 60000) void loadVideoFeed();
});
void loadVideoFeed();
