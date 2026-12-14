// Synthetic multidirectory, exact-byte, replay and transport checks.
import {readFileSync,writeFileSync,mkdirSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const {S,M,ROOT,MODEL,EXT}=process.env;
const roots={};
for(const name of ['archive','other','inbox']){
 const dir=ROOT+'/'+name;mkdirSync(dir,{mode:0o700});roots[name]={dir,query_only:name==='inbox'}
}
const run=(args,input)=>spawnSync(M,args,{input,encoding:'utf8',maxBuffer:1048576});
const init=run(['init',S,JSON.stringify(roots),MODEL,EXT,'cpu']);assert.equal(init.status,0,init.stderr);
const hash=b=>createHash('sha256').update(b).digest('hex');
const picture=readFileSync(ROOT+'/a.jpg');
const sample=Buffer.concat([picture,Buffer.alloc(350000,73)]);
const large=Buffer.concat([picture,Buffer.alloc(650000,89)]);
const body=Buffer.from(large);body[310000]^=1;
const samples={short:sample,long:large,changed:body};
for(const [name,data] of Object.entries(samples))writeFileSync(roots.archive.dir+'/'+name,data);
writeFileSync(roots.inbox.dir+'/test.jpg',picture);
writeFileSync(roots.other.dir+'/test.jpg',picture);
writeFileSync(roots.inbox.dir+'/list.m3u8','#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nhttps://invalid.invalid/no\n#EXT-X-ENDLIST\n');
let id=0;
function request(op,params={},expected=true){
 const p=run(['call',S],JSON.stringify({v:2,id:String(++id),op,...params})+'\n');
 assert.equal(p.status,0,p.stderr);
 const answer=JSON.parse(p.stdout);assert.equal(answer.ok,expected,JSON.stringify(answer).slice(0,180));return answer.result
}
const initial=request('status');assert(!initial.model_loaded);
assert.equal(statSync(S+'/socket').mode&511,384);
assert.equal(request('lookup',{size:large.length,head:hash(large.subarray(0,262144))}).hits.length,0);
assert(!request('status').model_loaded);
const opts={root:'inbox',rel:'test.jpg',materialized:true};
request('put',{...opts,file:'refused',tx:'refused',expect:null},false);
request('query',{...opts,rel:'list.m3u8'},false);
request('query',{...opts,root:'other',rel:'../archive/short'},false);
for(const [name,data] of Object.entries(samples))request('put',{file:name,tx:name,expect:null,materialized:true,rel:name,root:'archive',sha256:hash(data)});
assert(request('query',opts).hits.length>=1);
const other=request('put',{...opts,root:'other',file:'other',tx:'other',expect:null});
assert.equal(other.content,hash(picture));
assert(request('inspect',{file:'other'}).current);
const facts=request('inspect',{file:'long'}).facts;
assert.equal(facts.head,hash(large.subarray(0,262144)));
assert.equal(facts.tail,hash(large.subarray(-262144)));
for(const alg of ['md5','sha1','sha256']){
 const hex=createHash(alg).update(large).digest('hex');assert.equal(facts[alg],hex);
 assert.deepEqual(request('lookup',{digest:{alg,hex,whole:true}}).hits.map(x=>x.file),['long']);
 assert.equal(request('lookup',{digest:{alg,hex,whole:false}}).hits.length,0);
}
for(const [buf,wrong] of [[large,false],[sample,false],[sample,true]]){
 const job='ranges';const limit=Math.min(buf.length,262144);
 const a=buf.subarray(0,limit),b=Buffer.from(buf.subarray(-limit));
 if(wrong)b[0]^=1;
 request('begin',{job,range_size:buf.length,meter:{requests:2,bytes:a.length+b.length}});
 // These operations require a continuous call connection.
 const data=[{op:'begin',job,range_size:buf.length,meter:{requests:2,bytes:a.length+b.length}},{op:'chunk',job,seq:0,window:0,data:a.toString('base64')},{op:'chunk',job,seq:0,window:1,data:b.toString('base64')},{op:'finish',job}];
 const p=run(['call',S],data.map(x=>JSON.stringify({...x,v:2,id:String(++id)})).join('\n')+'\n');
 const ans=p.stdout.trim().split('\n').map(x=>JSON.parse(x)).at(-1);
 if(wrong){assert.equal(ans.error,'overlap');continue}
 if(buf===large){assert.equal(ans.result.hits.length,2);for(const x of ans.result.hits)assert.deepEqual(x.evidence,['ends'])}
 else{assert(ans.result.hits[0].evidence.includes('whole'))}
}
request('status',{timeout_ms:0},false);
console.log(JSON.stringify({passed:true,requests:id,readOnlyRoot:true,sameEndsDifferentBody:true,mergedOverlap:true,shallowCold:true}));
