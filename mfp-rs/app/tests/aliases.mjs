// Use a fresh synthetic root. Two logical roots point to the same directory entry.
import {spawnSync} from 'node:child_process';
import {mkdirSync,copyFileSync,linkSync,renameSync} from 'node:fs';
import assert from 'node:assert/strict';
const {M,S,ROOT,EXT,MODEL}=process.env;
const dir=S+'/root',sub=dir+'/sub',lib=S+'/lib';
for(const p of [dir,sub,lib])mkdirSync(p,{mode:0o700});
for(const file of ['a','copy','hard'])copyFileSync(ROOT+'/shot0-4.jpg',sub+'/'+file);
linkSync(sub+'/hard',sub+'/link');
const init=spawnSync(M,['init',lib,JSON.stringify({base:dir,nested:sub}),MODEL,EXT,'cpu']);
assert.equal(init.status,0,String(init.stderr));
let id=0;
function send(op,args={},ok=true){
 const input=JSON.stringify({v:2,id:String(++id),op,...args})+'\n';
 const p=spawnSync(M,['call',lib],{input,encoding:'utf8'});
 assert.equal(p.status,0);const r=JSON.parse(p.stdout);assert.equal(r.ok,ok,r.error);
 if(!ok)assert.equal(r.error,'stale');
 return r.result
}
const put=(file,rel,opts={})=>send('put',{file,tx:'p'+id,root:'nested',rel,expect:null,class:'local',eligible:true,materialized:true,...opts});
const group=(a,b)=>send('groups').groups.find(g=>g.a===a&&g.b===b);
function check(a,b,auto,x,y){
 const g=group(a,b);assert.equal(g.eligible,auto);
 const r=send('check',{binding:g.binding});
 assert.equal(r.eligible,auto);assert.equal(r.manual.a.allowed,x);assert.equal(r.manual.b.allowed,y);
 assert.equal(r.files[0].can_isolate,auto);assert.equal(r.files[1].can_isolate,auto);
 console.log(JSON.stringify({a,b,auto,hard:g.hardlink,manual:r.manual}));
 return g.binding
}
let a=put('A','a');put('C','copy');
const original=check('A','C',true,true,true);
let b=put('B','a');
send('check',{binding:original},false);
check('A','B',false,false,false);check('A','C',false,false,true);check('B','C',false,false,true);
b=put('B','sub/a',{root:'base',class:'photos',expect:b.token});
check('A','B',false,false,false);
const blocked=check('A','C',false,false,true);check('B','C',false,false,true);
send('withdraw',{file:'B',tx:'withdraw',expect:b.token});
send('check',{binding:blocked},false);
send('check',{binding:original},false);
check('A','C',true,true,true);
renameSync(sub+'/a',sub+'/renamed');
a=put('A','renamed',{expect:a.token});
assert(a.reused);check('A','C',true,true,true);
put('D','hard');put('E','link');
check('D','E',false,false,false);check('C','D',false,true,false);
