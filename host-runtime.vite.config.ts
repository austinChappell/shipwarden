import { readFileSync } from 'fs';
import { resolve } from 'path';
import { defineConfig } from 'vite';

/**
 * Builds the runtime of SSH hosts as one file, `out/host-runtime/runtime.js` (`docs/ssh-hosts-design.md`, section 4).
 * The file contains all the code and the dependencies, except node-pty. The package has node-pty next to it, with a
 * `pty.node` for Linux. scripts/host-runtime/package.sh uses this build.
 */
const version = (JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }).version;

export default defineConfig({
    resolve: { alias: { '@shared': resolve('src/shared') } },
    define: { __SHIPWARDEN_VERSION__: JSON.stringify(version) },
    ssr: { noExternal: true, external: ['node-pty'], target: 'node' },
    build: {
        ssr: resolve('src/main/host-runtime/main.ts'),
        outDir: 'out/host-runtime',
        emptyOutDir: true,
        target: 'node24',
        minify: false,
        sourcemap: false,
        rollupOptions: {
            external: ['node-pty'],
            output: { format: 'cjs', entryFileNames: 'runtime.js', codeSplitting: false }
        }
    }
});
