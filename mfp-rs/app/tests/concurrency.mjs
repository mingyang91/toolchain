// Exercise simultaneous cold connects and concurrent read-only probes in an empty STATE.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const {M,S}=process.env;
let called=0,busy=0,positive=0;
for(const n of [8,5,10,16,16,16]) {
 const group=Array.from({length:n},()=>spawn(M,['call',S],{stdio:['pipe','pipe','inherit']}));
 await Promise.all(group.map(async c=>{
 let response='';c.stdout.setEncoding('utf8');c.stdout.on('data',chunk=>response+=chunk);
 const id=String(++called);
 c.stdin.end(JSON.stringify({op:'status',v:2,id})+'\n');
 assert.equal((await once(c,'exit'))[0],0);
 const {result:r}=JSON.parse(response);
 assert.equal(r.files,0);
 if(r.model_busy){busy++;assert.equal(r.model_loaded,null);assert.equal(r.metal_bytes,null)}
 else {assert.equal(r.metal_bytes,0);if(r.model_loaded)positive++}
 }))
}
console.log(JSON.stringify({called,busy,positive}));
if(process.argv[2]!=='baseline')assert.equal(positive,0);
