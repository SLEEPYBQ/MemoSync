#!/bin/bash
# Native macOS packaging with the local login keychain. Never publishes.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -s) == Darwin && -z ${GITHUB_ACTIONS:-} ]]
export APPLE_TEAM_ID=${APPLE_TEAM_ID:-J3N7QS72M5}
export MEMOSYNC_TARGET_ARCH=$(node -p 'process.arch')
export CSC_IDENTITY_AUTO_DISCOVERY=false
required=$(node -p 'require("./package.json").packageManager.split("@")[1]')
bundled=/Applications/MemoSync.app/Contents/Resources/runtime/bun
if [[ $(bun --version) != "$required" && -x "$bundled" && $("$bundled" --version) == "$required" ]]; then
  export PATH="$(dirname "$bundled"):$PATH"
fi
[[ $(bun --version) == "$required" ]] || { echo "Install Bun $required to package this release" >&2; exit 1; }
auth=(--keychain-profile "${APPLE_KEYCHAIN_PROFILE:-Firefly}")
identity=$(security find-identity -v -p codesigning | awk -v team="($APPLE_TEAM_ID)" '/Developer ID Application:/ && index($0,team) {print $2}')
[[ "$identity" =~ ^[A-F0-9]{40}$ ]] || { echo 'Expected one valid Developer ID identity' >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
version=$(node -p "require('./desktop/package.json').version")
[[ "$version" == "$(node -p "require('./package.json').version")" ]]
changes=$(git status --porcelain --untracked-files=normal)
[[ -z "$changes" ]] || { echo 'Commit release changes before packaging.' >&2; exit 1; }
state="$PWD/artifacts/mac-notary/$(git rev-parse HEAD)-$MEMOSYNC_TARGET_ARCH"
mkdir -p "$state"
xcrun notarytool history "${auth[@]}" --output-format json >/dev/null
restore_dir="$work/restored"
phase() ( cd desktop; source ./mac-phases.sh "$1" )
if [[ ! -s "$state/app.id" ]]; then
  bun run desktop/prepare.ts
  phase submit-app
fi
if [[ ! -s "$state/dmg.id" ]]; then
  phase submit-dmg
fi
phase finish
bash desktop/verify-mac.sh desktop/release "$MEMOSYNC_TARGET_ARCH"
echo "Verified MemoSync $version for $MEMOSYNC_TARGET_ARCH in desktop/release/"
