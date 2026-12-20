import { readdir, readFile } from 'fs/promises';
import { join, resolve } from 'path';
import { readRuntimePackage, type RuntimeArch, type RuntimePackage } from '../../src/main/host-runtime/package';

/** The folder of the runtime packages: SHIPWARDEN_RUNTIME_PACKAGES, or the output of `npm run runtime:package`. */
export const PACKAGES = process.env.SHIPWARDEN_RUNTIME_PACKAGES ?? resolve('dist/host-runtime');

/** Reads the package of a CPU type from the packages folder. */
export async function loadPackage(arch: RuntimeArch): Promise<RuntimePackage> {
    const names = await readdir(PACKAGES).catch(() => [] as string[]);
    const name = names.find(item => item.startsWith('shipwarden-runtime-') && item.endsWith(`-linux-${arch}.tar.gz`));
    if (!name) {
        throw new Error(`${PACKAGES} has no runtime package for linux-${arch}. Run "npm run runtime:package -- ${arch}" and run npm run test:remote again.`);
    }
    return readRuntimePackage(await readFile(join(PACKAGES, name)));
}
