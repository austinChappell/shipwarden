// Writes the update manifest of a release: the version, the name, size and SHA-256 of the zip, and the name, size,
// SHA-256 and build ID of each runtime package for SSH hosts.
// Usage: node scripts/update-manifest.mjs <version> <zip file> <output file> [runtime package ...]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseManifest, RUNTIME_PLATFORMS } from '../src/shared/updates.ts';

const [version, zip, output, ...packages] = process.argv.slice(2);
if (!version || !zip || !output) {
    console.error('Usage: node scripts/update-manifest.mjs <version> <zip file> <output file> [runtime package ...]');
    process.exit(2);
}

function sha256(file) {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const manifest = {
    version,
    zip: { name: basename(zip), sha256: sha256(zip), size: statSync(zip).size }
};

if (packages.length > 0) {
    manifest.runtime = {};
    for (const file of packages) {
        const name = basename(file);
        const platform = RUNTIME_PLATFORMS.find(value => name === `shipwarden-runtime-${version}-${value}.tar.gz`);
        if (!platform) {
            console.error(`${name} is not the name of a runtime package of version ${version}.`);
            process.exit(1);
        }
        const packageManifest = JSON.parse(execFileSync('tar', ['-xzOf', file, `${name.slice(0, -'.tar.gz'.length)}/manifest.json`], { encoding: 'utf8' }));
        if (packageManifest.version !== version || packageManifest.platform !== platform) {
            console.error(`${name} has the version ${packageManifest.version} and the platform ${packageManifest.platform} in its manifest.json.`);
            process.exit(1);
        }
        manifest.runtime[platform] = { name, sha256: sha256(file), size: statSync(file).size, buildId: packageManifest.buildId };
    }
}

// parseManifest leaves out a runtime package that is not valid. Here, such a package stops the release.
const parsed = parseManifest(manifest);
if (!parsed || Object.keys(parsed.runtime ?? {}).length !== Object.keys(manifest.runtime ?? {}).length) {
    console.error(`The manifest is not valid: ${JSON.stringify(manifest)}`);
    process.exit(1);
}
writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Update manifest: ${manifest.zip.name}, ${manifest.zip.size} bytes, sha256 ${manifest.zip.sha256}.`);
for (const [platform, asset] of Object.entries(manifest.runtime ?? {})) {
    console.log(`Runtime ${platform}: ${asset.name}, ${asset.size} bytes, sha256 ${asset.sha256}, build ${asset.buildId}.`);
}
