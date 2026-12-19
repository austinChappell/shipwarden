#!/bin/sh
# Makes the runtime packages for SSH hosts and tests each package in Docker (docs/ssh-hosts-design.md, section 4).
# CI and the release use this script. It also works on a development Mac with Docker.
# Usage: npm run runtime:package -- [--version <version>] [--out <folder>] [x64] [arm64]
#   --version   the version in the package name and in manifest.json. Default: the version in package.json.
#   --out       the folder of the packages. Default: dist/host-runtime.
#   x64, arm64  the CPU types. Default: both.
# The script needs "npm ci" first. It keeps the Node downloads and pty.node in SHIPWARDEN_RUNTIME_CACHE
# (default: ~/.cache/shipwarden/host-runtime).
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/versions.sh"
ROOT=$(cd "$HERE/../.." && pwd)
cd "$ROOT"

VERSION=$(node -p "require('./package.json').version")
OUT=dist/host-runtime
ARCHES=
while [ $# -gt 0 ]; do
    case "$1" in
        --version)
            VERSION=$2
            shift 2
            ;;
        --out)
            OUT=$2
            shift 2
            ;;
        x64 | arm64)
            ARCHES="$ARCHES $1"
            shift
            ;;
        *)
            echo "Unknown argument: $1. Usage: npm run runtime:package -- [--version <version>] [--out <folder>] [x64] [arm64]" >&2
            exit 2
            ;;
    esac
done
ARCHES=${ARCHES:-x64 arm64}

if ! docker info > /dev/null 2>&1; then
    echo "Error: Docker is not running. Start Docker, and then run the script again. The build and the test of the packages need it." >&2
    exit 1
fi

# The files in the archive get the time of the last commit, so the same commit gives the same archive.
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2> /dev/null || echo 0)}
export SOURCE_DATE_EPOCH

echo "==> Building runtime.js"
npm run --silent build:runtime -- --logLevel warn

for ARCH in $ARCHES; do
    case "$ARCH" in
        x64) PLATFORM=linux/amd64 ;;
        arm64) PLATFORM=linux/arm64 ;;
    esac
    echo "==> linux-$ARCH: getting Node $NODE_VERSION"
    NODE_TARBALL=$(sh "$HERE/fetch-node.sh" "$ARCH" "$RUNTIME_CACHE/node")
    echo "==> linux-$ARCH: getting pty.node"
    PTY=$(sh "$HERE/pty.sh" "$ARCH")
    echo "==> linux-$ARCH: packing"
    node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$HERE/pack.mjs" --version "$VERSION" --arch "$ARCH" \
        --node "$NODE_TARBALL" --pty "$PTY" --runtime out/host-runtime/runtime.js --out "$OUT"
    PACKAGE="$OUT/shipwarden-runtime-$VERSION-linux-$ARCH.tar.gz"
    echo "==> linux-$ARCH: testing the package in $BUILD_IMAGE"
    docker run --rm --platform "$PLATFORM" \
        -v "$ROOT/scripts/host-runtime:/scripts:ro" \
        -v "$(cd "$(dirname "$PACKAGE")" && pwd):/packages:ro" \
        "$BUILD_IMAGE" sh /scripts/test-package.sh "/packages/$(basename "$PACKAGE")"
done
echo "==> The packages are in $OUT."
