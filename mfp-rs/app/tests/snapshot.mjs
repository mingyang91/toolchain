// Only new synthetic copies in a private STATE. Check each response against
// its own revision, including pending, protected aliases and withdrawals.
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdirSync,copyFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const {M,S,ROOT,MODEL,EXT}=process.env;
const db=S+'/db',media=S+'/media';
for(const d of [db,media])mkdirSync(d,{mode:0o700});
for(const f of ['a','c'])copyFileSync(ROOT+'/shot0-4.jpg',media+'/'+f);
execFileSync(M,['init',db,media,MODEL,EXT,'cpu']);
let server,clients=[],n=0;
async function stop(){
 for(const p of clients.splice(0))p.stdin.end();
 if(server?.exitCode===null&&!server.signalCode){const done=once(server,'exit');server.kill();await done}
}
async function start(){
 server=spawn(M,['serve',db],{stdio:['ignore','pipe','inherit']});
 assert(JSON.parse((await createInterface({input:server.stdout})[Symbol.asyncIterator]().next()).value).ready);
}
function connect(){
 const p=spawn(M,['call',db],{stdio:['pipe','pipe','inherit']});clients.push(p);
 const lines=createInterface({input:p.stdout})[Symbol.asyncIterator]();
 return async(op,args={},allow=[])=>{
  const id=String(++n);p.stdin.write(JSON.stringify({v:2,id,op,...args})+'\n');
  const line=(await lines.next()).value;assert(line);
  const r=JSON.parse(line);assert.equal(r.id,id);
  if(!r.ok){assert(allow.includes(r.error),op+' '+r.error);return r.error}
  return r.result
 }
}
const put=(file,rel,tx,expect=null)=>({file,rel,tx,expect,materialized:true,class:'local',eligible:true});
const timeout=setTimeout(()=>{server?.kill();for(const p of clients)p.kill();throw Error("deadlock")},60000);
try{
 await start();
 let write=connect();
 await write('put',put('A','a','A'));await write('put',put('C','c','C'));
 const init=await write('groups');
 const library=(await write('status')).library;
 let done=false,token=null,stale=0,valid=0;
 const seen=[0,0,0],rounds=12;
 const barriers=Array.from({length:3},()=>Promise.withResolvers());
 async function writer(){
  await barriers[0].promise;
  for(let i=0;i<rounds;i++){
   const row=await write('put',{...put('B','a','in'+i,token),class:'photos',defer:true});
   assert.equal(row.cursor,5+3*i);
   if(i===0)await barriers[1].promise;
   assert((await write('resume')).complete);
   if(i===0)await barriers[2].promise;
   const gone=await write('withdraw',{tx:'out'+i,file:'B',expect:row.token});
   assert.equal(gone.cursor,7+3*i);token=gone.token
  }
  done=true
 }
 async function reader(){
  const read=connect();
  let last=4;
  do{
   const page=await read('groups');
   const rev=Number(page.revision.slice(library.length+1));
   assert(rev>=last);last=rev;
   const phase=(rev-4)%3;seen[phase]++;
   assert.equal(page.complete,phase!==1);assert.equal(page.pending,Number(phase===1));
   assert.equal(page.total,[1,0,3][phase]);
   for(const edge of page.groups){
    assert.equal(edge.eligible,phase===0);
    assert.equal(edge.hardlink,edge.a==='A'&&edge.b==='B');
    const check=await read('check',{binding:edge.binding,revision:page.revision},['stale']);
    if(check==='stale'){stale++;continue}
    valid++;
    assert.equal(check.revision,page.revision);
    assert.equal(check.eligible,phase===0);
    for(const k of ['a','b'])assert.equal(check.manual[k].allowed,phase===0||edge[k]==='C')
   }
   const members=await read('members',{revision:page.revision},['stale']);
   if(members!=='stale')assert.equal(members.total,[2,0,3][phase]);
   const events=await read('events',{after:last,library});
   for(const e of events.events){
    last++;assert.equal(e.cursor,last);
    assert.equal(e.phase,['withdrawn','committed','ready'][(last-4)%3]);
   }
   assert.equal(events.high_water,last);barriers[phase].resolve();
  }while(!done)
 }
 await Promise.all([reader(),reader(),reader(),writer()]);
 assert(seen.every(x=>x>0)&&valid>=4);
 assert.equal(await write('check',{binding:init.groups[0].binding},['stale']),'stale');
 const current=await write('groups');
 assert(current.groups[0].eligible);
 const base=(await write('events')).events;assert.equal(base.length,4+rounds*3);
 await stop();await start();write=connect();
 assert.deepEqual((await write('events')).events,base);
 assert((await write('check',{binding:current.groups[0].binding})).eligible);
 const writers=[connect(),connect()];
 const two=await Promise.all(writers.map((call,i)=>call('put',{...put('B','a','race'+i,token),defer:true},['conflict'])));
 assert.equal(two.filter(x=>x==='conflict').length,1);
 assert.equal((await write('status')).pending,1);
 assert((await write('resume')).complete);
 assert.equal((await write('groups')).total,3);
 const last=await write('events',{after:base.length});
 assert.deepEqual(last.events.map(e=>e.phase).sort(),['committed','failed','ready']);
 console.log(JSON.stringify({n,rounds,seen,stale,valid,high:last.high_water,pass:true}))
}finally{clearTimeout(timeout);await stop()}
