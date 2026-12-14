// Synthetic preflight permissions, single-use references and monotone review proofs.
// All copies and state transitions happen inside a new private fixture directory.
import {spawn,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,copyFileSync,readFileSync,renameSync,symlinkSync,linkSync,chmodSync} from 'node:fs';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
const {M,S,AXES,MODEL,EXT}=process.env;
const state=S+'/state',root=S+'/archive',inbox=S+'/inbox',nm=S+'/nm';
for(const d of [state,root,inbox,nm,inbox+'/checked'])mkdirSync(d,{mode:0o700});
const shot=AXES+'/shot0-4.jpg';
for(const f of [root+'/a',root+'/copy',inbox+'/checked/a.jpg',inbox+'/changed',inbox+'/hard',inbox+'/locked'])copyFileSync(shot,f);
copyFileSync(AXES+'/tone.m4a',inbox+'/voice');
linkSync(inbox+'/hard',root+'/other');
symlinkSync(root+'/a',inbox+'/link');symlinkSync(root,inbox+'/escape');
chmodSync(inbox+'/locked',0);
const sha256=createHash('sha256').update(readFileSync(shot)).digest('hex');
const run=(...args)=>execFileSync(M,args,{encoding:'utf8'});
run('init',state,JSON.stringify({archive:root,inbox:{dir:inbox,query_only:true}}),MODEL,EXT,'cpu');
run('register',state,nm);
let server,counter=0,refusals=0;
const clients=[];
async function start(){
 server=spawn(M,['serve',state],{stdio:['ignore','pipe','inherit']});
 assert(JSON.parse((await createInterface({input:server.stdout})[Symbol.asyncIterator]().next()).value).ready)
}
async function stop(){
 for(const client of clients.splice(0))client.stdin.end();
 if(server?.exitCode===null&&server.signalCode===null){const done=once(server,'exit');server.kill();await done}
}
function validate(row,id,error){
 assert.equal(row.id,id);assert.equal(row.ok,!error,JSON.stringify({id,error,actual:row.error}));
 if(error){assert(row.clear&&!row.result);assert([error].flat().includes(row.error),id+' '+row.error);refusals++}
 return row.result
}
function local(op,args={},error){
 const id=String(++counter),input=JSON.stringify({v:2,id,op,...args})+'\n';
 return validate(JSON.parse(execFileSync(M,['call',state],{input})),id,error)
}
async function browser(){
 const proc=spawn(state+'/mfp',['chrome-extension://'+EXT+'/'],{stdio:['pipe','pipe','inherit']});clients.push(proc);
 const it=proc.stdout[Symbol.asyncIterator]();let buf=Buffer.alloc(0);
 async function request(op,args={},error){
  const id=String(++counter),body=Buffer.from(JSON.stringify({v:2,id,op,...args})),prefix=Buffer.alloc(4);
  prefix.writeUInt32LE(body.length);proc.stdin.write(Buffer.concat([prefix,body]));
  while(buf.length<4||buf.length<4+buf.readUInt32LE()){
   const {value}=await it.next();assert(value);buf=Buffer.concat([buf,value])
  }
  const n=buf.readUInt32LE();assert(n<=524284);
  const row=JSON.parse(buf.subarray(4,4+n));buf=buf.subarray(4+n);
  return validate(row,id,error)
 }
 await request('hello');return request
}
const choice={reviewed:true,materialized:true,root:'inbox',rel:'checked/a.jpg'};
const offer=(fields={},error)=>local('offer',{...choice,...fields},error);
const put=(file,rel)=>local('put',{tx:'add'+file,expect:null,file,root:'archive',rel,materialized:true,class:'local',eligible:true});
function only(v,keys){assert.deepEqual(Object.keys(v).sort(),keys.split(' ').sort())}
function clean(r){
 only(r,'library revision identity status hits');
 assert(!JSON.stringify(r).includes(sha256));assert(!JSON.stringify(r).includes('checked'));
 for(const h of r.hits){
  only(h,'b state identity relation accepted eligible score pdq sscd inliers routes segments ambiguous still audio coverage_q coverage_r gaps gaps_r bytes jpeg_reconstruction sampled');
  assert.equal(h.eligible,false)
 }
}
if(process.argv.includes('--idle')){
 try{
  // Launch on demand with no live browser or shell connection during the wait.
  put('A','a');
  assert.equal(local('status').model_loaded,true);
  const item=offer(),start=Date.now();
  const expired=process.argv.includes('--expire');
  await new Promise(resolve=>setTimeout(resolve,expired?item.expires_ms-start+1500:97000));
  const after=local('status');
  assert.equal(after.model_loaded,false);
  const x=await browser();
  const {items,revision}=await x('offers');
  assert.deepEqual(items,expired?[]:[item]);
  const reply=await x('preflight',{ref:item.ref,revision},expired?'expired':undefined);
  if(!expired){clean(reply);assert(reply.hits[0].accepted)}
  assert.equal(local('status').cursor,2);
  console.log(JSON.stringify({idleMs:Date.now()-start,expired,loaded:after.model_loaded,listed:items.length,pass:true}))
 }finally{await stop()}
}else try{
 await start();put('A','a');put('C','copy');
 const x=await browser(),y=await browser();
 const {revision,groups}=await x('groups'),{binding,ticket}=groups[0];
 const base=local('status').cursor;
 assert((await x('check',{revision,binding})).eligible);
 await x('check',{binding},'stale');
 await x('preview',{ticket,side:'a',frame:0},'stale');
 const fresh=await x('offers');only(fresh,'library revision items');assert.deepEqual(fresh.items,[]);
 for(const [o,err] of [
  [{reviewed:false},'denied'],[{reviewed:undefined},'denied'],[{materialized:null},'unmaterialized'],[{materialized:undefined},'unmaterialized'],
  [{root:'archive',rel:'a'},'denied'],[{root:'absent'},'denied'],[{rel:'../archive/a'},'outside'],[{rel:root+'/a'},'outside'],
  [{rel:'missing'},'missing'],[{rel:'link'},'dataless'],[{rel:'escape/a'},'dataless'],[{rel:'locked'},'denied'],[{rel:'hard'},'denied'],
  [{sha256:'0'.repeat(64)},'digest']])offer(o,err);
 await x('offer',choice,'denied');
 await x('offers',{root:'inbox'},'denied');
 const t=offer({sha256});only(t,'ref label size expires_ms');
 assert.equal(t.label,'a.jpg');assert(t.size>0&&t.expires_ms>Date.now()&&t.expires_ms<=Date.now()+900000);
 const a={ref:t.ref,revision};
 await x('preflight',a,'expired');
 const listed=await x('offers');assert.deepEqual(listed.items,[t]);
 await y('preflight',a,'expired');
 for(const extra of [{rel:'checked/a.jpg'},{data:'YWJj'},{url:'https://invalid.invalid'},{port:5000},{path:inbox+'/file'}])
  await x('preflight',{...a,...extra},'denied');
 await y('offers');
 const result=await x('preflight',a);
 clean(result);assert(result.identity==='same'&&result.hits[0].bytes&&result.hits[0].accepted);
 await x('preflight',a,'expired');await y('preflight',a,'expired');
 console.log(JSON.stringify({phase:'public example',items:listed.items.map(i=>({...i,ref:'X'})),preflight:{...result,library:'L',revision:'L-current'}}));
 const voice=offer({rel:'voice'});await x('offers');
 const sound=await x('preflight',{ref:voice.ref,revision});clean(sound);
 assert(sound.status==='no_visual'&&sound.identity==='unknown'&&sound.hits.every(h=>!h.accepted&&h.relation==='unknown'));
 const missing=offer();await x('offers');
 await x('preflight',{ref:missing.ref},'stale');
 const changed=offer({rel:'changed'});await x('offers');
 renameSync(inbox+'/changed',inbox+'/moved');copyFileSync(shot,inbox+'/changed');
 await x('preflight',{revision,ref:changed.ref},'changed');
 const stale=offer();await x('offers');
 assert.equal(local('status').cursor,base);
 const alias=put('B','a');
 await x('preflight',{revision,ref:stale.ref},'stale');
 local('withdraw',{tx:'remove',file:'B',expect:alias.token});
 const newPage=await x('groups'),current=newPage.groups[0];
 assert.notEqual(binding.proof,current.binding.proof);
 for(const rev of [undefined,revision,newPage.revision]){
  await x('check',{revision:rev,binding},'stale');await x('check',{revision:rev,ticket},'stale');
  await x('preview',{revision:rev,ticket,side:'a',frame:0},'stale')
 }
 assert((await x('preview',{revision:newPage.revision,ticket:current.ticket,side:'a',frame:0})).jpeg);
 const pending=offer();await x('offers');
 await stop();await start();
 const z=await browser();
 assert.equal((await z('offers')).items.length,0);
 await z('preflight',{ref:pending.ref,revision:newPage.revision},'expired');
 await z('check',{binding,revision:newPage.revision},'stale');
 assert((await z('check',{binding:current.binding,revision:newPage.revision})).valid);
 for(let i=0;i<32;i++)offer();
 offer({},'busy');assert.equal((await z('offers')).items.length,32);
 renameSync(inbox,inbox+'-old');mkdirSync(inbox,{mode:0o700});
 assert.equal((await z('offers')).items.length,0);offer({},'changed');
 assert.equal(local('events').events.length,7);
 console.log(JSON.stringify({requests:counter,refusals,events:7,pass:true}))
}finally{await stop()}
