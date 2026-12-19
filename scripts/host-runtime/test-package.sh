#!/bin/sh
# Tests a runtime package in a clean BUILD_IMAGE container (glibc 2.28, no Node). package.sh starts the container.
# Usage (in the container): sh /src/scripts/host-runtime/test-package.sh <package .tar.gz>
set -eu

PACKAGE=${1:-}
[ -n "$PACKAGE" ] || {
    echo "Usage: sh scripts/host-runtime/test-package.sh <package .tar.gz>" >&2
    exit 2
}

# The image can come without tar and gzip.
if ! command -v tar > /dev/null 2>&1 || ! command -v gzip > /dev/null 2>&1; then
    dnf install -y --setopt=install_weak_deps=False tar gzip > /dev/null
fi

WORK=$(mktemp -d)
tar -xzf "$PACKAGE" -C "$WORK"
cd "$WORK"/shipwarden-runtime-*

echo "==> Checking the SHA-256 of each file"
./bin/node -e "
const { createHash } = require('crypto');
const { readFileSync } = require('fs');
const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
for (const [path, hash] of Object.entries(manifest.files)) {
    if (createHash('sha256').update(readFileSync(path)).digest('hex') !== hash) {
        console.error('The SHA-256 of ' + path + ' is not the value in manifest.json.');
        process.exit(1);
    }
}
if (manifest.nodeVersion !== process.versions.node) {
    console.error('manifest.json has Node ' + manifest.nodeVersion + ', but bin/node is ' + process.versions.node + '.');
    process.exit(1);
}
console.log(Object.keys(manifest.files).length + ' files are correct. Build ' + manifest.buildId + '.');
"

echo "==> Smoke test of node-pty"
./bin/node -e "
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

echo "==> Smoke test of swr"
STATUS=0
./bin/swr > /dev/null 2>&1 || STATUS=$?
if [ "$STATUS" -ne 2 ]; then
    echo "Error: swr without a command must exit with 2 (usage). It exited with $STATUS." >&2
    exit 1
fi
SOCKET="$WORK/test.sock"
# The daemon does not start without the token file. Make one in a temporary home folder, as an install does.
TEST_HOME="$WORK/home"
mkdir -p "$TEST_HOME/.shipwarden/host"
chmod 700 "$TEST_HOME/.shipwarden" "$TEST_HOME/.shipwarden/host"
(umask 077 && echo smoke-test-token > "$TEST_HOME/.shipwarden/host/token")
HOME="$TEST_HOME" ./bin/swr daemon "$SOCKET" > "$WORK/daemon.log" 2>&1 &
DAEMON=$!
TRIES=0
until [ -S "$SOCKET" ]; do
    TRIES=$((TRIES + 1))
    if [ "$TRIES" -gt 100 ] || ! kill -0 "$DAEMON" 2> /dev/null; then
        echo "Error: the daemon did not open its socket. Log:" >&2
        cat "$WORK/daemon.log" >&2
        exit 1
    fi
    sleep 0.1
done
kill "$DAEMON"
wait "$DAEMON" || true
echo "The daemon started and listened on $SOCKET."
echo "==> The package is correct."
