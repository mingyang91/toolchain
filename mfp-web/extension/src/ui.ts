import type {Row} from "./wire.js";
const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const send=async(type:string,data:Row={})=>await chrome.runtime.sendMessage({type,...data}) as any;
function element(tag:string,text:string,cls=""){
 const n=document.createElement(tag);n.textContent=text;n.className=cls;return n;
}
const reasons:Record<string,string>={
 weak:"下一段有独立动作的画面可提供更多依据。",tainted:"浏览器不允许读取这个跨域画面。请在获授权的原站播放器重试。",
 protected:"受保护内容，已停止读取。",hidden:"请回到前台，让播放器保持可见。",seek:"进度已变化。请等播放稳定后重试。",
 paused:"播放已暂停。请恢复播放，再点重新识别。",too_few:"连续画面不足 3 秒。请保持播放约 6 秒。",no_frames:"没有收到播放帧。请确认画面正在变化。",
 frame_gap:"画面间隔过大。请等播放流畅后重试。",texture:"缺少可比的纹理。请播放有动作的清晰片段。",
 timeout:"本次等待超时。请重新连接后再试。",replaced:"播放器或来源已变化。请在当前视频重试。",
 unsupported:"浏览器不支持逐帧读取。请使用专用 Chrome。",unverified:"本机无法复核登记位置的原件，不能确认归档状态。",
 insufficient:"单段证据不足。请继续播放不同片段。",miss:"这段没有命中。继续播放其他位置可再比对。",
 expired:"预览已失效。请重新识别。",busy:"正在处理另一段，请稍候。",changed:"登记原件发生变化，请重新核验。",
 canceled:"已停止本次取样。",capacity:"画面超过处理上限。请换一段播放。",not_ready:"正在等待可用画面。请等播放稳定再试。"
};
let tab:number|undefined,origin="",pending=0,signature="",turn=0;
const note=(s:string)=>{$("note").textContent=s};
function card(i:Row,n:number,running:boolean){
 const s=i.summary,video=i.media==="video",live=i.pending;
 const title=i.protected?"已跳过受保护内容":s.missing?"库内原件待核实":s.strong?(video?"库里有相同片段":"库里有相符画面"):s.level?"可能是同一视频":
  live?(live==="capture"?"正在取新画面":"正在本机比对"):s.reason==="miss"?(video?"这段没命中":"图片未命中"):s.reason==="insufficient"?"证据不足":s.reason?"这次没查成":video?"等待播放":"等待核对";
 const row=element("article","","card");
 row.append(element("small",n+"　"+(video?"视频":"图片")+" · "+i.dimensions),
  element("h2",title,"summary "+(s.missing?"warn":s.strong?"strong":"")));
 if(video){
  row.append(element("p","已比 "+(s.ms/1000).toFixed(1)+" 秒 · "+s.parts+" 个独立片段"+(s.level&&!s.missing?" · "+(s.strong?"已确认片段":"可能性")+" "+s.level:""),"stats"));
  if(s.level&&!s.strong&&!s.missing)row.append(element("p","仅供参考，不能确认整件相同。"+(s.competition>1?"这段画面在多件内容里出现。":"")));
 }
 if(s.reason&&!live)row.append(element("p",(s.strong&&!s.missing?"本次加查　":"")+(reasons[s.reason]??"这次未能完成核对，请确认授权和连接后重试。")));
 if(i.protected)return row;
 const block=live||pending===i.slot?(live==="query"?"正在本机比对，请稍候":"正在重新取样，等待下一段新画面"):running||pending?"正在处理另一条，请稍候":video&&!i.playing?"请先播放视频，保持前台可见":"";
 const b=document.createElement("button");b.textContent="重新识别";b.disabled=!!block;
 b.onclick=async()=>{
  if(pending)return;
  pending=i.slot;b.disabled=true;b.textContent="正在重新取样…";note(video?"正在重新取样，等待下一段新画面…":"正在重新读取当前图片…");
  try{const ok=await send("retry",{tab,slot:i.slot});note(ok?"已重新取样，请看本次结果。":"操作已停止，请确认连接、授权和当前画面。")}
  catch{note("本机连接中断，请重试。")}
  finally{pending=0;signature="";void refresh();}
 };
 if(block)row.append(element("p",block,"warn"));
 row.append(b);
 if(live){
  const stop=document.createElement("button");stop.textContent="取消";stop.className="secondary";
  stop.onclick=()=>{void send("cancel",{tab,slot:i.slot})};row.append(stop);
 }
 if(i.preview&&!live){
  const show=document.createElement("button");show.className="secondary";show.textContent="核对库内画面";
  show.onclick=async()=>{
   const img=row.querySelector("img");
   if(img){img.remove();show.textContent="核对库内画面";return;}
   show.disabled=true;
   try{
    const v=await send("preview",{tab,slot:i.slot});
    if(!v||v.expires<=Date.now()){note("预览已失效，请重新识别。");return}
    if(!row.isConnected)return;
    const el=document.createElement("img");el.alt="本机已复核画面";el.src="data:image/jpeg;base64,"+v.jpeg;
    row.append(el);show.textContent="收起画面";
    setTimeout(()=>el.remove(),Math.max(0,v.expires-Date.now()));
   }finally{show.disabled=false}
  };row.append(show);
 }
 return row;
}
async function refresh(){
 const seq=++turn;
 const [t]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
 if(seq!==turn)return;
 if(tab!==t?.id){tab=t?.id;signature="";$("list")?.replaceChildren();note("")}
 try{origin=new URL(t?.url??"").origin}catch{origin=""}
 const state=tab!==undefined?await send("panelState",{tab}):null;
 if(seq!==turn)return;
 const up=state?.connected,idle=state?.idle;
 $("host-state").textContent=up?"本机宿主已连接":idle?"本机待机 · 查询时自动连接":"本机连接中断";
 $("host-note").textContent=up||idle?"":state?.missing?"请从专用启动器打开，再检查连接。":"连接中断。已保留核实过的片段结论，点检查连接可重试。";
 $("connect").hidden=!!up;
 if($("permission")){
  const b=$<HTMLButtonElement>("permission");b.hidden=!/^https?:/.test(origin);
  b.textContent=state?.authorized?"撤回本站授权":"授权本站";
  b.onclick=async()=>{
   const start=origin;
   if(state?.authorized)await send("revoke",{origin:start});
   else{
    const u=new URL(start);
    if(!await chrome.permissions.request({origins:[u.protocol+"//"+u.hostname+"/*"]})){note("尚未授权");return}
    if(!await send("grant",{origin:start}))note("授权未完成，请先检查连接。");
   }
   await refresh();
  };
 }
 if(!$("list"))return;
 const now=JSON.stringify([tab,state,pending]);
 if(now===signature)return;
 signature=now;
 const items=state?.items??[];
 $("list").replaceChildren(...items.map((i:Row,n:number)=>card(i,n+1,state.running)));
 $("empty").hidden=!!items.length;
 $("empty").textContent=state?.authorized?"等待可见的播放器或符合设置的图片。":"请从工具栏授权当前站点。";
}
async function preferences(){
 const c=await send("settings");
 const video=$<HTMLInputElement>("video"),images=$<HTMLInputElement>("images"),pixels=$<HTMLSelectElement>("pixels");
 video.checked=c.video;images.checked=c.images;pixels.value=String(c.pixels);pixels.disabled=!images.checked;
 for(const e of [video,images,pixels])e.onchange=async()=>{
  await send("config",{video:video.checked,images:images.checked,pixels:Number(pixels.value)});
  pixels.disabled=!images.checked;note("设置已更新。");
 };
 $("totals").textContent=["a","k"].map(v=>{
  const counts=Object.entries(c.totals).filter(([k])=>k.startsWith(v+"_"));
  return v.toUpperCase()+"　"+(counts.map(([k,n])=>(k.endsWith("_ready")?"连续画面可读":k.slice(2))+" "+n).join(" · ")||"还没有取样");
 }).join("\n");
 $("sites").replaceChildren();
 for(const origin of c.sites){
  const b=document.createElement("button");b.textContent="撤回 "+origin;b.className="secondary";
  b.onclick=async()=>{await send("revoke",{origin});await preferences()};$("sites").append(b);
 }
}
if($("video")){void preferences();$("reload").onclick=()=>void preferences();}
else{
 $("connect").onclick=async()=>{note("正在连接…");note(await send("connect")?"连接成功":"连接失败，请检查专用窗口。");await refresh()};
 if($("open"))$("open").onclick=()=>{if(tab!==undefined)void chrome.sidePanel.open({tabId:tab})};
 $("settings").onclick=()=>void chrome.runtime.openOptionsPage();
 chrome.runtime.onMessage.addListener((m)=>{if((m as Row)?.type==="refresh")void refresh()});
 void refresh();
 chrome.tabs.onActivated.addListener(()=>void refresh());
 chrome.tabs.onUpdated.addListener((id,ch)=>{if(id===tab&&(ch.url||ch.status))void refresh()});
 chrome.permissions.onRemoved.addListener(()=>void refresh());
 chrome.storage.onChanged.addListener((changes,area)=>{if(area==="local"&&changes.config)void refresh()});
}
