// Makes the runtime package for SSH hosts: shipwarden-runtime-<version>-linux-<arch>.tar.gz (docs/ssh-hosts-design.md,
// section 4). package.sh runs this script.
// Usage: node scripts/host-runtime/pack.mjs --version <version> --arch <x64|arm64> --node <node .tar.gz>
//          --pty <pty.node> --runtime <runtime.js> --out <folder>
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { isRuntimeArch, packRuntimePackage, runtimePackageName, sha256, SWR_SCRIPT } from '../../src/main/host-runtime/package.ts';
import { REMOTE_PROTOCOL } from '../../src/main/host-runtime/protocol.ts';

const root = new URL('../..', import.meta.url).pathname;
const usage =
    'Usage: node scripts/host-runtime/pack.mjs --version <version> --arch <x64|arm64> --node <node .tar.gz> --pty <pty.node> --runtime <runtime.js> --out <folder>';

const { values } = parseArgs({
    options: {
        version: { type: 'string' },
        arch: { type: 'string' },
        node: { type: 'string' },
        pty: { type: 'string' },
        runtime: { type: 'string' },
        out: { type: 'string' }
    }
});
const { version, arch, node, pty, runtime, out } = values;
if (!version || !arch || !node || !pty || !runtime || !out) {
    console.error(usage);
    process.exit(2);
}
if (!isRuntimeArch(arch)) {
    console.error(`The CPU type must be x64 or arm64, not "${arch}".`);
    process.exit(2);
}

const nodeVersion = /^NODE_VERSION=(\S+)$/m.exec(readFileSync(join(root, 'scripts/host-runtime/versions.sh'), 'utf8'))?.[1];
if (!nodeVersion) {
    console.error('scripts/host-runtime/versions.sh has no NODE_VERSION.');
    process.exit(1);
}

// Get bin/node and the license of Node from the Node archive.
const nodeFolder = `node-v${nodeVersion}-linux-${arch}`;
const work = mkdtempSync(join(tmpdir(), 'shipwarden-pack-'));
try {
    execFileSync('tar', ['-xzf', node, '-C', work, `${nodeFolder}/bin/node`, `${nodeFolder}/LICENSE`]);
    const nodeBinary = readFileSync(join(work, nodeFolder, 'bin/node'));
    const nodeLicense = readFileSync(join(work, nodeFolder, 'LICENSE'));

    /** The files of the package. The key is the path in the package folder. */
    const files = new Map();
    files.set('bin/node', { data: nodeBinary, mode: 0o755 });
    files.set('bin/swr', { data: Buffer.from(SWR_SCRIPT), mode: 0o755 });
    files.set('runtime.js', { data: readFileSync(runtime), mode: 0o644 });
    files.set('licenses/node.txt', { data: nodeLicense, mode: 0o644 });

    // node-pty: package.json, the license, and the JavaScript of lib/ without the tests and the source maps.
    const ptyRoot = join(root, 'node_modules/node-pty');
    files.set('node_modules/node-pty/package.json', { data: readFileSync(join(ptyRoot, 'package.json')), mode: 0o644 });
    files.set('node_modules/node-pty/LICENSE', { data: readFileSync(join(ptyRoot, 'LICENSE')), mode: 0o644 });
    for (const path of listFiles(join(ptyRoot, 'lib'))) {
        if (!path.endsWith('.js') || path.endsWith('.test.js')) continue;
        const inPackage = `node_modules/node-pty/lib/${relative(join(ptyRoot, 'lib'), path).split(sep).join('/')}`;
        files.set(inPackage, { data: readFileSync(path), mode: 0o644 });
    }
    files.set('node_modules/node-pty/build/Release/pty.node', { data: readFileSync(pty), mode: 0o755 });

    const mtime = Number(process.env.SOURCE_DATE_EPOCH) || 0;
    const { archive, manifest } = packRuntimePackage({ version, arch, nodeVersion, protocol: REMOTE_PROTOCOL, files, mtime });
    const name = runtimePackageName(version, arch);
    mkdirSync(out, { recursive: true });
    const target = join(out, `${name}.tar.gz`);
    writeFileSync(target, archive);
    console.log(`${target}: ${statSync(target).size} bytes, sha256 ${sha256(archive)}, build ${manifest.buildId}.`);
} finally {
    rmSync(work, { recursive: true, force: true });
}

/** Returns the paths of all files in a folder and its subfolders. */
function listFiles(folder) {
    return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
        const path = join(folder, entry.name);
        return entry.isDirectory() ? listFiles(path) : entry.isFile() ? [path] : [];
    });
}
