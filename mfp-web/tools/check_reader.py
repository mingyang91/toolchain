"""No real data. Verify refusal rather than creation, repair, auto-start or fallback."""
from pathlib import Path
import tempfile,shutil,os,subprocess,json,hashlib
def stamp(p):
    s=p.lstat()
    return [s.st_dev,s.st_ino,s.st_size,*divmod(s.st_mtime_ns,10**9),*divmod(s.st_ctime_ns,10**9),s.st_nlink]
def tree(d):
    return {p.name:(stamp(p),p.is_symlink(),hashlib.sha256(p.read_bytes()).digest()) for p in d.iterdir()}
for mode in ('no-index','symlink','extra-link','writable-index','writable-config','untrusted-origin','changed-index','invalid-index'):
    with tempfile.TemporaryDirectory() as t:
        d=Path(t)
        exe=d/'mfp-web';idx=d/'index.redb';cfg=d/'config.json'
        shutil.copy('mfp-web',exe);exe.chmod(0o500)
        origin='chrome-extension://'+'a'*32+'/'
        if mode!='no-index':
            idx.write_bytes(b'NOT A REDB FILE')
            if mode=='symlink':
                idx.rename(d/'ref')
                idx.symlink_to(d/'ref')
            elif mode=='extra-link':
                os.link(idx,d/'ref')
            idx.chmod(0o600 if mode=='writable-index' else 0o400)
        cfg.write_text(json.dumps(dict(origin=origin,index=stamp(idx) if mode not in ['changed-index','no-index'] else [])))
        cfg.chmod(0o600 if mode=='writable-config' else 0o400)
        before=tree(d)
        p=subprocess.run([exe,origin if mode!='untrusted-origin' else origin.replace('a','b')],input=b'',capture_output=True,timeout=5)
        assert p.returncode==1 and not p.stdout and tree(d)==before,mode
        if mode in ('writable-index','symlink','extra-link','writable-config'): assert b'private' in p.stderr
        if mode=='untrusted-origin':assert b'origin' in p.stderr
        if mode=='changed-index':assert b'snapshot' in p.stderr
print("8/8 failure paths rejected. No fallback, creation, repair or file changes.")
