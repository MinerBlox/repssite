// Search only metadata already present in the public video feed.
export function normalizeVideoSearch(value) {
  return String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
const dateFormat = new Intl.DateTimeFormat("en-GB", {timeZone:"Europe/London", day:"numeric", month:"long", year:"numeric", weekday:"long"});
function dateAliases(value) {
  const raw = value && typeof value === "object" ? Number(value.seconds ?? value._seconds) * 1000 :
    typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  if (!Number.isFinite(raw) || raw <= 0) return [];
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return [];
  const parts = Object.fromEntries(dateFormat.formatToParts(date).map(p=>[p.type,p.value]));
  const month = new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/London",month:"2-digit"}).format(date);
  const day = parts.day.padStart(2,"0");
  return [parts.weekday,parts.month,parts.month.slice(0,3),parts.year,
    parts.day+" "+parts.month+" "+parts.year,parts.day+" "+parts.month.slice(0,3)+" "+parts.year,
    day+"/"+month+"/"+parts.year,Number(day)+"/"+Number(month)+"/"+parts.year,
    day+"/"+month+"/"+parts.year.slice(-2),parts.year+"-"+month+"-"+day];
}
function tiktokDate(value) {
  const id = typeof value === "string" && value.match(/\/(?:video|photo)\/(\d{18,20})(?:[/?#]|$)/)?.[1];
  if (!id) return null;
  try {
    const ms = Number(BigInt(id) >> 32n) * 1000;
    return ms >= Date.UTC(2016,0,1) && ms <= Date.now()+86400000 ? ms : null;
  } catch { return null; }
}
export function videoSearchText(video) {
  const fields = [video.title,video.caption,video.description,video.authorName,video.authorHandle,video.id,
    ...dateAliases(video.createdAt),...dateAliases(tiktokDate(video.tiktokUrl))];
  for (const item of Array.isArray(video.items) ? video.items : []) {
    if (item && typeof item === "object") fields.push(item.name,item.title,item.category,item.brand,item.id);
  }
  for (const id of Array.isArray(video.itemIds) ? video.itemIds : []) fields.push(id);
  return normalizeVideoSearch(fields.filter(v=>typeof v==="string"||typeof v==="number").join(" "));
}
export function matchesVideoSearch(text, query) {
  const terms = normalizeVideoSearch(query).split(/\s+/).filter(Boolean);
  return terms.every(term=>text.includes(term));
}
