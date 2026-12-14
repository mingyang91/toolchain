use redb::{TableDefinition,ReadOnlyDatabase,ReadableDatabase,ReadableTable};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::{collections::HashMap,env,fs,os::{unix::fs::MetadataExt,macos::fs::MetadataExt as Mac},path::PathBuf};
use anyhow::{ensure,Result};
fn main(){
 std::panic::set_hook(Box::new(|_|{}));
 if check().is_err(){eprintln!("refused: expected a closed, clean, private RC8 copy");std::process::exit(1)}
}
fn stamp(m:&fs::Metadata)->[u64;7]{[m.dev(),m.ino(),m.size(),m.ctime() as u64,m.ctime_nsec() as u64,m.mtime() as u64,m.mtime_nsec() as u64]}
fn check()->Result<()> {
 let args=env::args_os().skip(1).collect::<Vec<_>>();
 ensure!(args.len()==1);
 let path=PathBuf::from(&args[0]);
 ensure!(path.is_absolute());
 for part in path.ancestors().collect::<Vec<_>>().into_iter().rev(){
  let m=part.symlink_metadata()?;
  ensure!(!m.file_type().is_symlink()&&m.st_flags()&0x40000000==0);
 }
 let m=path.symlink_metadata()?;
 ensure!(m.is_file()&&m.nlink()==1&&m.mode()&0o077==0&&m.uid()==unsafe{getuid()});
 let db=ReadOnlyDatabase::open(&path)?;
 let r=db.begin_read()?;
 let meta=r.open_table(TableDefinition::<&str,&[u8]>::new("data"))?;
 let cat:Value=serde_json::from_slice(meta.get("catalog")?.unwrap().value())?;
 ensure!(cat["schema"]=="pdq1-sscd9f26-i8-224-audiofp047-v8-local-rows-checked-bands-pts");
 let rows=r.open_table(TableDefinition::<&str,&[u8]>::new("rows"))?;
 let mut files=Vec::new();let mut contents=HashMap::new();let mut edges=0;
 for p in rows.iter()?{
  let (k,v)=p?;let key=k.value();
  let data=v.value();ensure!(data.len()>=32);let (raw,ch)=data.split_at(data.len()-32);
  ensure!(Sha256::new().chain_update(key.as_bytes()).chain_update([0]).chain_update(raw).finalize().as_slice()==ch);
  let item:Value=serde_json::from_slice(raw)?;
  match &key[..1]{
    "f"=>{ensure!(item["file"]==key[1..]);files.push(item)},
    "c"=>{ensure!(item["sha256"]==key[1..]&&meta.get(&key[1..])?.is_some());contents.insert(key[1..].to_owned(),item);},
    "e"=>edges+=1,
    _=>anyhow::bail!("invalid")
  }
 }
 ensure!(cat["counts"]==json!([files.len(),contents.len(),edges]));
 let total=files.len();
 let mut videos=0;let mut ready=0;
 for f in &files{
  if f["state"]!="ready"{continue}
  ready+=1;
  let c=&contents[f["content"].as_str().unwrap()];
  if c["meta"]["duration_ms"].as_i64().unwrap_or(0)>0{videos+=1;}
 }
 ensure!(stamp(&m)==stamp(&path.symlink_metadata()?));
 let cursor=cat["cursor"].as_u64().unwrap();
 // REPORT
 println!("{}",json!({"cursor":cursor,"files":total,"ready":ready,"videos":videos,"contents":contents.len(),"pending":cat["pending"].as_array().unwrap().len(),"eligible":files.iter().filter(|f|f["eligible"]==true).count()}));
 Ok(())
}
unsafe extern "C"{fn getuid()->u32;}
