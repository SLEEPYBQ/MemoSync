#!/bin/bash
# Run after the same revision's native Apple silicon desktop build.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -m) == arm64 && $(uname) == Darwin ]]
node demo/prepare.mjs
cd artifacts/research-demo
identity=$(security find-identity -v -p codesigning | awk '/Developer ID Application:.*J3N7QS72M5/ {print $2;exit}')
[[ "$identity" =~ ^[0-9A-F]{40}$ ]]
app="release/mac-arm64/MemoSync Demo.app"
zip="release/MemoSync-Demo-$(node -p 'require("./package.json").version')-macos-arm64.zip"
node node_modules/electron-builder/out/cli/cli.js --arm64 --publish never --mac dir -c.mac.identity="$identity" -c.mac.hardenedRuntime=true -c.mac.notarize=false -c.forceCodeSigning=true
codesign --verify --strict --deep "$app"
ditto -c -k --sequesterRsrc --keepParent "$app" review.zip
xcrun notarytool submit review.zip -p "${APPLE_KEYCHAIN_PROFILE:-Firefly}" --no-wait --output-format json > submission.json
xcrun notarytool wait "$(jq -er .id submission.json)" -p "${APPLE_KEYCHAIN_PROFILE:-Firefly}" --timeout 120m --output-format json > review.json
jq -e '.status=="Accepted"' review.json
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl -a -t exec -vv "$app"
ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
