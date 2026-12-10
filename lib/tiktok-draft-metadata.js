import { lookupTikTokMetadata } from "../functions/api/tiktok-meta.js";
import { fetchTikWMData } from "./tiktok-media.js";

// Read the same environment's publishing ledger without changing its state.
export function publishingLedgerKey(stateKey) {
  if (!/^private\/tiktok-detection\/(?:production|preview)\.json$/.test(stateKey)) throw new Error("Invalid detection state key.");
  return stateKey.replace("/tiktok-detection/", "/tiktok-publishing/").replace(/\.json$/, "/jobs.json");
}
const text = value => typeof value === "string" ? value.trim() : "";
function coverUrl(value, provider) {
  if (!text(value)) return "";
  try {
    const url = provider === "TikWM" ? new URL(value, "https://www.tikwm.com") : new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
    if (provider === "publishing ledger" && url.hostname !== "media.zernio.com") return "";
    if (provider === "TikWM" && !/(?:^|\.)(?:tikwm\.com|tiktokcdn(?:-[a-z]+)?\.com|tiktokv\.com|muscdn\.com|byteoversea\.com)$/i.test(url.hostname)) return "";
    for (const name of ["x-expires","Expires","expires","expire"]) {
      const seconds = url.searchParams.get(name);
      if (/^\d{10}$/.test(seconds || "") && Number(seconds)*1000 <= Date.now()+60000) return "";
    }
    return url.href;
  } catch { return ""; }
}
export async function readPublishingMetadata(bucket, stateKey, trace) {
  try {
    const object = await bucket.get(publishingLedgerKey(stateKey));
    const jobs = object ? await object.json() : {};
    return jobs && typeof jobs === "object" && !Array.isArray(jobs) ? jobs : {};
  } catch (error) {
    trace?.failure("repscentral.draft.publishing_cache",error);
    return {};
  }
}
export async function resolveDraftMetadata(post,jobs,deadline,trace,{
  official=lookupTikTokMetadata,tikwm=fetchTikWMData,
  timeout=ms=>AbortSignal.any([deadline,AbortSignal.timeout(ms)])
}={}) {
  const {id,url}=post;
  const job=Object.hasOwn(jobs,id)?jobs[id]:null;
  let caption="",thumbnailUrl="",title="";
  const sources=[];
  function merge(provider,data) {
    if(!data)return;
    const nextCaption=text(data.caption),nextCover=coverUrl(data.thumbnailUrl,provider);
    if((!caption&&nextCaption)||(!thumbnailUrl&&nextCover))sources.push(provider);
    caption ||= nextCaption;
    thumbnailUrl ||= nextCover;
    title ||= text(data.title);
    trace?.event("repscentral.draft.metadata_provider",{postId:id,provider,caption:Boolean(nextCaption),cover:Boolean(nextCover)});
  }
  if(job?.id===id&&job.url===url)merge("publishing ledger",{caption:job.caption,thumbnailUrl:job.media?.thumbnail});
  if(!caption||!thumbnailUrl){
    try {
      const result=await official(url,timeout(4500));
      if(result&&(!result.postId||String(result.postId)===id))merge("TikTok",result);
      else trace?.event("repscentral.draft.metadata_unavailable",{postId:id,provider:"TikTok"});
    }catch(error){trace?.failure("repscentral.draft.metadata.tiktok",error);}
  }
  if((!caption||!thumbnailUrl)&&!deadline?.aborted){
    try{
      const result=await tikwm(url,timeout(4500),trace,{hd:false});
      if(result&&String(result.id||"")===id)merge("TikWM",{caption:result.title,thumbnailUrl:result.cover||result.origin_cover});
      else trace?.event("repscentral.draft.metadata_unavailable",{postId:id,provider:"TikWM"});
    }catch(error){trace?.failure("repscentral.draft.metadata.tikwm",error);}
  }
  if(!caption||!thumbnailUrl){
    trace?.event("repscentral.draft.metadata_missing",{postId:id,caption:Boolean(caption),cover:Boolean(thumbnailUrl)});
    return null;
  }
  trace?.event("repscentral.draft.metadata_ready",{postId:id,sources});
  return {id,tiktokUrl:url,caption,thumbnailUrl,suggestedTitle:title,postedAt:0};
}
