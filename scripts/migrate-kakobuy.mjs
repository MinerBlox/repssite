import { cert, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp, FieldValue } from "firebase-admin/firestore";
import { readFile, writeFile } from "node:fs/promises";
const project="reps-central", affiliate="dt3b3", file="migration-plan.json";
const sources=["liveproducts","videoproducts","videos","videoDrafts"];
const fields=["agentUrl","agentLink","productUrl"];
const isVideo=s=>s==="videos"||s==="videoDrafts";
function convert(value){
 if(typeof value!=="string")return null;
 let u;try{u=new URL(value.trim());}catch{return null;}
 if(!["http:","https:"].includes(u.protocol)||u.username||u.password||u.port||!(u.hostname==="hipobuy.com"||u.hostname.endsWith(".hipobuy.com")))return null;
 const m=u.pathname.match(/^\/product\/(weidian|taobao|1688)\/(\d{1,30})\/?$/i);
 if(!m||!/[1-9]/.test(m[2]))return null;
 const p=m[1].toLowerCase(),id=m[2],raw=p==="weidian"?"https://weidian.com/item.html?itemID="+id:p==="taobao"?"https://item.taobao.com/item.htm?id="+id:"https://detail.1688.com/offer/"+id+".html";
 return "https://item2.kakobuy.com/item/details?url="+encodeURIComponent(raw)+"&affcode="+affiliate;
}
function old(value){try{const h=new URL(value).hostname;return h==="hipobuy.com"||h.endsWith(".hipobuy.com");}catch{return false;}}
function inspect(source,data){
 const changes=[],unknown=[];
 const scan=(obj,index)=>{for(const field of fields){const before=obj?.[field];if(!old(before))continue;const after=convert(before),entry={field,before,...(index===undefined?{}:{index,itemId:obj.id??null})};if(after)changes.push({...entry,after});else unknown.push(entry);}};
 if(isVideo(source)){if(Array.isArray(data.items))data.items.forEach(scan);}else scan(data);
 return {changes,unknown};
}
function patchFor(source,data,changes){
 const patch={};
 const items=isVideo(source)&&Array.isArray(data.items)?data.items.map(x=>x&&typeof x==="object"?{...x}:x):null;
 for(const c of changes){
  if(convert(c.before)!==c.after||!fields.includes(c.field))throw Error("Invalid conversion in plan");
  if(isVideo(source)){const x=items?.[c.index];if(!x||(x.id??null)!==c.itemId||x[c.field]!==c.before)throw Error("Original video item differs");x[c.field]=c.after;}
  else{if(data[c.field]!==c.before)throw Error("Original field differs");patch[c.field]=c.after;}
 }
 if(isVideo(source))patch.items=items;
 return patch;
}
if(process.argv[2]==="test"){
 const cases=[["weidian","123","https://weidian.com/item.html?itemID=123"],["taobao","456","https://item.taobao.com/item.htm?id=456"],["1688","789","https://detail.1688.com/offer/789.html"]];
 for(const [p,id,raw] of cases){const input="https://hipobuy.com/product/"+p+"/"+id+"?inviteCode=old",output=convert(input),u=new URL(output);if(u.hostname!=="item2.kakobuy.com"||u.searchParams.get("url")!==raw||u.searchParams.get("affcode")!==affiliate)throw Error("Conversion failed");}
 if(convert("https://hipobuy.com/product/1/123")||convert("https://evilhipobuy.com/product/weidian/123"))throw Error("Unsafe conversion");
 console.log("Self-test passed");process.exit(0);
}
const service=JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT||"{}");
if(service.project_id!==project)throw Error("Unexpected Firebase project");
initializeApp({credential:cert(service),projectId:project});const db=getFirestore();
const mode=process.argv[2];
if(mode==="scan"){
 const plan=[],unrecognized=[],counts={};
 for(const source of sources){
  const snap=await db.collection(source).get();counts[source]=0;
  for(const row of snap.docs){
   const {changes,unknown}=inspect(source,row.data());
   if(changes.length){plan.push({source,id:row.id,updateTime:{seconds:row.updateTime.seconds,nanoseconds:row.updateTime.nanoseconds},changes});counts[source]+=changes.length;}
   for(const x of unknown)unrecognized.push({source,id:row.id,...x});
  }
  console.log(source+": "+counts[source]+" links, scanned "+snap.size+" docs");
 }
 const links=Object.values(counts).reduce((a,b)=>a+b,0);
 await writeFile(file,JSON.stringify({project,createdAt:new Date().toISOString(),plan,unrecognized},null,2));
 console.log(JSON.stringify({documents:plan.length,links,counts,unrecognized},null,2));
}else if(mode==="apply"){
 const backup=JSON.parse(await readFile(file,"utf8"));
 if(backup.project!==project||!Array.isArray(backup.plan)||!backup.createdAt||Date.now()-Date.parse(backup.createdAt)>3600000)throw Error("Invalid or stale plan");
 const unique=new Set();for(const e of backup.plan){const k=e.source+"/"+e.id;if(!sources.includes(e.source)||typeof e.id!=="string"||!e.id||e.id.includes("/")||unique.has(k)||!e.changes?.length||e.changes.some(c=>!fields.includes(c.field)||convert(c.before)!==c.after))throw Error("Invalid plan entry");unique.add(k);}
 // Product patches need no second read: snapshot version is the write precondition.
 // Video array patches require current data; compare its version before writing.
 const writer=db.bulkWriter({throttling:{initialOpsPerSecond:200,maxOpsPerSecond:500}});
 let updated=0,skipped=0,failed=0,attempted=0;const errors=[];
 writer.onWriteError(err=>[10,14].includes(err.code)&&err.failedAttempts<3);
 for(let start=0;start<backup.plan.length;start+=500){
  const chunk=backup.plan.slice(start,start+500),pending=[];
  for(const e of chunk){
   const ref=db.collection(e.source).doc(e.id),lastUpdateTime=new Timestamp(e.updateTime.seconds,e.updateTime.nanoseconds);
   try{
    let patch;
    if(isVideo(e.source)){const snap=await ref.get();if(!snap.exists||!snap.updateTime.isEqual(lastUpdateTime)){skipped++;errors.push({source:e.source,id:e.id,reason:"Version changed"});continue;}patch=patchFor(e.source,snap.data(),e.changes);}
    else{const original=Object.fromEntries(e.changes.map(c=>[c.field,c.before]));patch=patchFor(e.source,original,e.changes);}
    attempted++;
    pending.push(writer.update(ref,{...patch,updatedAt:FieldValue.serverTimestamp()},{lastUpdateTime}).then(()=>{updated++;},err=>{if([5,9].includes(err.code)){skipped++;}else failed++;errors.push({source:e.source,id:e.id,code:err.code,error:err.message});}));
   }catch(err){failed++;errors.push({source:e.source,id:e.id,error:err.message});}
  }
  await Promise.all(pending);
  console.log("Processed "+(updated+skipped+failed)+"/"+backup.plan.length+" · updated "+updated+" · skipped "+skipped+" · failed "+failed);
  if(failed>0)break;
 }
 await writer.close();
 const summary={planned:backup.plan.length,attempted,updated,skipped,failed,notProcessed:backup.plan.length-updated-skipped-failed,errors};
 await writeFile("migration-results.json",JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
 if(skipped||failed||summary.notProcessed)process.exitCode=1;
}else throw Error("Use scan or apply");
