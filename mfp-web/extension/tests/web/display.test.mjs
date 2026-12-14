import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {join} from "node:path";
const out=process.env.MFP_UNPACKED,read=n=>readFileSync(join(out,n),"utf8");
const {History,union}=await import(join(out,"score.js"));
const {Link}=await import(join(out,"web-native.js"));
const {playbackWindow}=await import(join(out,"playback.js"));
const key=n=>"w"+String(n).padStart(24,"0");
function raw(t=0,c=1,signal={},extra={}){
 const range=[t,t+5000];
 return {revision:key(4),visual_windows:[{track:"video",range,status:"comparable",usable:10,samples:11,coverage:[range]}],status:"no_match",hits:[],
 competition:c,truncated:c>12,signals:Array.from({length:Math.min(c,12)},(_,n)=>({key:key(n),support:3,span:[t+100,t+4100],rate:1,offset:1500,direction:0,...signal})),...extra};
}
const add=(h,t,c,s,e)=>h.add(raw(t,c,s,e),[t,t+5000]);
const hit={status:"matched",hits:[{state:"ready",relation:"partial",accepted:true,segments:[{q:[100,4450],r:[2500,6850]}],ticket:"example",frames:[[1000,3400]]}]};
test("packaged surface has no byte reader or webRequest access",()=>{
 const files=readdirSync(out),m=JSON.parse(read("manifest.json"));
 assert.equal(m.version,"0.7.8");assert.equal(m.incognito,"not_allowed");
 assert.deepEqual(m.permissions,["activeTab","nativeMessaging","scripting","sidePanel","storage"]);
 assert(m.content_security_policy.extension_pages.includes("connect-src 'none'"));
 for(const n of files)if(n.endsWith(".js")){
  assert(!/\bfetch\(|XMLHttpRequest|webRequest|VideoDecoder|AudioDecoder|MediaRecorder|\.captureStream\(|getDisplayMedia|\.currentTime\s*=|\.play\(|\.pause\(|\.seek\(|\.createElement\(["']video|lookup|\.requestMediaKeySystemAccess/.test(read(n)),n);
  assert(!/mp4|\.m3u8|mtproto|source_alias|progressive|range_probe/.test(read(n)),n);
 }
 assert(!files.some(n=>/review|stream|decoder|mp4|probe|quality|sample/.test(n)));
});
test("repeated or overlapping material does not inflate likelihood",()=>{
 const h=new History("a");for(let n=0;n<6;n++)add(h,0);
 assert.deepEqual([h.summary.level,h.summary.ms,h.summary.parts],["低",5000,1]);
 add(h,4000);assert.deepEqual([h.summary.level,h.summary.ms,h.summary.parts],["低",9000,1]);
 assert.deepEqual(union([[0,10],[15,35]],[4,16]),[[0,35]]);
});
test("rare segments can accumulate, even high weak evidence has no ticket or acceptance",()=>{
 const h=new History("a");
 for(const [t,l] of [[0,"低"],[7000,"中"],[13000,"高"]]){
  assert(!add(h,t));assert.equal(h.summary.level,l);
  assert(!h.summary.strong);assert(!JSON.stringify(h.saved()).includes(key(0)));
 }
 assert.equal(h.summary.ms,15000);
});
test("common introductions and a full list do not become unique",()=>{
 const h=new History("a");for(let i=0;i<8;i++)add(h,i*6000,55);
 assert.equal(h.summary.level,"低");assert.equal(h.summary.competition,55);assert(!h.summary.strong);
});
test("distinct directions, offsets, rates and competing aliases do not combine",()=>{
 for(const v of [{direction:1},{rate:1.08},{offset:-1800},{key:key(8)}]){
  const h=new History("a");add(h,0);add(h,6000,1,v);assert.equal(h.summary.level,"低");
 }
});
test("unavailable originals, ambiguous and insufficient support cannot create weak acceptance",()=>{
 for(const v of [{ambiguous:true},{support:1},{unverified:true},{rate:2},{span:[0,9000]}]){
  const h=new History("a");assert(!add(h,0,1,v));assert(!h.summary.level&&!h.summary.strong);
  if(v.unverified)assert(h.summary.missing);
 }
});
test("replay preserves only strong labels and time intervals, never an alias or credential",()=>{
 const h=new History("a");assert(add(h,0,1,{},hit).ticket);add(h,6000,0);
 assert(h.summary.strong&&h.summary.reason==="miss");h.disconnected();add(h,12000,0,{},{revision:key(8)});assert(h.summary.strong);
 assert(!/ticket|example|offset|w0{10}/.test(JSON.stringify(h.saved())));
 add(h,18000,0,{},{revision:key(9)});assert(!h.summary.strong);
});
test("library generation or disconnection clears all weak state",()=>{
 const h=new History("a");add(h,0);add(h,6000);assert.equal(h.summary.level,"中");
 h.disconnected();assert(!h.summary.level);add(h,12000);
 add(h,18000,1,{},{revision:key(8)});assert.equal(h.summary.level,"低");
 assert(!new History("other").summary.level);
});
test("unverified recheck removes eligibility even after a positive",()=>{
 const h=new History("a");add(h,0,1,{},hit);add(h,7000,1,{unverified:true});assert(h.summary.missing&&!h.summary.strong);
});
test("inconsistent transport and insufficient playback fail closed",()=>{
 const h=new History("a");
 for(const change of [{truncated:true},{competition:0},{revision:"private"},{visual_windows:[]}]){
  assert.throws(()=>add(h,0,1,{},change));
 }
 assert.throws(()=>playbackWindow({width:320,height:180,frames:[]}));
});
test("isolated image thresholds stay off by default and accept only rendered IMG",()=>{
 const c=read("content.js"),w=read("worker.js");
 assert(/images: false, pixels: 8/.test(w));
 assert(c.includes("pixels === 2 ? 2 : 8")&&c.includes('message.type === "image" && el instanceof HTMLImageElement'));
 assert(!c.includes("postMessage("));assert(!c.includes("source_alias"));
});
test("idle and real loss are distinct and an obsolete port cannot cancel a fresh connection",async()=>{
 const ports=[];
 globalThis.chrome={runtime:{connectNative(){
  const p={onMessage:{addListener(f){p.message=f}},onDisconnect:{addListener(f){p.drop=f}},disconnect(){},
   postMessage(m){queueMicrotask(()=>p.message({v:2,id:m.id,ok:true,result:{protocol:2,max_frame:524288,ready:true}}))}};
  ports.push(p);return p;
 }}};
 const l=new Link(()=>{});await l.ready();l.close("idle");assert(!l.connected&&!l.failed);
 await Promise.all([l.ready(),l.ready()]);assert.equal(ports.length,2);ports[0].drop();assert(l.connected);
 ports[1].drop();assert(!l.connected&&l.failed);l.revoke();delete globalThis.chrome;
});
