#!/bin/sh
# Builds the linux pty.node of node-pty and runs a smoke test. The script runs in the BUILD_IMAGE container of
# versions.sh (AlmaLinux 8, glibc 2.28). pty.sh and package.sh start the container.
# Usage (in the container): sh /src/scripts/host-runtime/build-pty.sh <node .tar.gz> <output folder>
# /src is the repository, after "npm ci". The script does not change it.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/versions.sh"
SRC=$(cd "$HERE/../.." && pwd)

NODE_TARBALL=${1:-}
OUT=${2:-}
if [ -z "$NODE_TARBALL" ] || [ -z "$OUT" ]; then
    echo "Usage: sh scripts/host-runtime/build-pty.sh <node .tar.gz> <output folder>" >&2
    exit 2
fi

echo "==> Installing the compiler"
# Node 24 headers need C++20, so the build uses GCC 13 of gcc-toolset. It links to the glibc 2.28 of the system.
dnf install -y --setopt=install_weak_deps=False gcc-toolset-13-gcc-c++ make python3.11 tar gzip > /dev/null
. /opt/rh/gcc-toolset-13/enable
export PYTHON=python3.11

echo "==> Installing Node $NODE_VERSION"
mkdir -p /opt/node
tar -xzf "$NODE_TARBALL" -C /opt/node --strip-components 1
export PATH="/opt/node/bin:$PATH"
[ "$(node -p process.versions.node)" = "$NODE_VERSION" ] || {
    echo "Error: the Node in $NODE_TARBALL is not $NODE_VERSION." >&2
    exit 1
}

echo "==> Building pty.node"
# Copy node-pty and the headers of node-addon-api, so the build does not write into the repository.
BUILD=/tmp/pty-build
mkdir -p "$BUILD/node_modules"
cp -R "$SRC/node_modules/node-pty" "$SRC/node_modules/node-addon-api" "$BUILD/node_modules/"
rm -rf "$BUILD/node_modules/node-pty/build"
cd "$BUILD/node_modules/node-pty"
node /opt/node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --target="$NODE_VERSION" --jobs=max
cd "$BUILD"

echo "==> Smoke test"
node -e "
const pty = require('node-pty');
const child = pty.spawn('sh', ['-c', 'echo ok']);
let output = '';
child.onData(data => { output += data; });
child.onExit(({ exitCode }) => {
    if (exitCode !== 0 || !output.includes('ok')) {
        console.error('The smoke test failed. Exit code: ' + exitCode + '. Output: ' + JSON.stringify(output));
        process.exit(1);
    }
    console.log('node-pty works: ' + output.trim());
});
"

mkdir -p "$OUT"
cp node_modules/node-pty/build/Release/pty.node "$OUT/pty.node"
echo "==> Built $OUT/pty.node"
