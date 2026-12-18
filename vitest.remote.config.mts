import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

/**
 * The integration tests against Docker SSH hosts: `npm run test:remote` (docs/ssh-hosts-design.md, section 11).
 * They need Docker. `npm test` does not run them.
 */
export default defineConfig({
    resolve: { alias: { '@shared': resolve('src/shared') } },
    test: {
        include: ['test/remote-host/**/*.test.ts'],
        environment: 'node',
        // The first run builds the images, which can take a few minutes.
        hookTimeout: 600_000,
        testTimeout: 60_000,
        // The test files share the images. One file at a time keeps the builds in order.
        fileParallelism: false
    }
});
