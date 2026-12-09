// Shared, bounded parser ported from the RepsCentral Discord converter.
const AGENTS = ("kakobuy.com cnfans.com acbuy.com mulebuy.com hoobuy.com usfans.com cssbuy.com basetao.com superbuy.com sugargoo.com allchinabuy.com kameymall.com eastmallbuy.com loongbuy.com itaobuy.com hipobuy.com hippobuy.com hipobuy.cn cnshopper.com mycnbox.com lovegobuy.com litbuy.com pandabuy.com hagobuy.com ezbuycn.com ponybuy.com hubbuycn.com hubbuy.com joyabuy.com joyagoo.com orientdig.com oopbuy.com blikbuy.com hegobuy.com sifubuy.com wegobuy.com gtbuy.com fishgoo.com lolobuy.com buycn.com zentbuy.com uidbuy.com wheebuy.com bbdbuyeu.com bbdbuy.com fansbuy.com pikobuy.to pikobuy.com rizzitgo.com boonbuy.com").split(" ");
const MARKETS = {"weidian.com":"Weidian","taobao.com":"Taobao","tmall.com":"Tmall","tmall.hk":"Tmall","1688.com":"1688"};
const ZERO={"0":"1688","1":"Taobao","2":"Weidian"};
const NUMERIC=Object.fromEntries(["hoobuy.com","litbuy.com","oopbuy.com","wheebuy.com","zentbuy.com","gtbuy.com"].map(d=>[d,ZERO]));
Object.assign(NUMERIC,{"usfans.com":{"1":"1688","2":"Taobao","3":"Weidian"},"uidbuy.com":{"1":"1688","3":"Weidian"},"ponybuy.com":{"1":"Taobao","2":"1688","3":"Weidian"},"hubbuy.com":{"2":"Weidian"}});
const ALIASES={"weidian":"Weidian","wd":"Weidian","micro":"Weidian","微店":"Weidian","taobao":"Taobao","tb":"Taobao","淘宝":"Taobao","tmall":"Tmall","天猫":"Tmall","1688":"1688","ali1688":"1688","al":"1688","alibaba1688":"1688"};
const SHORT_HOSTS=new Set("m.tb.cn e.tb.cn tb.cn k.youshop10.com youshop10.com qr.1688.com weidian.info pandabuy.page.link pandabuy.allapp.link hoobuy.cc l.acbuy.com link.acbuy.com oopbuy.cc sl.hegobuy.com ihego.vip ikako.vip sl.kakobuy.com blikbuy.seewebs.com click.world.taobao.com itaobuy.allapp.link cssbuy.allapp.link hipobuy.cn litbuy.shop gateway.litbuy.com tinyurl.com bit.ly t.cn".split(" "));
const WRAPPERS=new Set("url productlink producturl itemurl itemlink goodsurl goodslink link targeturl target redirecturl redirect destination dest jumpurl sourceurl originurl originalurl rawurl rawlink shopurl buyurl shareurl searchurl searchlink targetlink deeplink scheme afdp fallbackurl u source keyword q linkurl searchinfo originkeywordurl ru".split(" "));
const PLATFORM_KEYS=new Set("platform shoptype source channel malltype type tp marketplace market site fromsite goodstype producttype platformtype sourceplatform sourcechannel itemtype shopsite".split(" "));
const ID_KEYS=new Set("id itemid goodsid productid offerid numiid keyword itemno goodsno productno spuno sourceid originalid originid".split(" "));
const ROUTE=/(?:product|goods|item|offer|detail|\/buy(?:\/|$)|\/agent\/|\/search(?:\/|$))/i;
const MAX_URL=16000, MAX_DEPTH=8;
const key=s=>s.toLowerCase().replace(/[^a-z0-9]/g,"");
const belongs=(h,d)=>h===d||h.endsWith("."+d);
const base=(h,domains)=>[...domains].sort((a,b)=>b.length-a.length).find(d=>belongs(h,d));
const decode=s=>{try{return decodeURIComponent(s)}catch{return s}};
const clean=s=>s.trim().replace(/&(?:amp|#38|#x26);/gi,"&").replace(/&quot;/gi,'"').replace(/&#(?:39|x27);/gi,"'").replace(/&lt;/gi,"<").replace(/&gt;/gi,">").replace(/^[<>"'\x60]+|[<>"'\x60]+$/g,"").replace(/[.,;!。]+$/g,"");
function decodeURL(s){
 if(typeof s!=="string"||s.length>MAX_URL)return null;
 s=clean(s);
 for(let i=0;i<MAX_DEPTH;i++){
  if(s.startsWith("//"))return "https:"+s;
  if(/^https?:\/\//i.test(s))return s;
  const d=decode(s);if(d===s)break;s=clean(d);
 }
 return /^(?:[\w-]+\.)+(?:com|cn|hk|vip|shop|to|cc)(?:[/?#]|$)/i.test(s)?"https://"+s:null;
}
function split(s){
 if(!s||s.length>MAX_URL||/[\x00-\x1f\x7f]/.test(s))return null;
 const authority=s.match(/^https?:\/\/([^/?#]*)/i)?.[1];
 if(!authority||/[\\%@]/.test(authority))return null;
 try{const u=new URL(s);return /^https?:$/.test(u.protocol)&&!u.username&&!u.password&&(!u.port||u.port==="80"||u.port==="443")&&u.hostname?u:null}catch{return null}
}
function pairs(q){const result=[];for(const [k,v] of new URLSearchParams(q)){if(result.length>=150)return [];if(v)result.push([key(k),v]);}return result}
function parts(u){
 let f=u.hash.slice(1);
 if(!/[?=]/.test(f))for(let i=0;i<3;i++){const d=decode(f);if(d===f)break;f=d;if(/[?=]/.test(f))break;}
 let p=f,q="";const i=f.indexOf("?");if(i>=0){p=f.slice(0,i);q=f.slice(i+1);}else if(f.includes("=")&&!f.startsWith("/")){p="";q=f;}
 return {paths:[decode(u.pathname),decode(p)],groups:[pairs(u.search),pairs(q)]};
}
const platform=s=>Object.hasOwn(ALIASES,decode(s).trim().toLowerCase().replace(/[\s_-]/g,""))?ALIASES[decode(s).trim().toLowerCase().replace(/[\s_-]/g,"")]:null;
const item=s=>{s=String(s).trim();return /^\d{1,30}$/.test(s)&&/[1-9]/.test(s)?s:null};
const ids=(ps,keys)=>new Set(ps.filter(([k,v])=>keys.has(k)&&item(v)).map(([,v])=>item(v)));
const single=s=>s.size===1?[...s][0]:null;
const pack=(id,platform)=>JSON.stringify({id,platform});
const unique=s=>s.size===1?JSON.parse([...s][0]):null;
function innerValues(u,groups){
 const out=[];for(const g of groups)for(const [k,v] of g)if(WRAPPERS.has(k))out.push(v);
 for(const p of [u.pathname,u.hash.slice(1).split("?")[0]]){const m=/https?(?::\/\/|%3a%2f%2f|%253a%252f%252f)/i.exec(p);if(m)out.push(p.slice(m.index));}
 return out;
}
export function parseLocal(value,depth=0,seen=new Set(),budget={left:100}){
 if(--budget.left<0||depth>=MAX_DEPTH)return null;
 const url=decodeURL(value),u=split(url);if(!u||seen.has(url))return null;
 seen=new Set(seen).add(url);
 const host=u.hostname.toLowerCase().replace(/\.$/,""),market=base(host,Object.keys(MARKETS)),agent=base(host,AGENTS);
 const {paths,groups}=parts(u),ps=groups.flat(),results=new Set();
 const add=(id,p)=>{if(id&&p)results.add(pack(id,p));};
 if(market){
  const p=MARKETS[market];
  if(p==="Weidian"&&paths.some(x=>/item|goods|product/i.test(x)))for(const id of ids(ps,new Set(["itemid"])))add(id,p);
  if(p==="Taobao"||p==="Tmall"){
   if(paths.some(x=>/item|detail|awp\/core/i.test(x)))for(const id of ids(ps,new Set(["id","itemid","numiid"])))add(id,p);
   for(const path of paths){const m=path.match(/\/item\/([0-9]+)(?:\.html?)?(?:\/|$)/i);if(m)add(item(m[1]),p);}
  }
  if(p==="1688")for(const path of paths){const m=path.match(/\/offer\/([0-9]+)(?:\.html?)?(?:\/|$)/i);if(m)add(item(m[1]),p);}
  if(results.size)return unique(results);
 }
 for(const inner of innerValues(u,groups)){const r=parseLocal(inner,depth+1,seen,budget);if(r)add(r.id,r.platform);}
 if(results.size)return unique(results);
 if(market||!paths.some(x=>ROUTE.test(x)))return null;
 for(const g of [...groups,ps]){
  const platforms=new Set(g.filter(([k])=>PLATFORM_KEYS.has(k)).map(([,v])=>platform(v)).filter(Boolean)),i=ids(g,ID_KEYS);
  if(platforms.size>1||(platforms.size&&i.size>1))return null;
  add(single(i),single(platforms));
 }
 for(const path of paths){
  const segs=path.split("/").filter(Boolean);
  for(let i=1;i<segs.length;i++){const p=platform(segs[i]);if(!p)continue;if(i+1<segs.length){const m=segs[i+1].match(/^([0-9]+)(?:\.html?)?$/i);if(m)add(item(m[1]),p);}else add(single(ids(ps,ID_KEYS)),p);}
  if(agent&&Object.hasOwn(NUMERIC,agent)){
   const m=path.match(/\/(?:product|products)\/([0-9]+)\/([0-9]+)(?:\.html?)?(?:\/|$)/i);if(m)add(item(m[2]),NUMERIC[agent][m[1]]);
  }
  if(agent==="cssbuy.com"||agent==="fansbuy.com"){const m=path.match(/\/item-(?:(micro|taobao|tmall|1688)-)?([0-9]+)\.html?\/?$/i);if(m)add(item(m[2]),platform(m[1]||"taobao"));}
 }
 return unique(results);
}
export function extractInput(value){
 if(typeof value!=="string"||value.length>MAX_URL)return "";
 let s=value.match(/https?:\/\/[^\s<>\[\]"\x60]+/i)?.[0]||value;
 s=clean(s);while(s.endsWith(")")&&(s.match(/\)/g)||[]).length>(s.match(/\(/g)||[]).length)s=s.slice(0,-1);
 return s;
}
export function buildLinks(result){
 if(!result||!item(result.id))return null;
 const id=result.id,p=result.platform;
 const raw=p==="Weidian"?"https://weidian.com/item.html?itemID="+id:p==="Taobao"?"https://item.taobao.com/item.htm?id="+id:p==="Tmall"?"https://detail.tmall.com/item.htm?id="+id:p==="1688"?"https://detail.1688.com/offer/"+id+".html":null;
 return raw?{id,platform:p,raw,link:"https://www.kakobuy.com/item/details?url="+encodeURIComponent(raw)+"&affcode=dt3b3"}:null;
}
// Network requests are more restrictive than local parsing: explicit public hosts,
// not arbitrary subdomains, credentials, ports or user-supplied future agents.
const NETWORK_HOSTS=new Set([...SHORT_HOSTS,...AGENTS,...Object.keys(MARKETS)]);
for(const d of [...AGENTS,...Object.keys(MARKETS)]){NETWORK_HOSTS.add("www."+d);NETWORK_HOSTS.add("m."+d);}
for(const d of ["item.taobao.com","h5.m.taobao.com","detail.tmall.com","detail.tmall.hk","detail.1688.com"])NETWORK_HOSTS.add(d);
export function networkURL(value){
 const u=split(decodeURL(value));
 if(!u||!NETWORK_HOSTS.has(u.hostname.toLowerCase())||u.port)return null;
 u.protocol="https:";u.hash="";return u.href;
}
export function shortCandidates(value,depth=0,seen=new Set(),budget={left:100}){
 if(--budget.left<0||depth>=MAX_DEPTH)return [];
 const url=decodeURL(value),u=split(url);if(!u||seen.has(url))return [];
 seen=new Set(seen).add(url);
 const host=u.hostname.toLowerCase(),out=[];
 if(SHORT_HOSTS.has(host)||(base(host,AGENTS)&&/\/(?:share|short|redirect|s|link|jump)(?:\/|$)/i.test(u.pathname))){const safe=networkURL(url);if(safe)out.push(safe);}
 for(const inner of innerValues(u,parts(u).groups))out.push(...shortCandidates(inner,depth+1,seen,budget));
 return [...new Set(out)].slice(0,3);
}
