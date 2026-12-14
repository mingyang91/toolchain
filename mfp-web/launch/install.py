"""Assemble a read-only 0.7.8 kit from one closed RC8 snapshot.

Usage:
  python3 -I -B launch/install.py --kit KIT --state SNAPSHOT --web WEB \
      --host MFP --checkpoint CHECKPOINT

SNAPSHOT is a closed RC8 state directory owned by this user. It holds
config.json and index.redb, and optionally web-receipts.jsonl. WEB is the
output of `node tools/build.mjs --web`, MFP the built host and CHECKPOINT
the built read-only checker. KIT must not exist yet. The snapshot is only
read; every kit file is a private copy and the snapshot root directories
become query-only roots.
"""
from pathlib import Path
import argparse, hashlib, json, os, shutil, stat, subprocess as sp

os.umask(0o077)
here = Path(__file__).resolve().parent


def stamp(p):
    s = p.lstat()
    assert stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_nlink == 1 \
        and s.st_mode & 0o077 == 0 and not s.st_flags & 0x40000000, p.name
    return [s.st_dev, s.st_ino, s.st_size, *divmod(s.st_mtime_ns, 10**9),
            *divmod(s.st_ctime_ns, 10**9), s.st_nlink]


def directory_id(p):
    s = p.lstat()
    assert stat.S_ISDIR(s.st_mode) and not s.st_flags & 0x40000000, 'root'
    return [s.st_dev, s.st_ino]


def digest(p):
    with p.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def write(p, v):
    with p.open('x') as f:
        json.dump(v, f, ensure_ascii=False, separators=(',', ':'))
    p.chmod(0o400)


def copy(p, d, x=False):
    assert not d.exists() and not p.is_symlink() and p.is_file(), p.name
    shutil.copyfile(p, d)
    d.chmod(0o500 if x else 0o400)
    assert digest(p) == digest(d)


def install(a):
    kit, src = Path(a.kit), Path(a.state)
    web, host, checker = Path(a.web), Path(a.host), Path(a.checkpoint)
    assert kit.is_absolute() and not kit.exists() and kit.parent.resolve() == kit.parent, 'kit'
    assert src.resolve() == src and src.stat().st_uid == os.getuid() \
        and src.stat().st_mode & 0o077 == 0, 'snapshot'
    assert not any(p.is_symlink() for p in web.rglob('*')), 'web'
    assert json.loads((web / 'manifest.json').read_bytes())['version'] == '0.7.8', 'web'
    app, state = kit / '.run', kit / '.run/state'
    ext, hosts = kit / 'extension', kit / '.run/browser/NativeMessagingHosts'
    for p in [kit, app, state, app / 'browser', hosts]:
        p.mkdir(mode=0o700)
    shutil.copytree(web, ext)
    for p in ext.rglob('*'):
        if p.is_file():
            p.chmod(0o400)
    origin = 'chrome-extension://' + ''.join(
        chr(97 + int(c, 16)) for c in hashlib.sha256(os.fsencode(ext)).hexdigest()[:32]) + '/'
    stamp(src / 'config.json')
    cfg = json.loads((src / 'config.json').read_bytes())
    for name in ['index.redb', 'web-receipts.jsonl']:
        if name == 'web-receipts.jsonl' and not (src / name).exists():
            continue
        before = stamp(src / name)
        copy(src / name, state / name)
        assert before == stamp(src / name), 'snapshot changed'
    seen = json.loads(sp.run([str(checker), str(state / 'index.redb')], check=True,
                             capture_output=True, timeout=600).stdout)
    assert seen['pending'] == 0 and seen['eligible'] == 0 and seen['ready'] == seen['files'], 'scope'
    roots = {k: dict(dir=v['dir'], query_only=True, identity=directory_id(Path(v['dir'])))
             for k, v in cfg['roots'].items()}
    write(state / 'config.json', dict(
        library=cfg['library'], model=cfg['model'], backend=cfg['backend'], roots=roots,
        count=seen['files'], cursor=seen['cursor'], index=stamp(state / 'index.redb'), origin=origin))
    write(state / 'expect.json', dict(cursor=seen['cursor'], files=seen['files'], backend=cfg['backend']))
    copy(host, state / 'mfp-web', True)
    name = 'org.local.mfp.web'
    write(hosts / (name + '.json'), dict(name=name, description='MFP 078 read only',
                                         path=str(state / 'mfp-web'), type='stdio',
                                         allowed_origins=[origin]))
    for f, d in [('Open.command', kit), ('开始.html', kit), ('start.cjs', app)]:
        copy(here / f, d / f, f == 'Open.command')
    files = [digest(p) + '  ' + str(p.relative_to(kit)) + '\n'
             for p in sorted(kit.rglob('*')) if p.is_file()]
    with (app / 'FILES.sha256').open('x') as f:
        f.writelines(files)
    (app / 'FILES.sha256').chmod(0o400)
    print(json.dumps(dict(files=seen['files'], cursor=seen['cursor'], entries=len(files))))


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    for k in ['kit', 'state', 'web', 'host', 'checkpoint']:
        p.add_argument('--' + k, required=True)
    install(p.parse_args())
