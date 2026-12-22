import { randomBytes } from 'crypto';
import { readFileSync, rmSync } from 'fs';
import { chmod, mkdir, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { CLI_NAME, CLI_PROTOCOL, type CliConfig } from '@shared/cli';
import { shellQuote } from '@shared/agents';

export interface HostCliConfigOptions {
    /** The config file of the CLI on the host: `~/.shipwarden/cli.json` (`cliConfigPath`). */
    configPath: string;
    /** The relay socket of the daemon. The CLI sends its requests to it. */
    socketPath: string;
    /** The folder of the `shipwarden` command (`RuntimePaths.bin`). */
    binFolder: string;
    /** The full path of `swr` on the host. The `shipwarden` command runs `swr cli`. */
    swrPath: string;
    /** The version of the runtime. It helps a person who reads the file. */
    version: string;
    pid?: number;
}

/** Returns the text of the `shipwarden` command on the host. It runs `swr cli` with all its arguments. */
export function cliScript(swrPath: string): string {
    return `#!/bin/sh\n# The shipwarden command of ShipWarden. The runtime writes this file at each start.\nexec ${shellQuote(swrPath)} cli "$@"\n`;
}

/**
 * The `shipwarden` CLI on an SSH host (`docs/ssh-hosts-design.md`, section 7). The daemon writes the config file of the
 * CLI with the path of its relay socket and a new token, in the same `CliConfig` shape as the app. So the CLI code reads
 * it without change. The daemon also writes the `shipwarden` command, which runs `swr cli`.
 *
 * The token changes at each start of the daemon. Only the relay of this daemon accepts it.
 */
export class HostCliConfig {
    /** The token that each CLI request on the relay socket must have. */
    readonly token = randomBytes(32).toString('hex');

    constructor(private readonly options: HostCliConfigOptions) {}

    /** The config of the CLI. */
    config(): CliConfig {
        const { socketPath, version, pid } = this.options;
        return { protocol: CLI_PROTOCOL, socket: socketPath, token: this.token, pid: pid ?? process.pid, version };
    }

    /**
     * Writes the config file (mode 0600) and the `shipwarden` command (mode 0755). The daemon calls it at its start and
     * each time an app connects. So when two daemons run, the CLI uses the daemon of the newest app.
     */
    async write(): Promise<void> {
        const { configPath, binFolder, swrPath } = this.options;
        await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
        await writeAtomic(configPath, `${JSON.stringify(this.config(), null, 2)}\n`, 0o600);
        await mkdir(binFolder, { recursive: true, mode: 0o700 });
        await writeAtomic(join(binFolder, CLI_NAME), cliScript(swrPath), 0o755);
    }

    /**
     * Removes the config file when it is still the file of this daemon. The `shipwarden` command stays: another daemon
     * can use it. The work is synchronous, so it finishes before the daemon exits.
     */
    /**
     * Writes the files again when the config file is missing or not valid, or when it is the file of a different daemon
     * that has no connected app (`hasApp`). Else it changes nothing. The daemon calls it at each `hello` with `cli: true`,
     * so the command works again when the daemon of a different app stops or loses its app.
     */
    async ensure(hasApp: (socketPath: string) => Promise<boolean>): Promise<void> {
        let current: Partial<CliConfig> | undefined;
        try {
            current = JSON.parse(readFileSync(this.options.configPath, 'utf8')) as Partial<CliConfig>;
        } catch {
            current = undefined;
        }
        if (current?.token === this.token) return;
        if (current && typeof current.socket === 'string' && current.socket !== this.options.socketPath && (await hasApp(current.socket))) return;
        await this.write();
    }

    remove(): void {
        try {
            const current = JSON.parse(readFileSync(this.options.configPath, 'utf8')) as Partial<CliConfig>;
            if (current.token === this.token) rmSync(this.options.configPath, { force: true });
        } catch {
            // The file is missing or not valid. Another daemon can own it.
        }
    }
}

/**
 * Writes a new file and then moves it into place. A running CLI never reads half a file. The new file does not keep
 * the permissions of an old file.
 */
async function writeAtomic(path: string, text: string, mode: number): Promise<void> {
    const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        await writeFile(temporary, text, { mode, flag: 'wx' });
        // The umask can remove bits of the mode.
        await chmod(temporary, mode);
        await rename(temporary, path);
    } catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
}
