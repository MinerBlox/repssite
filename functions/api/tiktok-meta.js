import { fetchWithoutRedirect } from "../../lib/edge-fetch.js";
import { officialVideoKey } from "../../lib/tiktok-media.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, "cache-control": status === 200 ? "public, max-age=300" : "no-store" }
  });
}

function decodeHtml(value = "") {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => decodeCodePoint(match, parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (match, number) => decodeCodePoint(match, Number(number)))
    .trim();
}

function decodeCodePoint(original, codePoint) {
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : original;
}

export function validateTikTokUrl(input, base) {
  let parsed;

  try {
    parsed = new URL(String(input || "").trim(), base);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return null;

  const shortHost = ["vm.tiktok.com", "vt.tiktok.com"].includes(parsed.hostname);
  const postHost = ["www.tiktok.com", "m.tiktok.com", "tiktok.com"].includes(parsed.hostname);
  const postPath = /^\/@[^/]+\/(?:video|photo)\/\d+\/?$/i;
  const shortPath = /^\/[a-z\d]+\/?$/i;
  const sharePath = /^\/t\/[a-z\d]+\/?$/i;
  if (!(shortHost && shortPath.test(parsed.pathname)) &&
      !(postHost && (postPath.test(parsed.pathname) || sharePath.test(parsed.pathname)))) return null;

  parsed.hash = "";
  return parsed.href;
}

function readMetaTags(html) {
  const result = new Map();
  for (const [tag] of html.matchAll(/<meta\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    const attrs = new Map(Array.from(tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g),
      ([, name, double, single, raw]) => [name.toLowerCase(), double ?? single ?? raw]));
    const key = attrs.get("property") || attrs.get("name");
    if (key && attrs.get("content") && !result.has(key)) result.set(key, decodeHtml(attrs.get("content")));
  }
  return result;
}

function readPostPayload(html, postId) {
  const sources = [
    ["__UNIVERSAL_DATA_FOR_REHYDRATION__", data => data?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct],
    ["SIGI_STATE", data => data?.ItemModule?.[postId]]
  ];
  for (const [id, pick] of sources) {
    const script = html.match(new RegExp('<script\\b[^>]*\\bid\\s*=\\s*["\\\']' + id + '["\\\'][^>]*>([\\s\\S]*?)<\\/script>', "i"));
    if (!script) continue;
    try {
      const post = pick(JSON.parse(script[1]));
      if (post && String(post.id) === postId) return post;
    } catch {
      // The post may still have usable Open Graph metadata.
    }
  }
  return null;
}

function safeCoverUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function cleanCaption(value) {
  return decodeHtml(value)
    .replace(/^TikTok - Make Your Day\s*/i, "")
    .replace(/^Watch.*?on TikTok\s*/i, "")
    .trim();
}

async function fetchOEmbed(tiktokUrl, signal = AbortSignal.timeout(7000)) {
  const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(tiktokUrl)}`;
  const response = await fetchWithoutRedirect(endpoint, {
    signal,
    headers: {
      "accept": "application/json",
      "user-agent": "Mozilla/5.0 RepsCentralBot/1.0"
    }
  });

  if (!response.ok) throw new Error(`TikTok oEmbed returned ${response.status}`);

  const data = await response.json();

  return {
    source: "oembed",
    postId: /^\d+$/.test(String(data.embed_product_id || "")) ? String(data.embed_product_id) : "",
    caption: typeof data.title === "string" ? data.title.trim() : "",
    title: typeof data.title === "string" ? data.title.trim() : "",
    thumbnailUrl: safeCoverUrl(data.thumbnail_url),
    authorName: data.author_name || "",
    authorUrl: data.author_url || "",
    embedHtml: data.html || ""
  };
}

async function fetchHtmlMeta(tiktokUrl, read = readHtmlMeta, signal = AbortSignal.timeout(7000), request = fetch) {
  const options = {
    redirect: "manual",
    signal,
    headers: {
      "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-GB,en;q=0.9",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
    }
  };

  let url = tiktokUrl;
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    const response = await request(url, options);
    if (response.status >= 300 && response.status < 400) {
      const destination = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      const nextUrl = [301, 302, 303, 307, 308].includes(response.status) &&
        destination && validateTikTokUrl(destination, url);
      if (!nextUrl) throw new Error("TikTok did not redirect to a supported post.");
      url = nextUrl;
      continue;
    }
    if (!response.ok) throw Object.assign(new Error("TikTok page returned " + response.status), {
      status: response.status, retryAfter: response.headers.get("Retry-After")
    });
    return { url, ...read(await response.text(), url) };
  }
  throw new Error("Too many TikTok redirects.");
}

export async function fetchTikTokAvcSources(source, signal, request) {
  const result = await fetchHtmlMeta(source, (html, url) => {
    const id = new URL(url).pathname.match(/\/video\/(\d+)\/?$/)?.[1];
    const video = id ? readPostPayload(html, id)?.video : null;
    const qualities = Array.isArray(video?.bitrateInfo) ? video.bitrateInfo : [];
    const addresses = qualities.flatMap(item =>
      /^(h264|avc1?)$/i.test(item?.CodecType || "") && Array.isArray(item?.PlayAddr?.UrlList)
        ? item.PlayAddr.UrlList : []);
    return { addresses: [...new Set(addresses.filter(address => officialVideoKey(address)))] };
  }, signal, request);
  return result.addresses;
}

export async function fetchTikTokVideoVariants(source, signal, request) {
  const result = await fetchHtmlMeta(source, (html, url) => {
    const id = new URL(url).pathname.match(/\/video\/(\d+)\/?$/)?.[1];
    const video = id ? readPostPayload(html, id)?.video : null;
    if (!video) return { variants: [] };
    const variant = (address, bitrate = 0) => ({
      provider: "TikTok", urls: (Array.isArray(address?.UrlList) ? address.UrlList : [address]).filter(officialVideoKey),
      hintWidth: Number(address?.Width) || 0, hintHeight: Number(address?.Height) || 0,
      hintBitrate: Number(bitrate) || 0, duration: Number(video.duration) || 0
    });
    const encodes = Array.isArray(video.bitrateInfo) ? video.bitrateInfo : [];
    return { variants: [
      ...encodes.map(entry => variant(entry?.PlayAddr, entry?.Bitrate ?? entry?.BitRate)),
      ...["PlayAddrStruct", "DownloadAddrStruct", "playAddrH264", "playAddrBytevc1", "playAddr", "downloadAddr"]
        .map(key => variant(video[key]))
    ].filter(entry => entry.urls.length) };
  }, signal, request);
  return result.variants;
}

export async function fetchTikTokAvcKeys(source) {
  return new Set((await fetchTikTokAvcSources(source)).map(officialVideoKey));
}

function readHtmlMeta(html, pageUrl) {
  const meta = readMetaTags(html);
  const postId = new URL(pageUrl).pathname.match(/\/(?:video|photo)\/(\d+)\/?$/)?.[1];
  const post = postId ? readPostPayload(html, postId) : null;
  const photo = post?.imagePost?.images?.[0];
  const caption = typeof post?.desc === "string" ? post.desc.trim() : cleanCaption(meta.get("og:description") || "");
  const thumbnailUrl = [post?.video?.cover, post?.video?.originCover,
    post?.imagePost?.cover?.imageURL?.urlList?.[0], photo?.imageURL?.urlList?.[0],
    meta.get("og:image"), meta.get("twitter:image")].map(safeCoverUrl).find(Boolean) || "";
  return {
    source: post ? "post-metadata" : "html",
    postId: postId || "",
    videoInfo: post?.video ? {
      width: Number(post.video.width) || 0, height: Number(post.video.height) || 0,
      duration: Number(post.video.duration) || 0
    } : undefined,
    authorAvatar: [post?.author?.avatarLarger, post?.author?.avatarMedium, post?.author?.avatarThumb].map(safeCoverUrl).find(Boolean) || "",
    authorHandle: typeof post?.author?.uniqueId === "string" ? post.author.uniqueId : "",
    caption,
    title: cleanCaption(meta.get("og:title") || ""),
    thumbnailUrl,
    authorName: post?.author?.nickname || meta.get("author") || "",
    authorUrl: "",
    embedHtml: ""
  };
}

async function readUrl(request) {
  if (request.method === "GET") {
    const url = new URL(request.url);
    return url.searchParams.get("url");
  }

  const body = await request.json().catch(() => ({}));
  return body?.url;
}

export async function onRequest(context) {
  const { request } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: JSON_HEADERS });
  }

  if (!["GET", "POST"].includes(request.method)) {
    return json({ ok: false, error: "Method not allowed." }, 405);
  }

  const rawUrl = await readUrl(request);
  const tiktokUrl = validateTikTokUrl(rawUrl);

  if (!tiktokUrl) {
    return json({ ok: false, error: "Paste a valid TikTok URL." }, 400);
  }

  const metadata = await lookupTikTokMetadata(tiktokUrl);
  return metadata ? json(metadata) : json({
    ok: false,
    url: tiktokUrl,
    error: "TikTok didn’t provide metadata. Try a public post link or enter the caption and thumbnail manually."
  }, 502);
}

export async function lookupTikTokMetadata(tiktokUrl, signal) {
  const [oembed, page] = await Promise.all([
    fetchOEmbed(tiktokUrl, signal).catch(() => null),
    fetchHtmlMeta(tiktokUrl, undefined, signal).catch(() => null)
  ]);
  const resolved = page?.url && page.url !== tiktokUrl && !(page.caption && page.thumbnailUrl)
    ? await fetchOEmbed(page.url, signal).catch(() => null) : null;
  const preferred = [resolved, oembed, page].find(meta => meta?.caption || meta?.thumbnailUrl);
  const caption = resolved?.caption || oembed?.caption || page?.caption || "";
  const thumbnailUrl = page?.thumbnailUrl || resolved?.thumbnailUrl || oembed?.thumbnailUrl || "";
  if (caption || thumbnailUrl) {
    return {
      ...preferred, ok: true, url: page?.url || tiktokUrl, caption, thumbnailUrl,
      postId: page?.postId || resolved?.postId || oembed?.postId || "",
      videoInfo: page?.videoInfo,
      authorAvatar: page?.authorAvatar || "",
      authorHandle: page?.authorHandle || "",
      authorName: page?.authorName || preferred?.authorName || ""
    };
  }

  return null;
}
