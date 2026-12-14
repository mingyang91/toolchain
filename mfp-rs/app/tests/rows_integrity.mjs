// Run only on copies created in this script, with a test-only redb inspector.
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {copyFileSync,writeFileSync,mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';
const {M,S,ROOT,MODEL,EXT,CHECKDB}=process.env;
let p,n=0;
const db=S+'/source';mkdirSync(db,{mode:0o700});
const run=(exe,args,input)=>execFileSync(exe,args,{encoding:'utf8',input,timeout:30000});
run(M,['init',db,ROOT,MODEL,EXT,'cpu']);
const call=(d,op,args={})=>JSON.parse(run(M,['call',d],JSON.stringify({op,v:2,id:String(++n),...args})+'\n'));
async function start(d){
 p=spawn(M,['serve',d],{stdio:['ignore','pipe','pipe']});let err='';
 p.stderr.on('data',b=>err+=b);
 const line=(await createInterface({input:p.stdout})[Symbol.asyncIterator]().next()).value;
 return line?JSON.parse(line).ready:false;
}
async function stop(){
 if(p&&p.exitCode===null&&!p.signalCode){const exited=once(p,'exit');p.kill();await exited}
}
try{
 assert(await start(db));
 let keys=[];
 for(const [file,rel] of [['A','shot0-4.jpg'],['B','shot1-4.jpg'],['C','shot0-4.jpg']]){
  const x=call(db,'put',{file,tx:file,rel,materialized:true,class:'local',eligible:true,expect:null});
  assert(x.ok);keys.push(x.result.content)
 }
 await stop();
 const [a,b]=keys;
 for(const [name,op,...args] of [['ok','read'],['missing_orb','data','orb:'+a],['missing_compact','data',a],['missing_content','row','c'+a],['missing_file','row','fA'],['missing_edge','row','e'+a+':'+a],['missing_rows','drop'],['swap_orb','swap','orb:'+a,'orb:'+b],['swap_compact','swap',a,b]]){
  const d=S+'/'+name;
  mkdirSync(d,{mode:0o700});
  for(const f of ['config.json','index.redb'])copyFileSync(db+'/'+f,d+'/'+f);
  writeFileSync(d+'/synthetic-copy','');
  run(CHECKDB,[op,d,...args]);
  const ready=await start(d);
  const row={name,ready};
  if(ready){
   const page=call(d,'groups'),query=call(d,'query',{rel:'shot0-4.jpg',materialized:true});
   Object.assign(row,{complete:page.result?.complete,pairs:page.result?.total,query:query.error||query.result.status,accepted:query.result?.hits?.[0]?.accepted});
   if(name==='ok')assert(row.complete&&row.pairs===1&&row.accepted)
  }
  if(name.startsWith('missing_'))assert(!ready,name);
  if(name.startsWith('swap_'))assert.equal(row.query,'integrity');
  console.log(JSON.stringify(row));
  await stop()
 }
}finally{await stop()}
