#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ "$(uname)" != Darwin ]]; then
  echo 'Weacon.app requires macOS with Swift 6 and Xcode command line tools.' >&2
  exit 1
fi
if [[ "${WEACON_DESKTOP_URL:-}" != https://* ]]; then
  echo 'Set WEACON_DESKTOP_URL to the public HTTPS URL of your Weacon installation.' >&2
  exit 1
fi
umask 022
root="$PWD"
mkdir -p build
work=$(mktemp -d "$root/build/stage.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
app="$work/Weacon.app"
resources="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$resources"
(
  cd ..
  pnpm run build:agent
  pnpm --filter @weacon/weacon-mac check
  pnpm --filter @weacon/weacon-mac build
)
if [[ "$(xcode-select -p)" == /Library/Developer/CommandLineTools ]] &&
   ! xcrun --find xctest >/dev/null 2>&1 &&
   [[ ! -d /Library/Developer/CommandLineTools/Library/Developer/Frameworks/XCTest.framework ]] &&
   ! printf 'import XCTest\n' | swiftc -typecheck - >/dev/null 2>&1; then
  echo 'WARNING: Command Line Tools lack XCTest. XCTest suite NOT run. Running isolated macOS smoke tests.' >&2
  swift run --package-path native -c release WeaconMacSmoke "$root/dist/index.html"
else
  swift test --package-path native
fi
swift build --package-path native -c release --product WeaconMac
bin=$(swift build --package-path native -c release --show-bin-path)
cp "$bin/WeaconMac" "$app/Contents/MacOS/"
# SwiftTerm resolves its Metal resources relative to Bundle.main.resourceURL.
cp -R "$bin/SwiftTerm_SwiftTerm.bundle" "$resources/"
cp Info.plist "$app/Contents/"
plist="$app/Contents/Info.plist"
if [[ -n "${WEACON_DESKTOP_URL:-}" ]]; then
  plutil -replace WeaconURL -string "$WEACON_DESKTOP_URL" "$plist"
fi
if [[ -n "${WEACON_DESKTOP_COOKIE_NAME:-}" ]]; then
  plutil -replace WeaconCookieName -string "$WEACON_DESKTOP_COOKIE_NAME" "$plist"
fi
plutil -lint "$plist"
cp -R dist "$resources/shell"
bash stage-runtime.sh "$resources/runtime"
icons="$work/Weacon.iconset"
mkdir "$icons"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" ../platform/public/weacon-logo-mark.png --out "$icons/icon_${size}x${size}.png" >/dev/null
  sips -z $((size*2)) $((size*2)) ../platform/public/weacon-logo-mark.png --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$resources/Weacon.icns"
# Local development signature. Distribution signing and notarization are separate.
codesign --force --sign - "$app"
codesign --verify --strict "$app"
"$resources/runtime/bin/node" "$resources/runtime/cli/dist/cli.js" start --help >/dev/null
test -s "$resources/shell/index.html"
test -s "$resources/shell/weacon.png"
test -n "$(find "$resources/SwiftTerm_SwiftTerm.bundle" \( -name '*.metal' -o -name '*.metallib' \) -print)"
if [[ -e build/Weacon.app ]]; then mv build/Weacon.app "$work/previous.app"; fi
mv "$app" build/Weacon.app
echo "$root/build/Weacon.app"
