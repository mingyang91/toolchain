# 构建与自检 · Rust RC8

本目录提供指纹库和本机服务的源码。浏览器端见 [本地核对插件](../../mfp-extension/README.md)，命令及字段见 [协议 2](protocol.md)。本版需使用新库。不要复用其他版本的状态目录。

## 准备环境

以下命令从 mfp-rs 运行。构建环境是 Apple Silicon、macOS、Xcode 命令行工具、Rust 1.100、pkg-config、FFmpeg 9 和 libjxl 0.13。默认特性可构建 CPU 版，Metal 版需加 `--features metal`。系统需要提供相应的动态库。模型和第三方库不随源码分发。

请将 `PKG_CONFIG_PATH` 指向当前 Homebrew FFmpeg 的 pkgconfig 目录，`LIBRARY_PATH` 指向 libjxl 所在的库目录。锁定的 ffmpeg-next 9.1.0 包含 FFmpeg 9.1 新增的取样格式、像素格式、编解码器和附加数据类型，可直接用 FFmpeg 9.1 头文件编译。

```sh
export PKG_CONFIG_PATH="$(brew --prefix ffmpeg)/lib/pkgconfig"
export LIBRARY_PATH="$(brew --prefix jpeg-xl)/lib"
pkg-config --modversion libavcodec libavformat libavutil libswscale libswresample
```

程序按 Homebrew `opt/ffmpeg/lib` 下的 libavcodec 63、libavformat 63、libavutil 61、libswscale 10、libswresample 7 动态链接，与 RC8 正式程序的库主版本相同。

RC8 正式程序是用 ffmpeg-next 9.0.0 对 FFmpeg 9.0.2_1 头文件构建的。复建该产物需检出 Git 提交 8681958 并按其中的说明构建，那种方式依赖本机仍保留 FFmpeg 9.0.2_1；`brew cleanup` 或 `brew upgrade` 自动清理旧版本后便无法复建。

2026-12-14 改用 ffmpeg-next 9.1.0 时做了升级前后对比。旧构建用 ffmpeg-next 9.0.0 对 9.0.2_1 头文件编译，新构建对 9.1 头文件编译，两者运行时加载同一套 FFmpeg 9.1 动态库。用 12 个合成样例分别以 CPU 和 Metal 各建一库，样例包括 H.264 和 HEVC 有声视频、VP9 与 Opus 片段、无声 MPEG-4、AAC 和 MP3 纯音频，以及 JPEG、PNG、WebP、GIF 和 HEIC 图片。逐内容比较库中保存的 PDQ 与裁剪哈希、SSCD 向量、质量与 ORB 描述符、音频指纹，以及整块特征、ORB 块和音频倒排索引，新旧构建逐字节相同。19 条关系的结论也相同。同一构建的 CPU 与 Metal 结果彼此不同，说明这项比较能发现差异。网页只读宿主对同一快照的四个查询窗返回的结果同样一致。

构建文件、测试数据和本机配置应保存在模块外。临时根目录用短路径，避免超出本机套接字的长度限制。下面的路径映射要求构建路径中不含空格。

```sh
set -eu
umask 077
export D="$(mktemp -d)"
export D="$(cd "$D" && pwd -P)"
export CARGO_TARGET_DIR="$D/target"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export RUSTFLAGS="--remap-path-prefix=$HOME=toolchain --remap-path-prefix=$(pwd -P)=mfp-rs --remap-path-prefix=$D=out --remap-path-prefix=$CARGO_HOME=cargo"
cargo build --locked --release --features metal --manifest-path app/Cargo.toml
export M="$CARGO_TARGET_DIR/release/mfp"
shasum -a 256 "$M"
cargo fetch --locked --manifest-path gate/Cargo.toml
sh gate/test.sh
```

[全树检查](../gate/SCOPE.md)需要 bca 2.6.0 和 jq。检查只统计产品代码，另对文件清单、排除项和反例做核验。历史验收计划、真值、回放和报告保留在私有归档，公开门禁会说明这一点。这里的功能检查只使用本机合成数据，不能复现私有评测。

## 运行合成测试

需要 Node.js、支持 libx264 和 AAC 的 ffmpeg，以及已在本机核准的 SSCD 模型。将 `MODEL` 设置为模型文件的完整路径。仅使用新建的临时目录，不能将测试指向已有素材、数据库或浏览器配置。示例中的扩展 ID 只用于进程间通信测试。独立浏览器测试由插件工具在新配置中取得实际 ID。

```sh
: "${MODEL:?Set MODEL before running the synthetic checks}"
export FF="$(command -v ffmpeg)"
export EXT=abcdefghijklmnopabcdefghijklmnop
export DEMO="$(mktemp -d "$D/syn-XXXXXX")"
export AXES="$DEMO/pictures"
mkdir -m 700 "$AXES"
"$FF" -v error -f lavfi -i 'testsrc2=s=480x270:r=20:d=5' -c:v libx264 -preset ultrafast -an "$AXES/a.mp4"
"$FF" -v error -ss 1 -i "$AXES/a.mp4" -frames:v 1 "$AXES/shot0-4.jpg"
"$FF" -v error -f lavfi -i 'smptebars=size=640x360' -frames:v 1 "$AXES/shot1-4.jpg"
"$FF" -v error -f lavfi -i 'sine=frequency=640:duration=8' -c:a aac "$AXES/tone.m4a"
cp "$AXES/shot0-4.jpg" "$AXES/a.jpg"
cp "$AXES/shot0-4.jpg" "$AXES/b.jpg"
export ROOT="$AXES" R="$AXES"
for part in offers aliases snapshot boundary state concurrency; do
  export S="$DEMO/$part"
  mkdir -m 700 "$S"
  case "$part" in
    state|concurrency) "$M" init "$S" "$R" "$MODEL" "$EXT" cpu ;;
  esac
  node "app/tests/$part.mjs"
done
```

以上测试检查只读预检、别名约束、快照读写、目录边界、重放及并发。以下两项分别检查原生宿主的权限和隔离副本损坏后的行为。前者只在临时目录登记宿主，使用两个独立的合成副本。后者从刚构建好的发行依赖编译一次性检查工具，只可对脚本创建且带测试标记的离线副本使用。

```sh
export S="$DEMO/native"
mkdir -m 700 "$S" "$DEMO/nmh"
"$M" init "$S" "$R" "$MODEL" "$EXT" cpu
"$M" register "$S" "$DEMO/nmh"
"$M" call "$S" <<'REQUESTS' >"$DEMO/setup.log"
{"v":2,"id":"1","op":"put","tx":"first","file":"A","expect":null,"rel":"a.jpg","class":"local","eligible":true,"materialized":true}
{"v":2,"id":"2","op":"put","tx":"second","file":"B","expect":null,"rel":"b.jpg","class":"local","eligible":true,"materialized":true}
REQUESTS
node app/tests/native.mjs

node <<'NODE'
const fs = require("node:fs"), path = require("node:path"), {execFileSync} = require("node:child_process")
const out=process.env.CARGO_TARGET_DIR+'/release'
const libs=fs.readdirSync(out,{recursive:true}).filter(f=>f.endsWith('.rlib')).map(f=>path.join(out,f))
const args=['--edition','2024','app/tests/checkdb.rs','-o',process.env.D+'/checkdb']
for(const lib of ['redb','serde_json']){const name=libs.find(f=>path.basename(f).startsWith('lib'+lib+'-'));if(!name)throw Error(lib);args.push('--extern',lib+'='+name)}
for(const d of new Set(libs.map(f=>path.dirname(f))))args.push('-L','dependency='+d)
execFileSync('rustc',args,{stdio:'inherit'})
NODE
export CHECKDB="$D/checkdb" S="$DEMO/rows_integrity"
mkdir -m 700 "$S"
node app/tests/rows_integrity.mjs
```

运行后，按需启动的本机服务会在空闲后退出。待服务退出后再清理临时目录。请勿将状态、原件、模型或测试输出加入版本库。
