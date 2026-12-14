# 媒体指纹 0.7.8 · 网页只读

本目录是网页只读版 0.7.8 的可复建源码。插件只在用户授权的页面跟随实际播放画面，把静音画面交给本机只读宿主比对。宿主只挂载一份已关闭的 RC8 库副本，没有写入、修复、文件操作或生产接口。协议、字段和全合成的逐步对照见 [PIPELINE.md](PIPELINE.md)。

本机 RC8 服务和本地核对插件 0.6.0 仍在 [mfp-rs](../mfp-rs/docs/build.md) 和 [mfp-extension](../mfp-extension/README.md)，本目录与它们分开构建，互不覆盖。

## 目录

| 目录 | 内容 |
| --- | --- |
| host | 只读宿主 `mfp`，安装时改名为 `mfp-web`。由 mfp-rs 分出，`src` 三个共享文件、`input.rs`、`extract.rs` 及两套 Cargo 清单和锁与 mfp-rs 相同，新增 `web.rs`，`host.rs`、`store.rs`、`review.rs`、`compare.rs`、`files.rs`、`main.rs` 改为只读网页边界 |
| extension | 插件 0.7.8。`manifest.web.json` 是网页只读包，`manifest.json` 是同源构建的本地核对包。站点适配包含 Telegram Web 的公共域名及 A、K 两个版本的路径 |
| checkpoint | 只读核查工具 `checkpoint`。用 redb 的 ReadOnlyDatabase 打开一个绝对路径指定的已关库私有副本，核对行摘要和计数后输出游标、件数、内容数、待回查和可处置数 |
| audit | 离线恢复审计工具，二进制同样名为 `checkpoint`。在内存中恢复一份 0400 的 `index.redb`，核对事件、行摘要、登记根、计数和文件关系数，完整性检查前后逻辑内容一致后写出 `clean.redb`。期望值由 EXPECT.json 传入 |
| launch | 专用包的安装和启动入口：`install.py` 从一份已关闭的 RC8 快照组装专用包，`Open.command` 校验包内摘要后调用 `start.cjs`，`开始.html` 是专用窗口的说明页 |
| tools | `check_reader.py`，用 8 个合成异常目录检查宿主是否拒绝启动且不改动文件 |

运行实例的快照、回执、配置、复验脚本和测试证据保存在本机私有归档，不在本目录中。

## 构建与检查

环境与 [mfp-rs 构建说明](../mfp-rs/docs/build.md) 相同，需要 Apple Silicon、macOS、Rust 1.100、pkg-config、FFmpeg 9、libjxl 0.13、Node.js 和 TypeScript。宿主锁定 ffmpeg-next 9.1.0，可直接使用当前 Homebrew FFmpeg 9.1 的头文件。以下命令从本目录运行，构建结果放在模块外。

```sh
set -eu
umask 077
export D="$(mktemp -d)"
export PKG_CONFIG_PATH="$(brew --prefix ffmpeg)/lib/pkgconfig"
export LIBRARY_PATH="$(brew --prefix jpeg-xl)/lib"
export CARGO_TARGET_DIR="$D/target"
cargo fmt --manifest-path host/app/Cargo.toml --check
cargo test --locked --release --features metal --manifest-path host/app/Cargo.toml --bin mfp
cargo build --locked --release --features metal --manifest-path host/app/Cargo.toml
CARGO_TARGET_DIR="$D/checkpoint" cargo build --locked --release --manifest-path checkpoint/Cargo.toml
CARGO_TARGET_DIR="$D/audit" cargo build --locked --release --manifest-path audit/Cargo.toml
mkdir "$D/reader"
cp "$CARGO_TARGET_DIR/release/mfp" "$D/reader/mfp-web"
(cd "$D/reader" && python3 -I -B "$OLDPWD/tools/check_reader.py")
cd extension
node tools/build.mjs --check
node tools/build.mjs --web --check
node tools/build.mjs --output "$D/local"
node tools/build.mjs --web --output "$D/web"
MFP_UNPACKED="$D/local" node --test tests/*.test.mjs
MFP_UNPACKED="$D/web" node --test tests/web/*.test.mjs
```

## 组装专用包

快照目录应是已关闭、归本用户所有且权限为 0700 的 RC8 状态目录，含 `config.json` 和 `index.redb`，可另有 `web-receipts.jsonl`。所有登记件应已就绪且不可处置，没有待回查项。安装程序只读快照，复制出私有副本，把原登记根改为只读查询根，并从复制后的索引读出游标和件数写入 `expect.json`。`KIT` 须为尚不存在的绝对路径，安装后不能移动。

```sh
python3 -I -B launch/install.py --kit "$KIT" --state "$SNAPSHOT" --web "$D/web" \
  --host "$D/target/release/mfp" --checkpoint "$D/checkpoint/release/checkpoint"
"$KIT/Open.command" --check
```

`--check` 只做摘要、宿主和快照检查，不启动浏览器。去掉该参数时，`Open.command` 用 `.run/browser` 下的独立配置打开 Chrome，再按说明页加载 `extension`。

离线恢复审计在放有 0400 `index.redb` 的目录中运行，参数是期望值文件。期望值应来自独立的交接记录，例如：

```json
{"files":5,"contents":4,"edges":7,"cursor":10,"committed":5,"ready":5,"failed":0,"direct":6,"roots":["archive","extra"]}
```

`edges` 是目录中的内容边行数，`direct` 是由内容边展开后的文件关系数，`roots` 是允许出现的登记根名。

## 复建结果

2026-12-14 按上述命令复建，宿主单元测试 4 项、宿主拒绝路径 8 项、本地包测试 36 项和网页包测试 12 项均通过，`$D/web` 与已安装的 0.7.8 网页包逐字节相同。合成验证使用 FFmpeg 生成的测试视频、其字节副本、截帧和缩小图，以及一张彩条图，由 RC8 登记成两个根下的 5 件、4 个内容。安装后 `Open.command --check` 通过，改动 `expect.json` 后摘要检查和启动检查都拒绝。通过原生消息送入该视频前 6 秒的无声 VP8 片段，宿主返回 matched，有票的 partial 命中可重验和预览，错误库代返回 stale。恢复审计在正确期望值下写出 `clean.redb`，登记根、关系数或期望字段有误时拒绝且不写出文件。checkpoint 对相对路径返回拒绝。
