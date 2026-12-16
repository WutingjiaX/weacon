#!/bin/bash
# Stage only the target architecture. The package hash covers node and npm.
set -euo pipefail
cd "$(dirname "$0")"
target=${1:?provide an empty runtime destination}
[[ "$target" = /* ]] || target="$PWD/$target"
arch=${2:-$(uname -m)}
case "$arch" in
  arm64) sha=eb02f7fab96d3d67de40c5ec8566096fcb4c2026728787683ae5a97eb612b941 ;;
  x86_64|x64) arch=x64; sha=6fb20fceacbb157c2f95825b80df4a454a0f6d81cdcd7bb81eeae9147e0e76ec ;;
  *) echo "Unsupported architecture $arch" >&2; exit 1 ;;
esac
version=v24.18.1
name="node-$version-darwin-$arch"
cache="${WEACON_NODE_CACHE:-$PWD/build/cache}"
mkdir -p "$cache"
if ! [ -f "$cache/$name.tar.gz" ]; then
  file=$(mktemp "$cache/$name.XXXXXX")
  trap 'rm -f "$file"' EXIT
  curl --fail --location --proto '=https' --retry 3 "https://nodejs.org/dist/$version/$name.tar.gz" > "$file"
  echo "$sha  $file" | shasum -a 256 -c -
  mv "$file" "$cache/$name.tar.gz"
fi
echo "$sha  $cache/$name.tar.gz" | shasum -a 256 -c -
mkdir "$target"
mkdir -p "$target/cli/node_modules"
tar -xzf "$cache/$name.tar.gz" -C "$target" --strip-components 1 \
  "$name/bin/node" "$name/lib/node_modules/npm" "$name/LICENSE"
ln -s ../lib/node_modules/npm/bin/npm-cli.js "$target/bin/npm"
ln -s ../lib/node_modules/npm/bin/npx-cli.js "$target/bin/npx"
cp runtime/*.mjs "$target/"
cp -R ../weacon-cli/dist ../weacon-cli/runtime ../weacon-cli/package.json "$target/cli/"
cp -RL ../weacon-cli/node_modules/commander "$target/cli/node_modules/"
test -x "$target/bin/node" && test -x "$target/bin/npm"
test -f "$target/cli/dist/cli.js"
(
  cd ..
  pnpm --filter @weacon/weacon-agent deploy --prod --legacy "$target/agent"
  # pnpm's hoisted self-reference points at the checkout. Keep the runtime
  # portable and reject any other links that escape the application bundle.
  modules="$target/agent/node_modules"
  rm -f "$modules/.pnpm/node_modules/@weacon/weacon-agent" "$modules/.modules.yaml" "$modules/.package-map.json"
  node --input-type=module - "$target" <<'CHECK'
import { realpathSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
const root = realpathSync(process.argv[2]);
for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isSymbolicLink()) continue;
  const path = join(entry.parentPath, entry.name);
  if (!realpathSync(path).startsWith(root + sep)) throw new Error('External runtime symlink: ' + path);
}
CHECK
)
# Private, self-contained runtime. No executable package is fetched on first launch.
chmod +x "$target/agent/dist/cli.js" "$target/cli/dist/cli.js"
chmod +x "$target/agent/node_modules/node-pty/prebuilds/darwin-$arch/spawn-helper"
ln -s ../agent/dist/cli.js "$target/bin/weacon-agent"
ln -s ../cli/dist/cli.js "$target/bin/weacon-cli"
PATH="$target/bin:$PATH" "$target/bin/weacon-agent" --help >/dev/null
