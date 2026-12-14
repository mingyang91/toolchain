(() => {
  const slot = globalThis as typeof globalThis & {__mfp3aSchedule?: () => void};
  if (slot.__mfp3aSchedule) {
    slot.__mfp3aSchedule();
    return;
  }

  type Item = {slot:number; key:string; media:"image"|"video"; origin:string; playing:boolean; protected:boolean; time:number; dimensions:string};
  const resources=new Map<string,string>();
  const itemKeys=new WeakMap<HTMLElement,string>();
  function keyFor(source:string){
    let key=resources.get(source);
    if(!key){key=crypto.randomUUID();resources.set(source,key);if(resources.size>64)resources.delete(resources.keys().next().value!);}
    return key;
  }
  const telegram=location.origin==="https://web.telegram.org";
  const visible=(el:HTMLElement)=>{
    const r=el.getBoundingClientRect();
    return !document.hidden && r.width>=48 && r.height>=32 && r.bottom>0 && r.top<innerHeight && r.left<innerWidth && r.right>0 &&
      el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  };
  const protectedMedia = new WeakSet<HTMLVideoElement>();
  const identities = new WeakMap<HTMLElement, number>();
  let nextId = 1;
  let previous = "";
  let scheduled = false;
  let dirty = false;
  let current = new Map<number, HTMLVideoElement | HTMLImageElement>();

  function mediaURL(value: string): string | undefined {
    try {
      const url = new URL(value, document.baseURI);
      return value && ["https:", "http:", "blob:"].includes(url.protocol) && url.href.length <= 4096 ? url.href : undefined;
    } catch {
      return;
    }
  }

  // Pixel eligibility must describe the displayed resource. Never fetch a
  // different srcset rendition to discover dimensions.
  function largestImage(image:HTMLImageElement){
    return mediaURL(image.currentSrc);
  }

  function slotOf(element: HTMLElement): number {
    let id = identities.get(element);
    if (id === undefined) {
      id = nextId++;
      identities.set(element, id);
    }
    return id;
  }

  function protection(video: HTMLVideoElement): boolean {
    return protectedMedia.has(video) || Boolean(video.mediaKeys);
  }

  function videoSource(video: HTMLVideoElement) {
    return mediaURL(video.currentSrc || video.src || video.querySelector("source[src]")?.getAttribute("src") || "");
  }

  // Exact component classes only. Web K adds native-emoji to the document,
  // and Web A can put no-avatars on a list containing ordinary videos.
  function decoration(element:HTMLElement) {
    if (element.closest?.(".avatar,.Avatar,.avatar-photo,.avatar-video,.AvatarMedia,.profile-avatar,.avatar-container")) return "avatar";
    if (element.closest?.(".sticker,.Sticker,.StickerView,.AnimatedSticker,.sticker-wrapper,.media-sticker-wrapper,.media-sticker,.video-sticker,.sticker-video,.sticker-item")) return "sticker";
    if (element.closest?.(".emoji,.Emoji,.custom-emoji,.CustomEmoji,.animated-emoji,.emoji-animation,.emoji-image,custom-emoji")) return "emoji";
  }

  // Only the isolated script knows the element-to-slot mapping. Everything rendered
  // here is a short local description. Never expose a source, lookup key or file.
  type Mark = {slot:number; number:number; label:string; detail:string; tone:string};
  type Badge = {part:HTMLElement; button:HTMLButtonElement; note:HTMLElement; source?:string; number:number};
  const badges=new Map<number,Badge>();
  const sources=new WeakMap<HTMLVideoElement,string|undefined>();
  let layer:HTMLElement|undefined, surface:ShadowRoot|undefined;
  let queued=false;

  function removeBadge(id:number){
    badges.get(id)?.part.remove();
    badges.delete(id);
    if(!badges.size && layer){layer.remove();layer=surface=undefined;}
  }
  function erase(){for(const id of badges.keys())removeBadge(id);}
  function place(){
    queued=false;
    for(const [id,badge] of badges){
      const video=current.get(id);
      if(!(video instanceof HTMLVideoElement) || !video.isConnected || videoSource(video)!==badge.source ||
          protection(video) || !chrome.runtime.id){removeBadge(id);continue;}
      const r=video.getBoundingClientRect();
      const x=Math.max(r.left,0),y=Math.max(r.top,0),w=Math.min(r.right,innerWidth)-x,h=Math.min(r.bottom,innerHeight)-y;
      badge.part.hidden=w<146 || h<86 || !visible(video) || !!document.fullscreenElement;
      if(badge.part.hidden)continue;
      // Avoid floating over another viewer when a page covers a background video.
      const top=document.elementFromPoint(x+28,y+22);
      if(top && !layer?.contains(top) && top!==video && !video.parentElement?.contains(top)){
        badge.part.hidden=true;
        continue;
      }
      Object.assign(badge.part.style,{left:x+"px",top:y+"px",width:w+"px",height:h+"px"});
    }
  }
  function relocate(){
    if(!queued && badges.size){queued=true;requestAnimationFrame(place);}
  }
  function buildLayer(){
    const el=document.createElement("div");
    const shadow=el.attachShadow({mode:"closed"});
    const css=new CSSStyleSheet();
    css.replaceSync(`
      :host{all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483646!important;overflow:hidden!important}
      [hidden]{display:none!important}
      section{position:absolute;pointer-events:none;box-sizing:border-box;overflow:hidden;font:13px/1.5 system-ui,sans-serif;direction:ltr;display:block;border-radius:8px}
      section.focus{box-shadow:inset 0 0 0 4px #58f7bf,inset 0 0 0 6px #062a26b3}
      button{display:flex;align-items:center;gap:7px;margin:10px;pointer-events:auto;padding:4px 10px 4px 5px;border:1px solid #ffffff52;border-radius:18px;background:#102a30f2;color:white;font:600 13px/20px system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 6px #0003}
      button:focus-visible{outline:3px solid white;outline-offset:2px}
      button:before{content:attr(data-n);background:#dbe8ee;color:#0a3033;min-width:20px;border-radius:11px;font-weight:750}
      button[data-tone=ok]:before{background:#70e4b4}
      button[data-tone=attention]:before{background:#ffce82}
      button:after{content:"⌄";margin-top:-3px}

      button[aria-expanded=true]:after{content:"⌃";margin-top:3px}
      p{display:block;margin:0 10px;max-width:218px;background:#fffffff7;color:#183d37;padding:9px 12px;border-radius:10px;box-shadow:0 3px 12px #0003;white-space:normal;text-align:left}
    `);
    shadow.adoptedStyleSheets=[css];layer=el;
    document.documentElement.append(el);
    return shadow;
  }
  function marks(rows:Mark[]){
    const ids=new Set(rows.map(m=>m.slot));
    for(const id of badges.keys())if(!ids.has(id))removeBadge(id);
    for(const m of rows){
      const v=current.get(m.slot);
      if(!(v instanceof HTMLVideoElement) || !v.isConnected || protection(v) || sources.get(v)!==videoSource(v))continue;
      let badge=badges.get(m.slot);
      if(!badge){
        const part=document.createElement("section"),button=document.createElement("button"),note=document.createElement("p");
        note.hidden=true;button.type="button";
        button.setAttribute("aria-expanded","false");
        button.addEventListener("click",event=>{
          if(!event.isTrusted || !current.has(m.slot) || videoSource(v)!==sources.get(v) || protection(v))return;
          event.stopPropagation();
          note.hidden=!note.hidden;
          button.setAttribute("aria-expanded",String(!note.hidden));
          for(const [id,b] of badges){
            b.part.classList.toggle("focus",!note.hidden&&id===m.slot);
            if(id!==m.slot){b.note.hidden=true;b.button.setAttribute("aria-expanded","false");}
          }
          if(!note.hidden)void chrome.runtime.sendMessage({type:"selectVideo",slot:m.slot}).catch(()=>erase());
        });
        button.addEventListener("keydown",e=>{
          if(e.key==="Escape"){note.hidden=true;button.setAttribute("aria-expanded","false");e.stopPropagation();}
        });
        part.append(button,note);
        surface??=buildLayer();surface.append(part);
        badge={part,button,note,number:m.number,source:videoSource(v)};badges.set(m.slot,badge);
      }
      if(badge.number!==m.number){badge.part.classList.remove("focus");badge.number=m.number;}
      badge.button.dataset.n=String(m.number);
      badge.button.dataset.tone=m.tone;
      badge.button.title="查看详情";
      badge.button.setAttribute("aria-label","视频 "+m.number+"，"+m.label+"，"+badge.button.title);
      if(badge.button.textContent!==m.label)badge.button.textContent=m.label;
      if(badge.note.textContent!==m.detail)badge.note.textContent=m.detail;
    }
    place();
  }
  window.addEventListener("scroll",relocate,{capture:true,passive:true});
  window.addEventListener("resize",relocate);
  window.addEventListener("pagehide",()=>{erase();endAll();resources.clear();previous="";});
  document.addEventListener("fullscreenchange",relocate);
  document.addEventListener("visibilitychange",relocate);


  // Sample the video surface only in the isolated world. An off-screen or
  // unclean canvas, DRM, a seek, a new source or permission loss stops it.
  const collecting = new Map<number,()=>void>();
  function endAll(){for(const stop of collecting.values())stop();}
  function playedVideo(id:number,reply:(v:unknown)=>void){
    const v=current.get(id);
    const fail=(failure:string)=>reply({failure});
    if(!(v instanceof HTMLVideoElement)){fail("replaced");return;}
    if(collecting.has(id)){fail("busy");return;}
    if(!v.requestVideoFrameCallback){fail("unsupported");return;}
    const url=videoSource(v);
    const ready=()=>v.isConnected && current.get(id)===v && !v.srcObject && !v.seeking && !v.paused &&
      !v.ended && v.readyState>=2 && !protection(v) && videoSource(v)===url && visible(v);
    const unavailable=()=>!v.isConnected||current.get(id)!==v||videoSource(v)!==url?"replaced":
      protection(v)?"protected":!visible(v)?"hidden":v.seeking?"seek":v.paused||v.ended?"paused":"not_ready";
    if(!url||!ready()||!v.videoWidth||!v.videoHeight){fail(unavailable());return;}
    const scale=Math.min(1,512/Math.max(v.videoWidth,v.videoHeight));
    const canvas=document.createElement("canvas");
    const width=canvas.width=Math.max(2,Math.round(v.videoWidth*scale));
    const height=canvas.height=Math.max(2,Math.round(v.videoHeight*scale));
    const g=canvas.getContext("2d",{alpha:false});
    if(!g){fail("canvas");return;}
    const frames:{ms:number;data:string}[]=[];
    let ticket=0,size=0,done=false,start=-1;
    const cancel=(event?:Event)=>finish(false,event?.type==="seeking"?"seek":event?.type==="encrypted"?"protected":
      event?.type==="error"?"media_error":event?.type?"replaced":"canceled");
    const stopEvents=["seeking","emptied","encrypted","abort","error"];
    const finish=(allow:boolean,reason:string)=>{
      if(done)return;
      done=true;
      clearTimeout(timer);v.cancelVideoFrameCallback(ticket);
      for(const e of stopEvents)v.removeEventListener(e,cancel);
      collecting.delete(id);
      canvas.width=0;
      const ok=allow && v.isConnected && !v.srcObject && !protection(v) && !v.seeking && visible(v)
        && current.get(id)===v && videoSource(v)===url && frames.length>=10 && frames.at(-1)!.ms-frames[0].ms>=3000;
      if(ok)reply({width,height,frames});
      else fail(reason);
      frames.length=0;
    };
    const timer=setTimeout(()=>finish(true,frames.length?"too_few":"no_frames"),12500);
    const frame=(_:number,m:VideoFrameCallbackMetadata)=>{
      if(done)return;
      try{
        if(!ready()){finish(v.paused||v.ended,unavailable());return;}
        const ms=Math.round(m.mediaTime*1000);
        const previous=frames.at(-1)?.ms;
        if(previous!==undefined && (ms<previous||ms-previous>650)){finish(true,"frame_gap");return;}
        // Sample on a quarter-second media clock. A fixed 200 ms cadence can
        // leave 600 ms between the decoder's half-second representatives.
        if(start<0)start=ms;
        if(previous===undefined ? ms%500<65||ms-start>=500 : Math.floor((ms-frames[0].ms)/250)>Math.floor((previous-frames[0].ms)/250)){
          g.drawImage(v,0,0,width,height);
          const image=canvas.toDataURL("image/webp",.92);
          if(!image.startsWith("data:image/webp;base64,")||image.length>280000){finish(false,"encode");return;}
          const data=image.slice(image.indexOf(",")+1);
          if((size+=data.length)>2400000){finish(true,"capacity");return;}
          frames.push({ms,data});
          if(ms-frames[0].ms>=6000 || frames.length===32){finish(true,"too_few");return;}
        }
        ticket=v.requestVideoFrameCallback(frame);
      }catch(error){finish(false,error instanceof DOMException&&error.name==="SecurityError"?"tainted":"canvas");}
    };
    collecting.set(id,cancel);
    for(const event of stopEvents)v.addEventListener(event,cancel,{once:true});
    try{ticket=v.requestVideoFrameCallback(frame);}catch{finish(false,"unsupported");}
  }
  window.addEventListener("pagehide",endAll);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)endAll();});

  let scanVersion=0;
  function rescan(){scanVersion++;previous="";schedule();}
  async function scan() {
    const version=scanVersion;
    try {
      const cfg=await chrome.runtime.sendMessage({type:"canObserve"}) as {video:boolean;images:boolean;pixels:number}|false;
      if(!cfg){
        previous = "";
        endAll();erase();current.clear();
        return;
      }
      const videos=cfg.video?[...document.querySelectorAll("video")].filter(v=>v.isConnected&&visible(v)&&!decoration(v)).sort((a,b)=>Number(a.paused)-Number(b.paused)):[];
      const images=cfg.images?[...document.querySelectorAll("img")].slice(0,320):[];
      const found=new Map<number,HTMLVideoElement|HTMLImageElement>(),items:Item[]=[];
      for(const e of [...videos,...images]){
        if(items.length>=20)break;
        const img=e instanceof HTMLImageElement;
        if(!visible(e)||!e.isConnected||decoration(e))continue;
        if(img){
          if(!eligible(e,cfg.pixels))continue;
        }else if(e.srcObject||e.error)continue;
        const src=img?largestImage(e):videoSource(e);
        if(!src)continue;
        const origin=new URL(src).origin;
        if(telegram&&origin!==location.origin)continue;
        const key=keyFor((img?"i":"v")+src);
        if(itemKeys.get(e)!==key){identities.delete(e);itemKeys.set(e,key);}
        if(!img)sources.set(e,src);
        const id=slotOf(e);
        found.set(id,e);
        items.push({slot:id,key,origin,media:img?"image":"video",playing:!img&&!e.paused&&!e.ended&&!e.seeking&&e.readyState>=2,
          protected:!img&&protection(e),time:img?0:Math.floor(e.currentTime/6),dimensions:img?e.naturalWidth+" × "+e.naturalHeight:e.videoWidth+" × "+e.videoHeight});
      }
      if(version!==scanVersion)return;
      for(const [id,stop] of collecting)if(!found.has(id))stop();
      current=found;relocate();
      const signature=JSON.stringify(items);
      if(previous!==signature){
        const accepted=await chrome.runtime.sendMessage({type:"observe",items});
        if(version===scanVersion&&accepted)previous=signature;
        if(!accepted)erase();
      }
    }catch{endAll();erase();}
    finally{scheduled=false;if(dirty)schedule();}
  }
  function eligible(e:HTMLImageElement,pixels:number){
    const r=e.getBoundingClientRect(),w=e.naturalWidth,h=e.naturalHeight;
    return e.complete&&w*h>(pixels===2?2:8)*1e6&&w>=96&&h>=64&&e.width>=48&&e.height>=32&&
      (!telegram||Math.min(r.width,r.height)>=108&&Math.max(r.width,r.height)>=180&&Math.min(w,h)>=120);
  }
  function matches(e:HTMLImageElement|HTMLVideoElement|undefined,key:unknown){
    if(!e?.isConnected||!visible(e)||decoration(e)||itemKeys.get(e)!==key)return false;
    const src=e instanceof HTMLVideoElement?videoSource(e):largestImage(e);
    return !!src&&resources.get((e instanceof HTMLVideoElement?"v":"i")+src)===key&&(!(e instanceof HTMLVideoElement)||!protection(e)&&!e.srcObject);
  }
  // An already rendered IMG only. No network, src assignment, alternate rendition or video fallback.
  function image(e:HTMLImageElement,pixels:number){
    if(!eligible(e,pixels))return {failure:"small"};
    const scale=Math.min(1,2400/Math.max(e.naturalWidth,e.naturalHeight));
    const c=document.createElement("canvas");
    c.width=Math.round(e.naturalWidth*scale);c.height=Math.round(e.naturalHeight*scale);
    try{c.getContext("2d")!.drawImage(e,0,0,c.width,c.height);
      const data=c.toDataURL("image/jpeg",.94).slice(23);
      return data.length<=8000000?{data}:{failure:"capacity"};
    }catch{return {failure:"tainted"};}finally{c.width=0;}
  }
  function schedule() {
    relocate();
    dirty = true;
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      dirty = false;
      void scan();
    });
  }

  slot.__mfp3aSchedule = rescan;
  chrome.runtime.onMessage.addListener((value, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !value || typeof value !== "object") return;
    const message = value as {type?: unknown; slot?: unknown; nonce?:unknown};
    if(message.type==="reset"){
      scanVersion++;previous="";endAll();erase();resources.clear();current.clear();reply(true);return;
    }
    if((message.type==="collectPlayed"||message.type==="check"||message.type==="image")&&typeof message.slot==="number"){
      const el=current.get(message.slot);
      const ok=matches(el,(message as {key:string}).key);
      if(message.type==="check"){reply(ok);return;}
      if(!ok){reply({failure:"replaced"});return;}
      if(message.type==="collectPlayed"&&el instanceof HTMLVideoElement){playedVideo(message.slot,reply);return true;}
      if(message.type==="image"&&el instanceof HTMLImageElement){reply(image(el,(message as {pixels:number}).pixels));return;}
      reply({failure:"type"});return;
    }
    if(message.type==="stopPlayed" && typeof message.slot==="number"){
      collecting.get(message.slot)?.();reply(true);return;
    }
    if(message.type==="marks"){
      const batch=(value as {items:Mark[]}).items;
      if(Array.isArray(batch)){marks(batch);if(!batch.length)endAll();}
      reply(true);return;
    }
    if(message.type==="highlight" && typeof message.slot==="number"){
      const active=(value as {active:boolean}).active===true;
      for(const [id,b] of badges)if(active||id===message.slot)b.part.classList.toggle("focus",active&&id===message.slot);
      reply(true);return;
    }
    if (message.type === "rescan") {
      rescan();
      reply(true);
    }
  });
  new MutationObserver(schedule).observe(document, {
    attributes: true, attributeFilter: ["src", "srcset", "sizes", "media", "type"], childList: true, subtree: true,
  });
  for (const event of ["timeupdate","load", "error", "loadedmetadata", "emptied", "playing", "pause", "ended", "seeking", "seeked", "visibilitychange"]) {
    document.addEventListener(event, schedule, true);
  }
  document.addEventListener("encrypted", event => {
    if (event.isTrusted && event.target instanceof HTMLVideoElement) {
      removeBadge(slotOf(event.target));
      protectedMedia.add(event.target);
      schedule();
    }
  }, true);
  if(telegram){
    for (const e of ["visibilitychange","loadeddata","canplay","play","pause","transitionend","animationend"]) {
      document.addEventListener(e, schedule, true);
    }
    // Some viewers unhide an already loaded video without changing its source.
    new MutationObserver(records => {
      if (records.some(({target}) => target instanceof HTMLVideoElement ||
          (target instanceof Element && target.querySelector("video")))) schedule();
    }).observe(document, {attributes:true, attributeFilter:["class","style","hidden"], subtree:true});
    
    window.addEventListener("hashchange",()=>{erase();endAll();resources.clear();rescan();});
  }
  window.addEventListener("scroll",schedule,{passive:true,capture:true});
  window.addEventListener("pageshow", schedule);
  window.addEventListener("resize", schedule);
  schedule();
})();
