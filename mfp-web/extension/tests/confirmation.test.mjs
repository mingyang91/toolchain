import {test} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
const moduleOf = (n) => import(join(process.env.MFP_UNPACKED, n + ".js"));
const {attention} = await moduleOf("attention");
const {chooseFile} = await moduleOf("choose");
const {verdict} = await moduleOf("preflight");
const {compare,NoPreview} = await moduleOf("review-media");

test("uncertain evidence prompts human inspection without inventing a time", async () => {
  for (const [p, reason] of [
    [{relation:"unknown"}, "未确定"], [{still:{q:[[40,100]]}}, "静止"],
    [{segments:[{crop:true}]}, "裁剪"], [{segments:[{orientation:2}]},"旋转"],
    [{segments:[{orientation:4}]},"镜像"], [{ambiguous:[[1],[2]]},"多个可能位置"],
    [{segments:[{hold:[40,60]}]}, "静止片段"], [{relation:"audio_only"}, "音频"]
  ]) {
    const row={relation:"full",accepted:true,...p};
    assert.match(attention(row), /^需要人工确认/);
    assert.ok(attention(row).includes(reason));
  }
  for (const relation of ["bytes","jpeg","full"]) assert.equal(attention({relation,accepted:true}),"");
  const binding={a:"a",b:"b",relation:"partial"}, edge={binding,segments:[]}, g={revision:"r", library:"l"};
  for (const p of [{still:{}},{ambiguous:[{},{}]}]) {
    const link={async call(op){assert.equal(op,"check");return {...g,...edge,...binding,valid:true,accepted:false,...p}}};
    await assert.rejects(compare(link,g,edge,false,new AbortController().signal),
      (e)=>e instanceof NoPreview && e.message.includes("需要人工确认"));
  }
  const clip={status:"no_visual",library:"L",revision:"r",identity:"unknown",hits:[]};
  assert.match(verdict(clip,"L","r").summary,/需要人工确认/);
  clip.hits.push({b:"diagnostic",state:"ready",relation:"unknown",identity:"unknown",eligible:false,accepted:false,
    audio:[],segments:[],gaps:[],gaps_r:[]});
  assert.deepEqual(verdict(clip,"L","r").results,[]);
});
test("only request a system chooser, never supply confirmation, a filename, or a claim", async(t)=>{
  let reply, sent, closed;
  const port={postMessage(v){sent.push(v)},onMessage:{addListener(f){reply=f}},onDisconnect:{addListener(){}},disconnect(){closed++}};
  globalThis.chrome={runtime:{connectNative(name){
    assert.equal(name,"org.local.mfp.picker");sent=[];closed=0;return port;
  }}};
  t.after(()=>delete globalThis.chrome);
  const run=(abort=false,extra={})=>{
    const a=new AbortController();
    const task=chooseFile(a.signal);
    assert.equal(sent.length,1);assert.equal(sent[0].op,"hello");
    reply({v:2,id:sent[0].id,ok:true,result:{protocol:2,ready:true}});
    assert.equal(sent[1].op,"pick");
    for (const call of sent) assert.deepEqual(Object.keys(call).sort(),["id","op","v"]);
    assert.notEqual(sent[1].id,sent[0].id);
    if(abort)a.abort();
    reply({v:2,id:sent[1].id,ok:true,result:{offered:true,expires_ms:Date.now()+800000,...extra}});
    assert.equal(closed,1);
    return task;
  };
  await run();
  await assert.rejects(run(true),/cancelled/);
  for(const extra of [{offered:false},{expires_ms:1},{rel:"a"},{ref:"x"}])await assert.rejects(run(false,extra),/protocol_error/);
});
