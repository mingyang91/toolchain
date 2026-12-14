"use strict";
const {spawn,execFileSync}=require("node:child_process");
const {join}=require("node:path");
const {once}=require("node:events");
const {createHash}=require("node:crypto");
const {pathToFileURL}=require("node:url");
const fs=require("node:fs");
const root=fs.realpathSync("."),run=join(root,".run"),profile=join(run,"browser");
const state=join(run,"state"),extension=join(root,"extension");
const exe=join(state,"mfp-web"), browser="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const id=createHash("sha256").update(extension).digest("hex").slice(0,32).replace(/./g,c=>String.fromCharCode(97+parseInt(c,16)));
const expect=(ok)=>{if(!ok)throw new Error("check")};
async function start(){
  if(fs.lstatSync(join(profile,"SingletonLock"),{throwIfNoEntry:false}))throw new Error("open");
  for(const path of [extension,run,state,profile,join(profile,"NativeMessagingHosts")]){
    const s=fs.lstatSync(path);expect(s.isDirectory()&&s.uid===process.getuid()&&fs.realpathSync(path)===path&&!(s.mode&0o022));
  }
  const pinned=new Set(fs.readFileSync(join(run,"FILES.sha256"),"utf8").trimEnd().split("\n").map(line=>line.substring(66)));
  function checkTree(p){
    const s=fs.lstatSync(join(root,p));
    if(s.isDirectory()) for(const name of fs.readdirSync(join(root,p))){
      if(name===".DS_Store")continue;
      checkTree(join(p,name));
    }
    else expect(s.isFile()&&pinned.has(p));
  }
  for(const p of ["extension",".run/state",".run/browser/NativeMessagingHosts"])checkTree(p);
  for(const [name,path] of [["org.local.mfp.web",exe]]){
    const m=JSON.parse(fs.readFileSync(join(profile,"NativeMessagingHosts",name+".json")));
    expect(m.name===name&&m.path===path&&m.type==="stdio"&&m.allowed_origins.length===1&&m.allowed_origins[0]==="chrome-extension://"+id+"/");
    fs.accessSync(path,fs.constants.X_OK);
  }
  fs.accessSync(browser,fs.constants.X_OK);
  expect(JSON.parse(fs.readFileSync(join(extension,"manifest.json"))).version==="0.7.8");
  // expect.json is written at install time from the snapshot handoff and is pinned in FILES.sha256.
  const want=JSON.parse(fs.readFileSync(join(state,"expect.json")));
  expect(Number.isSafeInteger(want.cursor)&&Number.isSafeInteger(want.files)&&typeof want.backend==="string");
  const r=JSON.parse(execFileSync(exe,["--check"],{stdio:["ignore","pipe","ignore"],timeout:15000}));
  expect(r.readonly&&r.complete&&r.cursor===want.cursor&&r.files===want.files&&r.pending===0&&r.eligible===0&&r.backend===want.backend);
  console.log("媒体指纹 0.7.8　只读快照已就绪，共 "+want.files.toLocaleString("en-US")+" 件。");
  if(process.argv[2]==="--check")return;
  console.log("只用带蓝色「MFP 078 · 正式库只读」标签页的窗口。先加载访达选中的 extension，再点「检查连接」。");
  const child=spawn(browser,["--user-data-dir="+profile,"--no-first-run","--no-default-browser-check","--disable-sync","--disable-background-mode","--new-window","chrome://extensions/",pathToFileURL(join(root,"开始.html")).href],{stdio:"ignore"});
  const finished=once(child,"exit");
  spawn("/usr/bin/open",["-R",extension],{stdio:"ignore"}).on("error",()=>{});
  await finished;
}
start().catch(e=>{console.error(e.message==="open"?"专用浏览器已打开，请回到蓝色标签页。":"专用包未通过只读检查。请勿登录，请反馈“只读启动失败”。");process.exitCode=1;});
