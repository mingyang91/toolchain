import {Link,type Row} from "./web-native.js";
import {History,blank,type Summary,type Span} from "./score.js";
import {playbackWindow,type Window} from "./playback.js";

type Settings={sites:string[];video:boolean;images:boolean;pixels:number};
type Item={slot:number;key:string;origin:string;media:"video"|"image";playing:boolean;protected:boolean;time:number;dimensions:string};
type Page={doc:string;origin:string;variant:string;items:Item[];current?:string;last:Map<string,number>;hist:Map<string,History>};
type Job={tab:number;page:Page;item:Item;abort:AbortController;manual:boolean;phase:string};
type Permit={key:string;page:Page;until:number;ticket:string;revision:string;file:string;frame:number};
const pages=new Map<number,Page>(),permits=new Map<number,Permit>();
let job:Job|undefined, cooldown=0, epoch=0;
const safe=(p:Promise<unknown>)=>void p.catch(()=>{});
const settings=async()=>((await chrome.storage.local.get("config")).config??{sites:[],video:true,images:false,pixels:8}) as Settings;
const pattern=(s:string)=>new URL(s).protocol+"//"+new URL(s).hostname+"/*";
const allowed=async(c:Settings,s:string)=>c.sites.includes(s)&&await chrome.permissions.contains({origins:[pattern(s)]});
const site=(s?:string)=>{try{const u=new URL(s!);if(/^https?:$/.test(u.protocol)&&!u.username&&!u.password)return u.origin}catch{}return ""};
const route=(url?:string)=>site(url)!=="https://web.telegram.org"?"web":(/^\/([ak])(?:\/|$)/.exec(new URL(url!).pathname)?.[1]??"");
const msg=(tab:number,page:Page,value:Row)=>chrome.tabs.sendMessage(tab,value,{documentId:page.doc}) as Promise<any>;
const active=async(tab:number)=>(await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0]?.id===tab;
async function current(tab:number,p:Page,foreground=true){
 if(pages.get(tab)!==p||foreground&&!await active(tab))return false;
 const t=await chrome.tabs.get(tab);
 if(t.incognito||t.pendingUrl||site(t.url)!==p.origin||route(t.url)!==p.variant||!await allowed(await settings(),p.origin))return false;
 const [d]=await chrome.scripting.executeScript({target:{tabId:tab,documentIds:[p.doc]},func:()=>true});
 return d?.documentId===p.doc&&pages.get(tab)===p;
}
function clearWeak(p:Page){for(const h of p.hist.values())h.clearWeak()}
function repaint(tab:number,p:Page){
 if(pages.get(tab)!==p)return;
 const items=p.items.filter(i=>i.media==="video"&&!i.protected).map((i,index)=>{
  const s=p.hist.get(i.key)?.summary;
  const label=s?.missing?"原件待核实":s?.strong?"库里有相同片段":s?.level?"可能是同一视频":job?.page===p&&job.item.key===i.key?"正在看画面":s?.reason==="miss"?"这段没命中":s?.reason?"请查看侧栏":"等待播放";
  return {slot:i.slot,number:index+1,label,detail:"点击打开媒体指纹侧栏",tone:s?.strong?"ok":""};
 });
 safe(msg(tab,p,{type:"marks",items}));safe(chrome.runtime.sendMessage({type:"refresh"}));
}
function cancel(){
 const j=job;if(!j)return;
 j.abort.abort();safe(msg(j.tab,j.page,{type:"stopPlayed",slot:j.item.slot}));job=undefined;
}
const link=new Link(()=>{
 permits.clear();
 if(!link.connected)cancel();
 for(const [tab,p] of pages){for(const h of p.hist.values())h.disconnected();repaint(tab,p);}
});
async function connect(manual=false){
 if(link.connected)return true;
 if(!manual&&(link.failed||Date.now()<cooldown))return false;
 try{await link.ready();cooldown=0;return true}catch{cooldown=Date.now()+30000;return false}
}
let serial=Promise.resolve();
function locked<T>(fn:()=>Promise<T>){
 const r=serial.then(fn);serial=r.then(()=>{},()=>{});return r;
}
const savedKey=(tab:number)=>"hit"+tab;
async function remember(tab:number,p:Page,key:string,h:History){
 if(!h.summary.strong||h.summary.missing)return;
 await locked(async()=>{
  if(pages.get(tab)!==p||p.hist.get(key)!==h)return;
  const id=savedKey(tab),old=(await chrome.storage.session.get(id))[id] as Row[]|undefined;
  const list=(old??[]).filter(v=>v.doc===p.doc&&v.until>Date.now()&&v.key!==key).slice(-31);
  list.push({key,doc:p.doc,origin:p.origin,until:Date.now()+300000,...h.saved()});
  await chrome.storage.session.set({[id]:list});
 });
}
function forget(tab:number){
 const p=pages.get(tab);pages.delete(tab);permits.delete(tab);
 if(job?.tab===tab)cancel();
 if(p)safe(msg(tab,p,{type:"reset"}));
 safe(locked(()=>chrome.storage.session.remove(savedKey(tab))));
}
const failures=["paused","hidden","seek","replaced","too_few","not_ready","no_frames","encode","tainted","unsupported","canvas","capacity","frame_gap","protected","media_error","canceled","format","busy","timeout","ready","disconnected"];
async function diagnostic(p:Page,code:string){
 if(!["a","k"].includes(p.variant))return;
 await locked(async()=>{
  if(![...pages.values()].includes(p))return;
  const counts=((await chrome.storage.local.get("totals")).totals??{}) as Record<string,number>;
  const key=p.variant+"_"+(failures.includes(code)?code:"other");
  counts[key]=Math.min(999999,(counts[key]??0)+1);
  await chrome.storage.local.set({totals:counts});
 });
}
function encode(b:Uint8Array){let s="";for(let k=0;k<b.length;k+=16384)s+=String.fromCharCode(...b.subarray(k,k+16384));return btoa(s)}
async function send(w:Window,signal:AbortSignal){
 const id=crypto.randomUUID(),{body,...meta}=w;
 const call=(op:string,data:Row={})=>link.call(op,{...data,job:id},signal);
 try{
  await call("begin",{meter:{bytes:0,requests:0},windows:[{...meta,bytes:body.length,time_base:[1,1000]}]});
  for(let at=0,seq=0;at<body.length;at+=262144)await call("chunk",{window:0,seq:seq++,data:encode(body.subarray(at,at+262144))});
  const r=await link.call("finish",{job:id},signal,58000);
  if(r.received!==body.length||r.meter?.bytes!==0||r.meter.requests!==0)throw Error("protocol");
  return r;
 }catch(e){if(!signal.aborted&&link.connected)safe(link.call("cancel",{job:id}));throw e}
}
function valid(p:Page,i:Item){return p.items.some(t=>t.slot===i.slot&&t.key===i.key&&t.origin===i.origin&&!t.protected)}
async function run(tab:number,p:Page,i:Item,manual=false){
 if(job||i.protected||!valid(p,i)||pages.get(tab)!==p||i.media==="video"&&!i.playing)return false;
 const j:Job=job={tab,page:p,item:i,abort:new AbortController(),manual,phase:"capture"};
 const controller=j.abort,signal=controller.signal;
 const old=p.hist.get(i.key)??new History(i.key);
 p.hist.set(i.key,old);permits.delete(tab);
 p.last.set(i.key,i.time);repaint(tab,p);
 const check=async()=>job===j&&!signal.aborted&&valid(p,i)&&await current(tab,p)&&await allowed(await settings(),i.origin)&&
   await msg(tab,p,{type:"check",slot:i.slot,key:i.key})&&job===j&&!signal.aborted&&valid(p,i);
 const timer=setTimeout(()=>{if(job===j){old.summary.reason="timeout";cancel();repaint(tab,p);}},78000);
 let checking=false;
 const image=i.media==="image";
 try{
  if(!await check()||!await connect(manual)||!await check())return false;
  const data=await msg(tab,p,{type:image?"image":"collectPlayed",slot:i.slot,key:i.key,pixels:(await settings()).pixels});
  if(job!==j||signal.aborted)return false;
  if(!image)safe(diagnostic(p,data?.failure??(data?.frames?"ready":"disconnected")));
  if(!await check())return false;
  if(!data||data.failure){
   old.summary.reason=failures.includes(data?.failure)?data.failure:"unavailable";return true;
  }
  const w:Window=image?{track:"image",valid:[0,0],origin_ms:0,body:Uint8Array.from(atob(data.data),c=>c.charCodeAt(0))}:playbackWindow(data);
  j.phase="query";repaint(tab,p);
  const r=await send(w,signal);
  if(!await check()||!link.connected)return false;
  const range:Span=[w.origin_ms,w.origin_ms+w.valid[1]];
  const hit=old.add(r,range,image);
  if(hit?.ticket&&hit.frames?.length&&hit.frames.length<=3){
   checking=true;
   const ok=await link.call("check",{ticket:hit.ticket,revision:r.revision},signal);
   if(!await check())return false;
   if(ok.valid&&ok.revision===r.revision&&ok.b===hit.b){
    checking=false;permits.set(tab,{page:p,key:i.key,ticket:hit.ticket,revision:r.revision,file:hit.b,frame:0,until:Date.now()+90000});
    setTimeout(()=>{if((permits.get(tab)?.until??Infinity)<=Date.now()){permits.delete(tab);repaint(tab,p)}},90010);
   }else{old.summary.strong=false;old.summary.missing=true;old.summary.reason="unverified"}
  }
  if(old.summary.missing)await locked(()=>chrome.storage.session.remove(savedKey(tab)));
  else await remember(tab,p,i.key,old);
  return true;
 }catch(e){
  if(job===j&&checking&&link.connected){
   old.summary.missing=true;old.summary.strong=false;old.clearWeak();
   await locked(()=>chrome.storage.session.remove(savedKey(tab)));
  }
  if(job===j)old.summary.reason=e instanceof Error&&["timeout","protocol","expired","stale","changed","missing","dataless"].includes(e.message)?e.message:"unavailable";
  return false;
 }finally{
  clearTimeout(timer);
  if(job===j){
   job=undefined;repaint(tab,p);
   // Playback may have entered a new time interval while the previous
   // native query was running. Offer a manual retry before following it.
   if(!manual&&!signal.aborted&&link.connected&&j.phase==="query"){
    setTimeout(()=>{if(pages.get(tab)===p&&!job&&link.connected)safe(checkNext(tab,p));},650);
   }
  }
 }
}
async function checkNext(tab:number,p:Page){
 if(job||link.failed||pages.get(tab)!==p||!await active(tab))return;
 const primary=p.items.find(i=>i.media==="video"&&i.playing&&!i.protected);
 const pick=primary&&p.last.get(primary.key)!==primary.time?primary:p.items.find(i=>i.media==="image"&&!p.last.has(i.key));
 if(pick)await run(tab,p,pick);
}
async function observe(tab:number,doc:string,origin:string,variant:string,raw:Item[],cfg:Settings){
 if(!Array.isArray(raw)||raw.length>20)return false;
 let p=pages.get(tab);
 if(p&&p.doc!==doc){forget(tab);p=undefined;}
 if(!p){p={doc,origin,variant,items:[],hist:new Map(),last:new Map()};pages.set(tab,p)}
 if(p.origin!==origin||p.variant!==variant||!await current(tab,p,false))return false;
 const items:Item[]=[];
 for(const i of raw){
  if(!Number.isSafeInteger(i.slot)||!/^[0-9a-f-]{36}$/.test(i.key)||!Number.isSafeInteger(i.time)||
    !/^\d+ × \d+$/.test(i.dimensions)||i.media!=="video"&&i.media!=="image"||
    (i.media==="image"?!cfg.images:!cfg.video)||site(i.origin)!==i.origin||origin!==i.origin&&(variant!=="web"||!await allowed(cfg,i.origin)))continue;
  items.push(i);
 }
 if(pages.get(tab)!==p)return false;
 p.items=items;
 const primary=items.find(i=>i.media==="video"&&i.playing&&!i.protected);
 const next=primary?.key??items.find(i=>i.media==="video"&&!i.protected)?.key;
 if(p.current!==next){clearWeak(p);permits.delete(tab);p.current=next;}
 if(job?.tab===tab&&(!valid(p,job.item)||job.item.media==="video"&&primary&&primary.key!==job.item.key))cancel();
 for(const [key,h] of p.hist)if(!items.some(i=>i.key===key&&!i.protected)){h.clearWeak();p.hist.delete(key);p.last.delete(key);}
 if(!items.some(i=>i.key===permits.get(tab)?.key&&!i.protected))permits.delete(tab);
 const id=savedKey(tab),saved=(await chrome.storage.session.get(id))[id] as Row[]|undefined;
 if(pages.get(tab)!==p)return false;
 for(const i of items){
  if(i.protected||p.hist.has(i.key))continue;
  const row=saved?.find(v=>v.key===i.key&&v.doc===doc&&v.origin===origin&&v.until>Date.now());
  if(row){const h=new History(i.key);h.restore(row.summary,row.times);p.hist.set(i.key,h);p.last.set(i.key,i.time);}
 }
 repaint(tab,p);
 if(!job&&!link.failed)safe(checkNext(tab,p));
 return true;
}
async function scripts(c:Settings){
 const matches=[...new Set(c.sites.map(pattern))].sort();
 const [installed]=await chrome.scripting.getRegisteredContentScripts({ids:["mfp078"]});
 if(!matches.length){
  if(installed)await chrome.scripting.unregisterContentScripts({ids:["mfp078"]});return;
 }
 if(installed)await chrome.scripting.updateContentScripts([{id:"mfp078",matches}]);
 else await chrome.scripting.registerContentScripts([{id:"mfp078",matches,js:["content.js"],allFrames:false,runAt:"document_start"}]);
}
async function purge(){
 epoch++;cancel();for(const tab of pages.keys())forget(tab);
 link.revoke();permits.clear();
 await locked(async()=>{
  const all=await chrome.storage.session.get(null);
  for(const name of Object.keys(all))if(/^hit\d+$/.test(name))await chrome.storage.session.remove(name);
  await chrome.storage.local.remove("totals");
 });
}
async function permissions(){
 const c=await settings(),sites=[];
 for(const s of c.sites)if(await allowed(c,s))sites.push(s);
 if(sites.length!==c.sites.length){c.sites=sites;await chrome.storage.local.set({config:c});await purge();}
 await scripts(c);
}
async function answer(v:Row,sender:ChromeSender){
 if(!v||sender.id!==chrome.runtime.id)return false;
 const version=epoch,c=await settings();
 const internal=sender.url?.startsWith(chrome.runtime.getURL(""))&&!sender.tab?.incognito;
 if(!internal){
  const tab=sender.tab?.id,doc=sender.documentId,origin=sender.origin,variant=route(sender.url);
  if(tab===undefined||!doc||!origin||sender.frameId!==0||sender.tab?.incognito||!variant||
    site(sender.url)!==origin||site(sender.tab?.url)!==origin||!await allowed(c,origin)||version!==epoch)return false;
  if(v.type==="canObserve")return {video:c.video,images:c.images,pixels:c.pixels};
  if(v.type==="observe")return observe(tab,doc,origin,variant,v.items,c);
  if(v.type==="selectVideo"&&pages.get(tab)?.doc===doc){await chrome.sidePanel.open({tabId:tab});return true}
  return false;
 }
 if(v.type==="connect"){const ok=await connect(true);if(ok)for(const [tab,p] of pages)repaint(tab,p);return ok;}
 if(v.type==="grant"||v.type==="revoke"){
  const origin=site(v.origin);
  if(!origin||origin!==v.origin)return false;
  if(v.type==="grant"){
   if(!await chrome.permissions.contains({origins:[pattern(origin)]})||!await connect(true))return false;
   c.sites=[...new Set([...c.sites,origin])];
  }else c.sites=c.sites.filter(s=>s!==origin);
  await chrome.storage.local.set({config:c});
  if(v.type==="revoke"){
   await purge();
   if(!c.sites.some(s=>pattern(s)===pattern(origin)))await chrome.permissions.remove({origins:[pattern(origin)]}).catch(()=>false);
  }
  await scripts(c);
  if(v.type==="grant"){
   const [t]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
   if(t?.id!==undefined&&!t.incognito&&site(t.url)===origin)await chrome.scripting.executeScript({target:{tabId:t.id},files:["content.js"]});
  }
  return true;
 }
 if(v.type==="config"){
  c.images=v.images===true;c.video=v.video!==false;c.pixels=v.pixels===2?2:8;
  await chrome.storage.local.set({config:c});await purge();
  for(const t of await chrome.tabs.query({}))if(t.id!==undefined&&c.sites.includes(site(t.url)))safe(chrome.tabs.sendMessage(t.id,{type:"rescan"}));
  return true;
 }
 if(v.type==="settings")return {...c,totals:(await chrome.storage.local.get("totals")).totals??{}};
 const tab=Number(v.tab),p=pages.get(tab);
 if(!Number.isSafeInteger(tab)||!await active(tab))return false;
 const t=await chrome.tabs.get(tab),origin=site(t.url),authorized=!!origin&&await allowed(c,origin)&&!!route(t.url);
 if(v.type==="panelState"){
  const status={authorized,connected:link.connected,idle:!link.connected&&!link.failed,missing:link.missingRegistration,items:[] as Row[],running:!!job};
  if(!authorized)return status;
  if(!p){
   if(!t.pendingUrl)safe(chrome.tabs.sendMessage(tab,{type:"rescan"}));
   return status;
  }
  if(!await current(tab,p))return status;
  for(const i of p.items){
   const x=p.hist.get(i.key)?.summary??blank();
   const active=job?.page===p&&job?.item.slot===i.slot;
   const a=permits.get(tab);
   status.items.push({slot:i.slot,media:i.media,dimensions:i.dimensions,playing:i.playing,protected:i.protected,
    pending:active?job?.phase:"",preview:!!(a&&a.page===p&&a.key===i.key&&a.until>Date.now()&&link.connected&&x.strong&&!x.missing),
    summary:x});
  }
  return status;
 }
 if(!authorized||!p||!await current(tab,p))return false;
 const i=p.items.find(i=>i.slot===v.slot);
 if(!i||i.protected||!await allowed(c,i.origin)||version!==epoch)return false;
 if(v.type==="retry")return run(tab,p,i,true);
 if(v.type==="cancel"&&job?.tab===tab&&job?.item.slot===i.slot){const h=p.hist.get(i.key);if(h)h.summary.reason="canceled";cancel();repaint(tab,p);return true}
 if(v.type==="preview"){
  const a=permits.get(tab),h=p.hist.get(i.key);
  const validNow=async()=>!!a&&a===permits.get(tab)&&a.page===p&&a.key===i.key&&h?.summary.strong&&!h.summary.missing&&link.connected&&
    a.until>Date.now()&&valid(p,i)&&await current(tab,p)&&await msg(tab,p,{type:"check",slot:i.slot,key:i.key})&&a===permits.get(tab);
  if(!a||!await validNow())return false;
  const args={ticket:a.ticket,revision:a.revision},ok=await link.call("check",args);
  if(!ok.valid||ok.b!==a.file||ok.revision!==a.revision||!await validNow())return false;
  const photo=await link.call("preview",{...args,side:"b",frame:a.frame});
  if(!await validNow()||typeof photo.jpeg!=="string"||!photo.jpeg.startsWith("/9j/")||photo.jpeg.length>491520)return false;
  return {jpeg:photo.jpeg,expires:a.until};
 }
 return false;
}
chrome.runtime.onMessage.addListener((v,s,reply)=>{
 answer(v as Row,s).then(reply,()=>reply(false));return true;
});
chrome.permissions.onRemoved.addListener(()=>safe(permissions()));
chrome.tabs.onRemoved.addListener(forget);
chrome.tabs.onReplaced.addListener((_,old)=>forget(old));
chrome.tabs.onUpdated.addListener((tab,change)=>{
 if(change.url||change.status==="loading"){forget(tab);if(change.url)safe(chrome.tabs.sendMessage(tab,{type:"rescan"}));}
});
chrome.tabs.onActivated.addListener(({tabId})=>{
 if(job&&job.tab!==tabId)cancel();
 for(const [t,p] of pages)if(t!==tabId){clearWeak(p);permits.delete(t);}
 safe(chrome.tabs.sendMessage(tabId,{type:"rescan"}));
});
safe(permissions());
