#!/bin/bash
# Verify the actual downloads, including the copy inside each disk image.
set -euo pipefail
: "${APPLE_TEAM_ID:?}"
directory=${1:?release directory}
version=$(node -p "require('./desktop/package.json').version")
work=$(mktemp -d)
mount="$work/mounted"
cleanup() {
  if [[ -d "$mount" ]]; then hdiutil detach "$mount" || return 1; fi
  rm -rf "$work"
}
trap cleanup EXIT

verify_identity() {
  codesign --verify --strict --verbose=2 "$1"
  local info
  info=$(codesign -dv --verbose=4 "$1" 2>&1)
  grep -F 'Authority=Developer ID Application:' <<< "$info"
  grep -Fx "TeamIdentifier=$APPLE_TEAM_ID" <<< "$info"
  grep '^Timestamp=' <<< "$info"
  if [[ "$1" != *.dmg ]]; then grep -E 'flags=.*runtime' <<< "$info"; fi
}

verify_app() {
  local app="$1"
  verify_identity "$app"
  codesign --verify --deep --strict "$app"
  [[ $(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist") == com.memosync.desktop ]]
  [[ $(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist") == "$version" ]]
  verify_identity "$app/Contents/Resources/runtime/bun"
  lipo "$app/Contents/MacOS/MemoSync" -verify_arch "$cpu"
  lipo "$app/Contents/Resources/runtime/bun" -verify_arch "$cpu"
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app"
}

case "${2:-both}" in
  both) architectures=(arm64 x64) ;;
  arm64|x64) architectures=("$2") ;;
  *) exit 2 ;;
esac
for arch in "${architectures[@]}"; do
  cpu=$arch
  if [[ $arch == x64 ]]; then cpu=x86_64; fi
  base="$directory/MemoSync-$version-macos-$arch"
  ditto -x -k "$base.zip" "$work/$arch"
  verify_app "$work/$arch/MemoSync.app"
  verify_identity "$base.dmg"
  xcrun stapler validate "$base.dmg"
  spctl --assess --type open --context context:primary-signature -vv "$base.dmg"
  hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$base.dmg"
  verify_app "$mount/MemoSync.app"
  hdiutil detach "$mount"
done
