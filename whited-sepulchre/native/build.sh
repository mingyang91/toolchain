#!/bin/bash
# 编译 native/ 下的空间音频探针，装成一个应用包，并做本地临时签名。
#   ./build.sh            编出 build/WhitedSepulchreProbe.app；
#                         build/probe 是指向包内可执行文件的符号链接，终端里照旧用它
#   ./build.sh selftest   再编出并运行两组自检：WebSocket（50 项），状态帧与启动方式
#
# 只用到命令行工具里的 swiftc、codesign 和 macOS SDK，不需要完整 Xcode，也不需要签名证书。
set -euo pipefail
cd "$(dirname "$0")"

case "$(uname -m)" in
  arm64) TRIPLE=arm64-apple-macosx14.0 ;;
  x86_64) TRIPLE=x86_64-apple-macosx14.0 ;;
  *) echo "build.sh: 不认识的架构 $(uname -m)" >&2; exit 2 ;;
esac

APP_NAME=WhitedSepulchreProbe.app
APP=build/$APP_NAME
EXE_REL=$APP_NAME/Contents/MacOS/probe
# 签名用的标识符取自 Info.plist，两处不会写岔。
BUNDLE_ID=$(plutil -extract CFBundleIdentifier raw -o - Info.plist)
if [ "$(plutil -extract CFBundleExecutable raw -o - Info.plist)" != probe ]; then
  echo "build.sh: Info.plist 的 CFBundleExecutable 不是 probe，和包内可执行文件的名字对不上" >&2
  exit 1
fi

case "${1:-}" in
  ""|selftest) ;;
  *) echo "用法: ./build.sh [selftest]" >&2; exit 2 ;;
esac

mkdir -p build
FLAGS=(-O -target "$TRIPLE")

# 整个包先在旁边的临时目录里做好、验过签名，再换上去：中途失败不会留下半个包。
STAGE=$(mktemp -d build/.stage.XXXXXX)
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/$APP_NAME/Contents/MacOS"
cp Info.plist "$STAGE/$APP_NAME/Contents/Info.plist"

# Info.plist 除了放进包里，还嵌进 Mach-O：经 build/probe 这个链接启动时，
# Bundle.main 找不到包，读的是嵌进去的这一份，NSMotionUsageDescription 才不会缺。
# -sectcreate 是链接器参数，swiftc 不认识，必须每个 token 前加 -Xlinker。
swiftc "${FLAGS[@]}" -o "$STAGE/$EXE_REL" \
  main.swift websocket.swift hoststatus.swift authorize.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
  -framework AppKit -framework AVFoundation -framework CoreAudio -framework CoreMotion

# grep 不加 -q：加了它读到第一处匹配就退出，otool 再往已关的管道写就失败，
# pipefail 把整条管道算作失败，偶尔会误报成「没有这个段」。
if ! otool -l "$STAGE/$EXE_REL" | grep __info_plist >/dev/null; then
  echo "build.sh: 可执行文件里没有 __info_plist 段" >&2
  exit 1
fi

# 临时签名（ad-hoc）：不用证书，标识符固定。它的身份仍是这一份二进制的指纹，
# 源码一改指纹就变，系统里已有的「运动与健身」授权不保证还认它（见 README「签名」）。
codesign --force --sign - --identifier "$BUNDLE_ID" "$STAGE/$APP_NAME"
codesign --verify --strict "$STAGE/$APP_NAME"
signed_id=$(codesign -dv "$STAGE/$APP_NAME" 2>&1 | sed -n 's/^Identifier=//p')
if [ "$signed_id" != "$BUNDLE_ID" ]; then
  echo "build.sh: 签名里的标识符是「${signed_id}」，应为「${BUNDLE_ID}」" >&2
  exit 1
fi

# 换上去：旧包先挪进临时目录（退出时一并删掉），新包再改名到位。两步都是同一卷上的改名，
# 没有「旧包删到一半」的状态；目标位置空着时 mv 也不会把新包放进旧包里面。
if [ -e "$APP" ]; then
  mv "$APP" "$STAGE/old.app"
fi
mv "$STAGE/$APP_NAME" "$APP"
# build/probe 以前是可执行文件本身，现在是链接。先在旁边建好再改名过去，入口不会有缺失的一刻。
ln -s "$EXE_REL" "$STAGE/probe"
mv -f "$STAGE/probe" build/probe
echo "built ${APP}（${TRIPLE}，临时签名，标识符 ${BUNDLE_ID}）"
echo "      build/probe -> $EXE_REL"

if [ "${1:-}" = selftest ]; then
  swiftc "${FLAGS[@]}" -o build/ws-selftest websocket.swift tests/ws-selftest/main.swift
  ./build/ws-selftest
  swiftc "${FLAGS[@]}" -o build/status-selftest hoststatus.swift tests/status-selftest/main.swift
  # 第一个参数是 Chrome 会拉起的那个路径，第二个是终端里用的链接；两条路都跑。
  ./build/status-selftest "$APP/Contents/MacOS/probe" build/probe
fi
