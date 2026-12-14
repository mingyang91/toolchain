import {unambiguous,type Row} from "./wire.js";
export type Span=[number,number];
type Group={key:string;rate:number;offset:number;direction:number;score:number;parts:Span[];last:number};
export type Summary={strong:boolean;missing:boolean;level:"高"|"中"|"低"|"";ms:number;parts:number;frames:number;reason:string;competition:number};
export const blank=():Summary=>({strong:false,missing:false,level:"",ms:0,parts:0,frames:0,reason:"",competition:0});
const span=(p:Span)=>Array.isArray(p)&&p.length===2&&p.every(Number.isSafeInteger)&&p[0]>=0&&p[0]<p[1];
const overlap=([a,b]:Span,[c,d]:Span)=>Math.max(a,c)<Math.min(b,d);
const within=(a:Span,b:Span)=>span(a)&&a[0]>=b[0]&&a[1]<=b[1];
export function union(parts:Span[],next:Span){
 const merged:Span[]=[];
 for(const [a,b] of [...parts,next].sort((a,b)=>a[0]-b[0])){
  const last=merged.at(-1);
  if(last&&a<=last[1])last[1]=Math.max(last[1],b);
  else merged.push([a,b]);
 }
 return merged;
}
export class History{
 summary=blank();
 private times:Span[]=[];
 private groups:Group[]=[];
 private revision="";
 private last=0;
 constructor(public scope:string){}
 disconnected(){this.clearWeak();this.revision="";}
 clearWeak(){
  this.groups=[];this.summary.competition=0;
  this.summary.level=this.summary.strong?"高":"";
 }
 restore(s:Summary,times:Span[]){
  if(!s.strong)return;
  this.summary={...s,competition:0,reason:"",level:"高"};this.times=times;
 }
 saved(){return {summary:{...this.summary,competition:0,reason:""},times:this.times}}
 add(raw:Row,extent:Span,image=false,now=Date.now()){
  const rev=raw.revision;
  if(typeof rev!=="string"||!/^w[0-9a-f]{24}$/.test(rev)||!Array.isArray(raw.hits)||raw.hits.length>10||
     !Array.isArray(raw.signals)||raw.signals.length>12||!Number.isSafeInteger(raw.competition)||raw.competition<raw.signals.length||
     raw.truncated!==(raw.competition>raw.signals.length)||raw.visual_windows?.length!==1)throw Error("protocol");
  if(this.revision&&this.revision!==rev){this.summary=blank();this.times=[];this.clearWeak();}
  if(now-this.last>120000)this.clearWeak();
  this.last=now;this.revision=rev;
  const w=raw.visual_windows[0],s=this.summary;
  if(w.track!==(image?"image":"video")||w.range[0]!==extent[0]||w.range[1]!==extent[1]||
     !Number.isSafeInteger(w.usable)||w.usable<0||w.usable>w.samples||!Array.isArray(w.coverage))throw Error("protocol");
  s.frames=w.usable;s.reason="";
  if(!w.usable||w.status!=="comparable"){s.reason="texture";return}
  if(!image){
    if(!span(extent)||!w.coverage.length||w.coverage.some((p:Span)=>!within(p,extent)))throw Error("protocol");
    const repeated=this.times.some(p=>overlap(p,extent));
    if(this.times.length<128){
      for(const interval of w.coverage){if(this.times.length<128)this.times=union(this.times,interval);}
      s.ms=this.times.reduce((n,[lo,hi])=>n+hi-lo,0);
      if(!repeated)s.parts++;
    }
  }
  const unresolved=raw.hits.some((h:Row)=>h.ambiguous?.some((a:Row)=>a.joint))&&
    raw.hits.every((h:Row)=>!h.accepted||h.segments.every((a:Row)=>a.joint));
  const accepted=raw.status==="matched"&&!unresolved&&raw.hits.find((h:Row)=>h.state==="ready"&&h.accepted===true&&unambiguous(h)&&
    (image?["jpeg","full","partial","screenshot","bytes","contains","contained"].includes(h.relation):
      ["partial","full","contains","contained"].includes(h.relation)&&h.segments.some((a:Row)=>within(a.q,extent)&&span(a.r)&&w.coverage.some((c:Span)=>overlap(c,a.q)))));
  const missing=raw.hits.some((h:Row)=>h.state==="unverified")||raw.signals.some((x:Row)=>x.unverified);
  if(accepted){this.groups=[];s.strong=true;s.level="高";s.missing=false;}
  else if(missing){s.missing=true;s.strong=false;s.reason="unverified";this.clearWeak();return}
  if(!image&&!s.strong&&!s.missing){
    s.competition=raw.competition;
    const used=new Set<string>();
    for(const v of raw.signals){
      if(v.unverified||v.ambiguous||!/^w[0-9a-f]{24}$/.test(v.key)||used.has(v.key)||
        !Number.isInteger(v.direction)||v.direction<0||v.direction>7||!Number.isFinite(v.rate)||v.rate<.75||v.rate>1.33||
        !Number.isSafeInteger(v.offset)||!Number.isSafeInteger(v.support)||v.support<2||!within(v.span,extent))continue;
      used.add(v.key);
      const at=extent[0];
      let g=this.groups.find(g=>g.key===v.key&&g.direction===v.direction&&Math.abs(g.rate-v.rate)<=.025&&
        Math.abs(g.offset-v.offset)<=500&&Math.abs((g.rate-v.rate)*at+g.offset-v.offset)<=500);
      if(!g){
        if(this.groups.length>=64)continue;
        g={key:v.key,direction:v.direction,rate:v.rate,offset:v.offset,parts:[],score:0,last:now};
        this.groups.push(g);
      }
      if(g.parts.length>=24||g.parts.some(p=>overlap(p,extent)))continue;
      g.parts.push(extent);g.last=now;
      const weight=raw.competition===1?1.5:1/Math.min(12,raw.competition);
      g.score=Math.min(8,g.score+Math.min(1.5,weight*Math.min(1,v.support/3)));
    }
    const ranked=this.groups.sort((a,b)=>b.score-a.score);
    const best=ranked[0],margin=best?best.score-(ranked[1]?.score??0):0;
    s.level=!best?"":best.parts.length>=3&&best.score>=4&&margin>=1.5?"高":best.parts.length>=2&&best.score>=2&&margin>=.75?"中":"低";
  }
  if(!accepted)s.reason=!s.strong&&s.level?"weak":raw.status==="no_match"?"miss":"insufficient";
  return accepted||undefined;
 }
}
