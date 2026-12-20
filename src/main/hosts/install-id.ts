import { randomUUID } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';

const INSTALL_ID = /^[0-9a-f-]{36}$/;

/**
 * Returns the random ID of this app install. The first call writes it to `file`. The next calls read it.
 * A second install (another Mac, or `npm run dev:fresh` with its own data folder) gets another ID. So its SSH agent
 * links on a shared host login are not the links of this install (`agentSocketLink`).
 * When the file cannot be written, the ID lives only for this run, and the function logs the error.
 */
export function readInstallId(file: string): string {
    try {
        const stored = readFileSync(file, 'utf8').trim();
        if (INSTALL_ID.test(stored)) return stored;
    } catch {
        // No file yet.
    }
    const id = randomUUID();
    try {
        writeFileSync(file, `${id}\n`, { mode: 0o600 });
    } catch (error) {
        console.warn(`[hosts] ShipWarden cannot write the install ID to ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return id;
}

/** Returns the key of the SSH agent link of a host entry of this install (`AGENT_KEY_ENV`). */
export function agentKeyOf(installId: string, hostId: string): string {
    return `${installId}:${hostId}`;
}
