#!/bin/bash
# 打包 macOS 桌面版：dist/loveo.app（加 DMG=1 再出一个 .dmg）
#
#   desktop/macos/build.sh                      # 用本机的 node，打当前架构
#   NODE_BIN=/path/to/node ARCH=x86_64 DMG=1 desktop/macos/build.sh
#   PREVIEW=1 desktop/macos/build.sh            # 预览版：单独的名字、数据目录，用离线演示，可以和正式版一起开
#
# App 里自带一份 node 运行时，用户不需要装任何东西。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${OUT:-$ROOT/dist}"
ARCH="${ARCH:-$(uname -m)}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
VERSION="$(node -p "require('$ROOT/package.json').version")"
NAME="loveo"
[ "${PREVIEW:-0}" = "1" ] && NAME="loveo 液态玻璃预览"
APP="$OUT/$NAME.app"

echo "→ 打包 loveo ${VERSION}（${ARCH}）"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/app"

# 1. 原生外壳
swiftc -O -target "$ARCH-apple-macos12.0" -o "$APP/Contents/MacOS/loveo" "$ROOT/desktop/macos/main.swift" -framework Cocoa -framework WebKit -framework ServiceManagement -framework UserNotifications
sed "s/__VERSION__/$VERSION/g" "$ROOT/desktop/macos/Info.plist" > "$APP/Contents/Info.plist"
if [ "${PREVIEW:-0}" = "1" ]; then
  PB() { /usr/libexec/PlistBuddy -c "$1" "$APP/Contents/Info.plist"; }
  PB "Set :CFBundleIdentifier io.github.niannian.preview"
  PB "Set :CFBundleName $NAME"
  PB "Set :CFBundleDisplayName $NAME"
  PB "Add :LoveoPreview bool true"
fi
[ -f "$ROOT/desktop/assets/AppIcon.icns" ] || "$ROOT/desktop/make-icons.sh"
cp "$ROOT/desktop/assets/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp "$ROOT/desktop/assets/MenuBarIcon.png" "$ROOT/desktop/assets/MenuBarIcon@2x.png" "$APP/Contents/Resources/"

# 2. 程序本体
for item in bin src personas examples integrations package.json LICENSE README.md README.en.md; do
  cp -R "$ROOT/$item" "$APP/Contents/Resources/app/"
done
[ -d "$ROOT/node_modules" ] && cp -R "$ROOT/node_modules" "$APP/Contents/Resources/app/"

# 3. node 运行时（解开软链接，拷真正的文件）
NODE_REAL="$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")"
cp "$NODE_REAL" "$APP/Contents/Resources/node"
chmod +x "$APP/Contents/Resources/node"
NODE_ARCH="$(lipo -archs "$APP/Contents/Resources/node" 2>/dev/null || echo "?")"
case " $NODE_ARCH " in *" $ARCH "*) ;; *) echo "⚠️  内置的 node 是 ${NODE_ARCH}，和目标架构 $ARCH 不一致" >&2 ;; esac

# 4. 本地签名（没有开发者证书时用"临时签名"，自己的电脑上可以直接打开）
codesign --force --deep --sign "${SIGN_ID:--}" "$APP"

echo "✓ $APP"
if [ "${DMG:-0}" = "1" ]; then
  DMG_PATH="$OUT/loveo-$VERSION-mac-$ARCH.dmg"
  rm -f "$DMG_PATH"
  STAGE="$(mktemp -d)"
  cp -R "$APP" "$STAGE/"
  ln -s /Applications "$STAGE/Applications"
  # 明确给镜像大小：新版 macOS 上 hdiutil 自己估的偏小，会报 "No space left on device"
  SIZE_MB=$(( $(du -sm "$STAGE" | cut -f1) + 64 ))
  hdiutil create -volname "loveo" -srcfolder "$STAGE" -ov -format UDZO -size "${SIZE_MB}m" "$DMG_PATH" >/dev/null
  rm -rf "$STAGE"
  echo "✓ $DMG_PATH"
fi
