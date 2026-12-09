// Read-only public response overlay. Never changes Firestore or R2.
export function convertLegacyAgentUrl(value) {
  if (typeof value !== "string") return value;
  let url;
  try { url = new URL(value.trim()); } catch { return value; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      !(url.hostname === "hipobuy.com" || url.hostname.endsWith(".hipobuy.com"))) return value;
  const match = url.pathname.match(/^\/product\/(weidian|taobao|1688)\/(\d{1,30})\/?$/i);
  if (!match || !/[1-9]/.test(match[2])) return value;
  const platform = match[1].toLowerCase(), id = match[2];
  const original = platform === "weidian" ? "https://weidian.com/item.html?itemID=" + id :
    platform === "taobao" ? "https://item.taobao.com/item.htm?id=" + id :
    "https://detail.1688.com/offer/" + id + ".html";
  return "https://item2.kakobuy.com/item/details?url=" + encodeURIComponent(original) + "&affcode=dt3b3";
}
export function convertPublicProduct(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  let result = item;
  for (const field of ["agentUrl", "agentLink", "productUrl"]) {
    if (!Object.hasOwn(item, field)) continue;
    const next = convertLegacyAgentUrl(item[field]);
    if (next !== item[field]) {
      if (result === item) result = { ...item };
      result[field] = next;
    }
  }
  return result;
}
export function convertPublicVideos(videos) {
  return videos.map(video => video && Array.isArray(video.items) ?
    { ...video, items: video.items.map(convertPublicProduct) } : video);
}
