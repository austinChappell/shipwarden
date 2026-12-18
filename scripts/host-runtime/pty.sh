#!/bin/sh
# Builds the linux pty.node of node-pty in Docker one time, and keeps it in ~/.cache/shipwarden/host-runtime/pty/.
# A development build (npm run dev) uses this addon for the runtime of SSH hosts. The download of the app gets the
# addon in the runtime package of the GitHub release instead.
# Usage: npm run runtime:pty -- [x64] [arm64]   (without an argument: both)
# The script prints the path of each pty.node. Set SHIPWARDEN_RUNTIME_CACHE to use another folder.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/versions.sh"
ROOT=$(cd "$HERE/../.." && pwd)

ARCHES=${*:-x64 arm64}
PTY_VERSION=$(node -p "require('$ROOT/node_modules/node-pty/package.json').version")

for ARCH in $ARCHES; do
    case "$ARCH" in
        x64) PLATFORM=linux/amd64 ;;
        arm64) PLATFORM=linux/arm64 ;;
        *)
            echo "Error: the CPU type must be x64 or arm64, not \"$ARCH\"." >&2
            exit 2
            ;;
    esac
    DEST="$RUNTIME_CACHE/pty/node-v$NODE_VERSION-node-pty-$PTY_VERSION-linux-$ARCH"
    if [ -f "$DEST/pty.node" ]; then
        echo "$DEST/pty.node"
        continue
    fi
    if ! docker info > /dev/null 2>&1; then
        echo "Error: Docker is not running. Start Docker, and then run the script again. The build of pty.node for linux-$ARCH needs it." >&2
        exit 1
    fi
    NODE_TARBALL=$(sh "$HERE/fetch-node.sh" "$ARCH" "$RUNTIME_CACHE/node")
    TMP="$RUNTIME_CACHE/pty/.building-$ARCH-$$"
    rm -rf "$TMP"
    mkdir -p "$TMP"
    echo "Building pty.node for linux-$ARCH in $BUILD_IMAGE. This takes a few minutes." >&2
    docker run --rm --platform "$PLATFORM" \
        -v "$ROOT:/src:ro" \
        -v "$(dirname "$NODE_TARBALL"):/node:ro" \
        -v "$TMP:/out" \
        "$BUILD_IMAGE" sh /src/scripts/host-runtime/build-pty.sh "/node/$(basename "$NODE_TARBALL")" /out >&2
    mkdir -p "$DEST"
    mv "$TMP/pty.node" "$DEST/pty.node"
    rm -rf "$TMP"
    echo "$DEST/pty.node"
done
