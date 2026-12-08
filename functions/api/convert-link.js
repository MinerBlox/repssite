import { parseLocal, buildLinks, extractInput, networkURL, shortCandidates } from "../../lib/agent-link-converter.mjs";
const reply=(body,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
async function prefix(response){
 const reader=response.body?.getReader();if(!reader)return "";
 const decoder=new TextDecoder();let text="",left=65536;
 try{while(left>0){const {done,value}=await reader.read();if(done)break;const chunk=value.subarray(0,left);text+=decoder.decode(chunk,{stream:true});left-=chunk.length;}return text+decoder.decode();}
 finally{void reader.cancel().catch(()=>{});}
}
function refreshTarget(html){
 for(const match of html.matchAll(/<meta\b[^>]*>/gi)){
  const attrs={};for(const a of match[0].matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))attrs[a[1].toLowerCase()]=a[2]??a[3]??a[4];
  if(attrs["http-equiv"]?.toLowerCase()!=="refresh")continue;
  const target=attrs.content?.match(/\burl\s*=\s*(.+)/i)?.[1];
  if(target)return target.trim().replace(/^["']|["']$/g,"").replace(/&amp;/gi,"&");
 }
 return null;
}
export async function resolveShort(input,signal,request=fetch){
 let current=input;const seen=new Set();
 for(let i=0;i<6;i++){
  const parsed=parseLocal(current);if(parsed)return parsed;
  const url=networkURL(current);if(!url||seen.has(url)||signal.aborted)return null;
  seen.add(url);
  try{
   const response=await request(url,{redirect:"manual",signal,headers:{"User-Agent":"Mozilla/5.0","Accept":"text/html,*/*"}});
   let target=null;
   if([301,302,303,307,308].includes(response.status)){target=response.headers.get("Location");void response.body?.cancel().catch(()=>{});}
   else if(response.status===200&&/html/i.test(response.headers.get("Content-Type")||""))target=refreshTarget(await prefix(response));
   else void response.body?.cancel().catch(()=>{});
   if(!target)return null;current=new URL(target,url).href;
  }catch{return null}
 }
 return parseLocal(current);
}
export async function onRequestPost({request}){
 if(Number(request.headers.get("Content-Length")||0)>17000)return reply({error:"Link too long."},413);
 let body;try{body=await request.text();if(body.length>17000)return reply({error:"Link too long."},413);body=JSON.parse(body);}catch{return reply({error:"Invalid request."},400);}
 const input=extractInput(body?.url),direct=buildLinks(parseLocal(input));if(direct)return reply(direct);
 const candidates=shortCandidates(input);if(!candidates.length)return reply({error:"Could not identify a marketplace product. Paste the full product URL."},422);
 const signal=AbortSignal.timeout(12000),results=new Map();
 for(const candidate of candidates){if(signal.aborted)break;const result=await resolveShort(candidate,signal);if(result)results.set(result.platform+":"+result.id,result);}
 if(results.size!==1||signal.aborted)return reply({error:"Could not resolve this short link. Open it and paste the full product URL."},422);
 return reply(buildLinks([...results.values()][0]));
}
