# Shared by sign-mac.sh and package-local-mac.sh from the desktop directory.
# Apple can continue reviewing long after the runner exits. Keep the submitted
# bytes and the corresponding ID together across attempts of this workflow run.
: "${state:?}"
mkdir -p "$state" release
builder=(node node_modules/electron-builder/out/cli/cli.js "--$MEMOSYNC_TARGET_ARCH" --publish never --mac)
name="MemoSync-$(node -p "require('./package.json').version")-macos-$MEMOSYNC_TARGET_ARCH"
dir=release/mac
if [[ $MEMOSYNC_TARGET_ARCH == arm64 ]]; then dir=release/mac-arm64; fi
if [[ "$1" != submit-app && -n ${restore_dir:-} ]]; then dir="$restore_dir"; fi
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
    "${builder[@]}" --prepackaged "$(cd "$dir" && pwd)/MemoSync.app"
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
