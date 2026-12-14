use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, os::unix::fs::MetadataExt, process::Command};
fn read(p: &str) -> String {
    fs::read_to_string(p).unwrap_or_else(|_| panic!("missing input {p}"))
}
fn scan(dir: &str, out: &mut BTreeSet<String>) {
    for e in fs::read_dir(dir).unwrap() {
        let e = e.unwrap();
        let m = e.metadata().unwrap();
        let p = e.path();
        let s = p.strip_prefix(".").unwrap().to_str().unwrap();
        assert!(
            s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b)),
            "unsafe path {s}"
        );
        if m.is_dir() {
            scan(p.to_str().unwrap(), out)
        } else {
            assert!(m.is_file() && m.nlink() == 1, "link or special file {s}");
            assert!(out.insert(s.to_owned()));
        }
    }
}
fn bca(args: &[&str]) -> Vec<u8> {
    let o = Command::new("bca")
        .args(args)
        .output()
        .expect("bca unavailable");
    assert!(
        o.status.success() && o.stderr.is_empty(),
        "bca failed {:?} {}",
        o.status.code(),
        String::from_utf8_lossy(&o.stderr)
    );
    o.stdout
}
fn metric(p: &str) -> (u64, u64) {
    let v: Value = serde_json::from_slice(&bca(&[
        "metrics",
        "--no-config",
        "--no-skip-generated",
        "--no-ignore",
        "-O",
        "json",
        p,
    ]))
    .expect("invalid bca JSON");
    assert_eq!(v["kind"], "unit");
    assert_eq!(v["name"], p);
    let m = &v["metrics"];
    let t = m["tokens"]["tokens"]
        .as_u64()
        .expect("missing syntax tokens");
    let l = m["loc"]["ploc"].as_u64().unwrap();
    assert!(t > 0 && l > 0, "unmeasured {p}");
    (t, l)
}
fn main() {
    let version = String::from_utf8(bca(&["--version"])).unwrap();
    assert_eq!(version.lines().next(), Some("bca 2.6.0"));
    assert!(version.contains("build id: 02592575ec2b33f9aa71458de92eec9d"));
    let mut files = BTreeSet::new();
    scan(".", &mut files);
    for p in [
        "products",
        "gate/Cargo.toml",
        "gate/Cargo.lock",
        "gate/exclusions",
        "gate/records",
        "gate/src/main.rs",
        "gate/check.sh",
        "gate/test.sh",
        "gate/SCOPE.md",
        "docs/python-engineering-results.md",
    ] {
        assert!(files.remove(p), "missing input {p}");
    }
    let exclusions = read("gate/exclusions");
    let digest = format!("{:x}", Sha256::digest(&exclusions));
    // The fixture inventory has its own fixed contents. Neither list can
    // acquire new exclusions by changing the inventory alone.
    let fixture = digest == "92d7c65450cf6e66966ff7f9d10fc46a0131e6acb75606a2faf09459c34d39e2";
    if fixture {
        assert!(files.contains("sample.rs") && !files.contains("Cargo.toml"));
    } else {
        assert_eq!(
            digest, "2d9cead03487ff3b8b9948b1b3cb49a68b5db97567390ad31423fff6aaff13bc",
            "changed exclusion policy"
        );
        println!(
            "Public source check. Historical acceptance inputs, replays and reports are held in the private archive and are outside this check."
        );
        assert_eq!(
            read("gate/records"),
            "docs/build.md\ndocs/protocol.md\n",
            "changed public document list"
        );
        for p in [
            "src/lib.rs",
            "src/audio.rs",
            "src/image.rs",
            "app/src/main.rs",
        ] {
            assert!(
                read("products").lines().any(|q| q == p),
                "missing product root {p}"
            );
        }
    }
    for line in exclusions.lines() {
        let (hash, p) = line.split_once("  ").unwrap();
        assert!(
            if fixture {
                matches!(p, "tests/listen.rs" | "tests/score.rs")
            } else {
                matches!(
                    p,
                    "Cargo.lock"
                        | "Cargo.toml"
                        | "app/Cargo.toml"
                        | "app/Cargo.lock"
                        | "app/tests/aliases.mjs"
                        | "app/tests/boundary.mjs"
                        | "app/tests/checkdb.rs"
                        | "app/tests/concurrency.mjs"
                        | "app/tests/native.mjs"
                        | "app/tests/offers.mjs"
                        | "app/tests/rows_integrity.mjs"
                        | "app/tests/snapshot.mjs"
                        | "app/tests/state.mjs"
                )
            },
            "invalid exclusion {p}"
        );
        assert!(files.remove(p), "missing exclusion {p}");
        assert_eq!(
            format!("{:x}", Sha256::digest(fs::read(p).unwrap())),
            hash,
            "unreviewed exclusion {p}"
        );
        println!("excluded {p} {hash}");
    }
    let mut total = 0u64;
    let mut lines = 0;
    let mut code = 0;
    for p in read("products").lines() {
        assert!(files.remove(p), "missing or duplicate product {p}");
        assert!(p.ends_with(".rs"), "unsupported product {p}");
        let s = read(p);
        let tree = syn::parse_file(&s).expect("invalid Rust");
        if p == "app/src/main.rs" {
            for item in tree.items {
                if let syn::Item::Mod(m) = item {
                    let file = format!("app/src/{}.rs", m.ident);
                    assert!(
                        m.attrs.is_empty()
                            && m.content.is_none()
                            && read("products").lines().any(|q| q == file),
                        "unverified module {file}"
                    );
                }
            }
        }
        if p == "src/lib.rs" {
            assert_eq!(
                format!("{:x}", Sha256::digest(&s)),
                "e83c36adf4bd1f3a87c49b2c2ba9edc32a4fe49d7e9f6393f2f81a1b3357293d",
                "review module roots"
            );
        }
        for word in s
            .replace("std::path::", "")
            .replace("\"path\"", "")
            .split(|c: char| !c.is_alphanumeric() && c != '_')
        {
            assert!(
                word != "mod" || p == "src/lib.rs" || p == "app/src/main.rs",
                "unverified module {p}"
            );
            assert!(
                !matches!(
                    word,
                    "include"
                        | "include_str"
                        | "include_bytes"
                        | "path"
                        | "OUT_DIR"
                        | "macro_rules"
                        | "macro"
                        | "proc_macro"
                        | "asm"
                        | "global_asm"
                ),
                "unverified indirection {p} {word}"
            );
        }
        let (t, l) = metric(p);
        let n = s.lines().count() as u64;
        println!(
            "count {p} tokens={t} lines={n} code={l} per_line={:.3} per_code={:.3}",
            t as f64 / n as f64,
            t as f64 / l as f64
        );
        total = total.checked_add(t).unwrap();
        lines += n;
        code += l;
    }
    for p in read("gate/records").lines() {
        assert!(files.remove(p), "missing record {p}");
        assert!(
            p.starts_with("docs/")
                && p.ends_with(".md")
                && fs::metadata(p).unwrap().mode() & 0o111 == 0,
            "invalid record {p}"
        );
    }
    assert!(
        files.is_empty(),
        "unregistered {}",
        files.iter().next().unwrap()
    );
    println!(
        "total={total} remaining={} lines={lines} code={code}",
        200000i128 - total as i128
    );
    assert!(total <= 200000, "over budget");
}
