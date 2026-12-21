#!/bin/bash
# Run only on a disposable GitHub-hosted Mac, after preparing the native runtime.
set -euo pipefail
: "${APPLE_ID:?}" "${APPLE_APP_SPECIFIC_PASSWORD:?}"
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
security set-keychain-settings -lut 21600 "$APPLE_KEYCHAIN"
security unlock-keychain -p "$pass" "$APPLE_KEYCHAIN"
# Stapling an approved DMG only needs the notary profile.
if [[ "$1" != finish ]]; then
  : "${MAC_CERTIFICATE_P12:?}" "${MAC_CERTIFICATE_PASSWORD:?}"
  security list-keychains -d user -s "$APPLE_KEYCHAIN" "$HOME/Library/Keychains/login.keychain-db"
  (umask 077; printf '%s' "$MAC_CERTIFICATE_P12" | base64 -D > "$work/identity.p12")
  security import "$work/identity.p12" -k "$APPLE_KEYCHAIN" -P "$MAC_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
  rm "$work/identity.p12"
  unset MAC_CERTIFICATE_P12 MAC_CERTIFICATE_PASSWORD
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" "$APPLE_KEYCHAIN" >/dev/null
  # The exported identity can omit Apple's intermediate certificate.
  curl --fail --silent --show-error --retry 3 https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer -o "$work/issuer.cer"
  echo "f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a  $work/issuer.cer" | shasum -a 256 -c -
  if ! security find-certificate -a -Z "$APPLE_KEYCHAIN" | grep -qi f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a; then
    security import "$work/issuer.cer" -k "$APPLE_KEYCHAIN"
  fi
  identity=$(security find-identity -v -p codesigning "$APPLE_KEYCHAIN" | awk -v team="($APPLE_TEAM_ID)" '/Developer ID Application:/ && index($0,team) {print $2}')
  [[ "$identity" =~ ^[A-F0-9]{40}$ ]] || { echo "Expected one valid Developer ID Application identity"; exit 1; }
fi
unset pass

xcrun notarytool store-credentials "$APPLE_KEYCHAIN_PROFILE" --keychain "$APPLE_KEYCHAIN" \
  --apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID" --validate
unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD

# Apple can continue reviewing long after the runner exits. Keep the submitted
# bytes and the corresponding ID together across attempts of this workflow run.
state=build/notary
mkdir -p "$state" release
builder=(node node_modules/electron-builder/out/cli/cli.js "--$MEMOSYNC_TARGET_ARCH" --publish never --mac)
auth=(--keychain "$APPLE_KEYCHAIN" --keychain-profile "$APPLE_KEYCHAIN_PROFILE")
name="MemoSync-$(node -p "require('./package.json').version")-macos-$MEMOSYNC_TARGET_ARCH"
dir=release/mac
if [[ $MEMOSYNC_TARGET_ARCH == arm64 ]]; then dir=release/mac-arm64; fi
app="$dir/MemoSync.app"

# A network timeout while polling does not cancel Apple's submission.
# Reconnect to the same ID without extending the overall wait budget.
wait_for_review() {
  local id=$1 deadline=$((SECONDS + 135 * 60)) remaining delay
  for delay in 0 15 30 60 120; do
    if (( SECONDS + delay >= deadline )); then break; fi
    sleep "$delay"
    remaining=$((deadline - SECONDS))
    if (( remaining <= 0 )); then break; fi
    if xcrun notarytool wait "$id" "${auth[@]}" --output-format json --timeout "${remaining}s" > "$work/result.json"; then
      cat "$work/result.json"
      return 0
    fi
    # Never retry a terminal decision. The caller still requires Accepted.
    if jq -se '.[0].status == "Invalid" or .[0].status == "Rejected"' "$work/result.json" >/dev/null; then
      return 0
    fi
    echo "Could not retrieve the final Apple status for $id" >&2
  done
  return 1
}

submit() {
  local file=$1 receipt=$2
  xcrun notarytool submit "$file" "${auth[@]}" --no-wait --output-format json > "$work/submit.json"
  jq -er '.id' "$work/submit.json" > "$receipt"
  echo "Submitted $file ($(cat "$receipt"))"
}

staple() {
  local target=$1 receipt=$2 id delay
  id=$(cat "$receipt")
  echo "Waiting for Apple to review $target ($id)"
  wait_for_review "$id"
  if ! jq -se 'length == 1 and .[0].status == "Accepted"' "$work/result.json"; then
    xcrun notarytool log "$id" "${auth[@]}" || true
    exit 1
  fi
  for delay in 0 15 30; do
    sleep "$delay"
    if xcrun stapler staple "$target"; then break; fi
  done
  xcrun stapler validate "$target"
}

# GitHub saves the exact signed bytes and receipt between phases, while the
# runner is still connected. The final release never uses a pending archive.
case "${1:?missing signing phase}" in
  submit-app)
    "${builder[@]}" dir -c.mac.identity="$identity" -c.mac.hardenedRuntime=true -c.mac.notarize=false -c.forceCodeSigning=true
    codesign --verify --deep --strict "$app"
    ditto -c -k --sequesterRsrc --keepParent "$app" "$state/application.zip"
    submit "$state/application.zip" "$state/app.id"
    ;;
  submit-dmg)
    if [[ ! -d "$app" ]]; then ditto -x -k "$state/application.zip" "$dir"; fi
    codesign --verify --deep --strict "$app"
    staple "$app" "$state/app.id"
    "${builder[@]}" --prepackaged "$PWD/$app"
    codesign --force --timestamp --sign "$identity" "release/$name.dmg"
    cp "release/$name.zip" "release/$name.dmg" "$state/"
    submit "$state/$name.dmg" "$state/dmg.id"
    ;;
  finish)
    # Restore the stapled app for the native launch test on a fresh runner.
    if [[ ! -d "$app" ]]; then ditto -x -k "$state/$name.zip" "$dir"; fi
    cp "$state/$name.zip" "$state/$name.dmg" release/
    staple "release/$name.dmg" "$state/dmg.id"
    ;;
  *) echo "Unknown signing phase" >&2; exit 1 ;;
esac
