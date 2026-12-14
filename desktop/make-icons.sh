#!/bin/bash
# 用图标原图 desktop/assets/icon-source.png 生成 loveo 的各种图标：
#   desktop/assets/icon.png（1024，透明背景）、AppIcon.icns（macOS）、icon.ico（Windows），
#   Mac 菜单栏用的 MenuBarIcon.png / @2x，以及网页设置台用的 src/web/logo.png。
# 换图标：替换 icon-source.png 后重新跑一次（原图的圆角方块位置写在 desktop/macos/icon.swift 里）。
# 只需要在 macOS 上跑，结果提交进仓库即可。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ASSETS="$ROOT/desktop/assets"
TMP="$(mktemp -d)"
mkdir -p "$ASSETS"
swiftc -O -o "$TMP/icon" "$ROOT/desktop/macos/icon.swift" -framework AppKit
"$TMP/icon" "$ASSETS/icon-source.png" "$ASSETS/icon.png" "$ROOT/src/web/logo.png"
SET="$TMP/AppIcon.iconset"
mkdir -p "$SET"
for s in 16 32 128 256 512; do
  sips -z $s $s "$ASSETS/icon.png" --out "$SET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$ASSETS/icon.png" --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o "$ASSETS/AppIcon.icns"
# Mac 菜单栏里的小图标：同一张图（只有圆角方块本身，不带投影留白），18pt，另出一张 2 倍图给高清屏
sips -z 18 18 "$ROOT/src/web/logo.png" --out "$ASSETS/MenuBarIcon.png" >/dev/null
sips -z 36 36 "$ROOT/src/web/logo.png" --out "$ASSETS/MenuBarIcon@2x.png" >/dev/null
for s in 16 24 32 48 64 128 256; do sips -z $s $s "$ASSETS/icon.png" --out "$TMP/ico_$s.png" >/dev/null; done
node "$ROOT/desktop/png-to-ico.mjs" "$ASSETS/icon.ico" "$TMP"/ico_16.png "$TMP"/ico_24.png "$TMP"/ico_32.png "$TMP"/ico_48.png "$TMP"/ico_64.png "$TMP"/ico_128.png "$TMP"/ico_256.png
rm -rf "$TMP"
echo "图标已生成：$ASSETS"
