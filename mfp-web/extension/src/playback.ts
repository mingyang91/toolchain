export type Window={track:"video"|"image";origin_ms:number;valid:[number,number];body:Uint8Array};
function joinBytes(parts:Uint8Array[]){
 const result=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let offset=0;
 for(const part of parts){result.set(part,offset);offset+=part.length;}
 return result;
}
// Short, silent WebM assembled only from frames that this video has actually
// presented. Keep their media timestamps, even during variable-speed playback.
// Each lossy WebP is an independent VP8 keyframe. No microphone, page or tab capture.
export type Played = {width:number; height:number; frames:{ms:number;data:string}[]};
const bytes=(...values:number[])=>Uint8Array.from(values);
function int(n:number){
  const parts=[n&255];
  while((n=Math.floor(n/256)))parts.unshift(n&255);
  return bytes(...parts);
}
function box(id:number,...parts:Uint8Array[]){
  const n=parts.reduce((a,b)=>a+b.length,0);
  if(n>=0x1fffff)throw Error("oversize");
  return joinBytes([int(id),bytes(0x20|(n>>16),n>>8,n),...parts]);
}
const number=(id:number,n:number)=>box(id,int(n));
const text=(id:number,s:string)=>box(id,new TextEncoder().encode(s));

export function playbackWindow({frames,width,height}:Played):Window{
  if(![width,height].every(n=>Number.isSafeInteger(n)&&n>=2&&n<=512)||
    !Array.isArray(frames)||frames.length<10||frames.length>32)throw Error("frames");
  const at=frames[0].ms;
  let total=0;
  const blocks=frames.map(({ms,data},i)=>{
    if(!Number.isSafeInteger(ms)||ms<0||ms>86400000||ms-at>7200||
       (i&&(ms<=frames[i-1].ms||ms-frames[i-1].ms>650))||
       typeof data!=="string"||data.length>280000||(total+=data.length)>2400000)throw Error("timing");
    const raw=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
    const view=new DataView(raw.buffer);
    if(raw.length<30||view.getUint32(0)!==0x52494646||view.getUint32(8)!==0x57454250||
       view.getUint32(4,true)!==raw.length-8)throw Error("format");
    // Chrome can prepend VP8X and an ICC profile. Preserve only the VP8 image.
    for(let p=12;p+8<=raw.length;){
      const tag=view.getUint32(p);
      const len=view.getUint32(p+4,true);
      const start=p+8;
      if(start+len>raw.length)throw Error("chunk");
      if(tag===0x56503820){
        if(len<10||raw[start]&1||raw[start+3]!==157||raw[start+4]!==1||raw[start+5]!==42||
          (view.getUint16(start+6,true)&16383)!==width||(view.getUint16(start+8,true)&16383)!==height)throw Error("vp8");
        const t=ms-at;
        return box(0xa3,bytes(0x81,t>>8,t,0x80),raw.subarray(start,start+len));
      }
      if(tag!==0x56503858&&tag!==0x49434350)throw Error("unsupported");
      p=start+len+(len%2);
    }
    throw Error("no image");
  });
  const length=frames[frames.length-1].ms-at;
  if(length<3000)throw Error("short");
  const ebml=box(0x1a45dfa3,number(0x4286,1),number(0x42f7,1),number(0x42f2,4),number(0x42f3,8),
    text(0x4282,"webm"),number(0x4287,2),number(0x4285,2));
  const time=new Uint8Array(8);
  new DataView(time.buffer).setFloat64(0,length);
  const info=box(0x1549a966,number(0x2ad7b1,1000000),box(0x4489,time),text(0x4d80,"mfp"),text(0x5741,"mfp"));
  const track=box(0x1654ae6b,box(0xae,number(0xd7,1),number(0x73c5,1),number(0x83,1),text(0x86,"V_VP8"),
    box(0xe0,number(0xb0,width),number(0xba,height))));
  const cluster=box(0x1f43b675,number(0xe7,0),...blocks);
  return {track:"video",origin_ms:at,valid:[0,length],body:joinBytes([ebml,box(0x18538067,info,track,cluster)])};
}
