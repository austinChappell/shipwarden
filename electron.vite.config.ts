import { readFileSync } from 'fs';
import { resolve } from 'path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';

/**
 * Monaco keeps its own copy of DOMPurify (vs/base/browser/dompurify/dompurify.js) and imports it with a relative path.
 * npm does not update that copy, and the copy in monaco-editor 0.57.0 (3.4.15) has known XSS issues.
 * This plugin replaces the copy with the dompurify package of the app. The "overrides" field in package.json keeps that
 * package at a fixed version for Monaco too.
 */
function monacoDomPurify(): Plugin {
    return {
        name: 'monaco-dompurify',
        enforce: 'pre',
        async resolveId(source, importer, options) {
            if (source !== './dompurify/dompurify.js' || !importer?.replace(/\\/g, '/').includes('/monaco-editor/esm/vs/base/browser/')) {
                return null;
            }
            const resolved = await this.resolve('dompurify', importer, { ...options, skipSelf: true });
            if (!resolved) {
                this.error('The dompurify package was not found. Monaco needs it instead of its own copy.');
            }
            return resolved;
        }
    };
}

/** The version of the app. The `shipwarden` CLI prints it for --version. */
const version = (JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }).version;

export default defineConfig({
    main: {
        resolve: { alias: { '@shared': resolve('src/shared') } },
        define: { __SHIPWARDEN_VERSION__: JSON.stringify(version) },
        build: {
            rollupOptions: {
                // The PTY host, the background helper, the `shipwarden` CLI, and the runtime of SSH hosts are other
                // programs. Each runs as a separate process. The CLI runs with the Node of the app (ELECTRON_RUN_AS_NODE),
                // see bin/shipwarden. The runtime runs with its own Node on a Linux host (docs/ssh-hosts-design.md).
                input: {
                    index: resolve('src/main/index.ts'),
                    'pty-host': resolve('src/main/pty-host/main.ts'),
                    helper: resolve('src/main/helper/main.ts'),
                    cli: resolve('src/cli/main.ts'),
                    'host-runtime': resolve('src/main/host-runtime/main.ts')
                }
            }
        }
    },
    preload: {
        resolve: { alias: { '@shared': resolve('src/shared') } }
    },
    renderer: {
        resolve: { alias: { '@shared': resolve('src/shared') } },
        plugins: [react(), monacoDomPurify()]
    }
});
