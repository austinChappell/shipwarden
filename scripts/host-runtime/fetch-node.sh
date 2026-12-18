#!/bin/sh
# Downloads the Node of the runtime package for linux-<arch> and checks its SHA-256 against versions.sh.
# A file that is already in the folder and has the correct SHA-256 is not downloaded again.
# Usage: sh scripts/host-runtime/fetch-node.sh <x64|arm64> <folder>
# The script prints the path of the .tar.gz file.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/versions.sh"

ARCH=${1:-}
DEST=${2:-}
case "$ARCH" in
    x64) EXPECTED=$NODE_SHA256_X64 ;;
    arm64) EXPECTED=$NODE_SHA256_ARM64 ;;
    *)
        echo "Usage: sh scripts/host-runtime/fetch-node.sh <x64|arm64> <folder>" >&2
        exit 2
        ;;
esac
[ -n "$DEST" ] || {
    echo "Usage: sh scripts/host-runtime/fetch-node.sh <x64|arm64> <folder>" >&2
    exit 2
}

sha256_of() {
    if command -v sha256sum > /dev/null 2>&1; then
        sha256sum "$1" | cut -d ' ' -f 1
    else
        shasum -a 256 "$1" | cut -d ' ' -f 1
    fi
}

NAME="node-v$NODE_VERSION-linux-$ARCH.tar.gz"
FILE="$DEST/$NAME"
mkdir -p "$DEST"
if [ -f "$FILE" ] && [ "$(sha256_of "$FILE")" = "$EXPECTED" ]; then
    echo "$FILE"
    exit 0
fi

echo "Downloading $NAME." >&2
curl --fail --silent --show-error --location --retry 3 --output "$FILE.part" "https://nodejs.org/dist/v$NODE_VERSION/$NAME"
ACTUAL=$(sha256_of "$FILE.part")
if [ "$ACTUAL" != "$EXPECTED" ]; then
    rm -f "$FILE.part"
    echo "Error: the SHA-256 of $NAME is $ACTUAL. versions.sh expects $EXPECTED." >&2
    exit 1
fi
mv "$FILE.part" "$FILE"
echo "$FILE"
