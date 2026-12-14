import {spawn,execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const {S,EXT}=process.env;
const child=spawn(S+'/mfp',['chrome-extension://'+EXT+'/'],{stdio:['pipe','pipe','inherit']});
const pending=new Map();
let buffer=Buffer.alloc(0);
child.stdout.on('data',b=>{
 buffer=Buffer.concat([buffer,b]);
 while(buffer.length>=4){
 const n=buffer.readUInt32LE();
 assert(n<=524284);
 if(buffer.length<4+n)return;
 const row=JSON.parse(buffer.subarray(4,4+n));
 buffer=buffer.subarray(4+n);
 pending.get(row.id)(row);pending.delete(row.id)
 }
});
let id=0;
async function send(op,args={},error=null){
 const req={v:2,op,id:String(++id),...args};
 const b=Buffer.from(JSON.stringify(req)),h=Buffer.alloc(4);h.writeUInt32LE(b.length);
 const reply=new Promise(resolve=>pending.set(req.id,resolve));
 child.stdin.write(Buffer.concat([h,b]));
 const r=await reply;
 assert.equal(r.id,req.id);assert.equal(r.ok,error===null,op);
 if(error!==null){
   assert(r.clear&&!r.result);if(error)assert.equal(r.error,error,op)
 }
 assert(!/"(files|source|sources|sha256|root|rel|path|content|stamp|digest)":/.test(JSON.stringify(r.result)||''));
 console.log(JSON.stringify({op,ok:r.ok,error:r.error,clear:r.clear,ms:r.result?.ms,jpegBytes:r.result?.jpeg&&Buffer.from(r.result.jpeg,'base64').length}));
 return r.result
}
try{
 await send('groups',{},'hello');
 assert((await send('hello')).ready);
 const group=await send('groups',{after:0});
 const {binding,ticket}=group.groups.find(g=>g.eligible);
 const {revision}=group;
 assert((await send('members',{after:0,revision})).members.length>=2);
 const proof=await send('check',{binding,revision});
 assert(proof.valid&&proof.manual.a.allowed&&!proof.files);
 assert((await send('check',{ticket,revision})).valid);
 await send('check',{ticket},'stale');
 await send('check',{binding},'stale');
 await send('preview',{ticket,side:'b',frame:0},'stale');
 for(const side of ['a','b']){
   const p=await send('preview',{ticket:proof.ticket,side,frame:0,revision});
   assert.equal(p.ms,proof.frames[0][Number(side==='b')]);assert(p.jpeg)
 }
 await send('preview',{ticket,side:'b',frame:99,revision},'frame');
 const job='J';
 const forbidden=[
 ['begin',{job,windows:[{track:'video',origin_ms:0,valid:[0,5000],time_base:[1,1000],bytes:3}],meter:{requests:1,bytes:3}}],
 ['begin',{job,range_size:3,meter:{requests:2,bytes:6}}],
 ['chunk',{job,window:0,seq:0,data:'YWJj'}],['finish',{job}],['cancel',{job}],
 ['lookup',{source:{provider:'x',kind:'video',scope:'a',key:'x'}}],
 ['lookup',{digest:{alg:'sha256',whole:true,hex:'0'.repeat(64)}}],
 ['query',{rel:'clip.mp4',materialized:true}],['put',{}],['batch',{}],['resume',{}],['inspect',{}],['events',{}],['withdraw',{}],['status',{}],
 ['groups',{rel:'a.mp4'}],['members',{root:'default'}],['groups',{path:S+'/file'}],
 ['preview',{ticket,side:'a',frame:0,url:'https://invalid.invalid/'}],
 ['check',{binding:{...binding,rel:'a.mp4'}}],['check',{ticket,source:{key:'x'}}],
 ['hello',{windows:[]}],['check',{ticket,path_name:'a.mp4'}]
 ];
 for(const [op,args] of forbidden)await send(op,args,'denied');
 assert.equal((await send('groups')).revision,revision);
 await send('revoke');await send('check',{ticket,revision},'protocol');
 // A stable binding from the browser can be verified locally for export.
 const local=JSON.parse(execFileSync(S+'/mfp',['call',S],{input:JSON.stringify({v:2,op:'check',id:'export',revision,binding})+'\n'}));
 assert(local.ok&&local.result.valid&&local.result.files.length===2&&local.result.files.every(f=>f.rel));
 assert.deepEqual(local.result.segments,proof.segments);
 console.log(JSON.stringify({localExport:true,denied:forbidden.length}));
}finally{child.stdin.end()}
