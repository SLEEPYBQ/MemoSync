#!/bin/bash
# Run only on a disposable GitHub-hosted Mac, after preparing the native runtime.
set -euo pipefail
: "${MAC_CERTIFICATE_P12:?}" "${MAC_CERTIFICATE_PASSWORD:?}" "${APPLE_ID:?}" "${APPLE_APP_SPECIFIC_PASSWORD:?}"
: "${RUNNER_TEMP:?}" "${APPLE_TEAM_ID:?}" "${MEMOSYNC_TARGET_ARCH:?}"
[[ "$GITHUB_REF" == refs/heads/main && "$RUNNER_OS" == macOS ]]
cd "$(dirname "$0")"

# Keep the identity and notary profile out of the login keychain and build output.
work=$(mktemp -d "$RUNNER_TEMP/memosync-sign.XXXXXXXX")
export APPLE_KEYCHAIN="$work/release.keychain-db" APPLE_KEYCHAIN_PROFILE=MemoSync
cleanup() {
  security delete-keychain "$APPLE_KEYCHAIN" || true
  rm -rf "$work"
}
trap cleanup EXIT
pass=$(openssl rand -hex 32)
security create-keychain -p "$pass" "$APPLE_KEYCHAIN"
security set-keychain-settings -lut 7200 "$APPLE_KEYCHAIN"
security unlock-keychain -p "$pass" "$APPLE_KEYCHAIN"
security list-keychains -d user -s "$APPLE_KEYCHAIN" "$HOME/Library/Keychains/login.keychain-db"
(umask 077; printf '%s' "$MAC_CERTIFICATE_P12" | base64 -D > "$work/identity.p12")
security import "$work/identity.p12" -k "$APPLE_KEYCHAIN" -P "$MAC_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
rm "$work/identity.p12"
unset MAC_CERTIFICATE_P12 MAC_CERTIFICATE_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" "$APPLE_KEYCHAIN" >/dev/null
unset pass
# The exported identity can omit Apple's intermediate certificate.
curl --fail --silent --show-error --retry 3 https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer -o "$work/issuer.cer"
echo "f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a  $work/issuer.cer" | shasum -a 256 -c -
if ! security find-certificate -a -Z "$APPLE_KEYCHAIN" | grep -qi f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a; then
  security import "$work/issuer.cer" -k "$APPLE_KEYCHAIN"
fi
identity=$(security find-identity -v -p codesigning "$APPLE_KEYCHAIN" | awk -v team="($APPLE_TEAM_ID)" '/Developer ID Application:/ && index($0,team) {print $2}')
[[ "$identity" =~ ^[A-F0-9]{40}$ ]] || { echo "Expected one valid Developer ID Application identity"; exit 1; }

xcrun notarytool store-credentials "$APPLE_KEYCHAIN_PROFILE" --keychain "$APPLE_KEYCHAIN" \
  --apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID" --validate
unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD

# electron-builder notarizes and staples the app before creating either archive.
node node_modules/electron-builder/out/cli/cli.js --mac "--$MEMOSYNC_TARGET_ARCH" --publish never \
  -c.mac.identity="$identity" -c.mac.hardenedRuntime=true -c.mac.notarize=true -c.forceCodeSigning=true
base="release/MemoSync-$(node -p "require('./package.json').version")-macos-$MEMOSYNC_TARGET_ARCH"
codesign --force --timestamp --sign "$identity" "$base.dmg"
xcrun notarytool submit "$base.dmg" --keychain "$APPLE_KEYCHAIN" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" \
  --wait --output-format json | tee "$work/result.json"
jq -e '.status == "Accepted"' "$work/result.json"
for delay in 0 15 30; do
  sleep "$delay"
  if xcrun stapler staple "$base.dmg"; then break; fi
done
xcrun stapler validate "$base.dmg"
