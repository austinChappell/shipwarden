import { createHash, randomBytes } from 'crypto';
import { readFileSync, renameSync, writeFileSync } from 'fs';
import { readFile, readdir, rm, stat, writeFile } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { geminiHookSettings, hookAgentOf } from '@shared/agents';
import { geminiStdioMcpSettings, MCP_TOKEN_MAX_AGE_MS, mcpStdioConfig } from '@shared/mcp';
import { ensurePrivateFolder } from './files';
import { MCP_CONFIG_FILE_PATTERN, type RuntimeMcpConfig, type RuntimeMcpConfigParams } from './protocol';

/** The characters of an MCP token (base64url). */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

/** The file in the config folder with the app of each token. Its name does not match `MCP_CONFIG_FILE_PATTERN`. */
const TOKEN_APPS_FILE = 'token-apps.json';

/** The app that issued a token, and the time of the record. */
interface TokenApp {
    app: string;
    at: number;
}

/** Returns the SHA-256 hash of a token as hex. The record file keeps only the hash. */
function tokenHash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

export interface McpConfigFilesOptions {
    /** The folder of the config files (`runtimePaths(home).mcp`). The class makes it with mode 0700. */
    folder: string;
    /** The full path of `swr` on the host. */
    swrPath: string;
    /** The Gemini CLI hook settings file on the host. The config file of a Gemini CLI session starts from it. */
    geminiHookSettingsPath: string;
    uid?: number;
}

/**
 * The MCP config files of the agent sessions on an SSH host (`docs/ssh-hosts-design.md`, section 7). Each file
 * contains the MCP token of one session and the full path of `swr`, so only the user can read it (mode 0600 in a 0700
 * folder). The app removes the file of a session when the agent exits. The daemon removes the files that are older
 * than the maximum age of a token, for example after the app lost the link.
 */
export class McpConfigFiles {
    /** The app of each token hash. Undefined until the first read of the record file. */
    private apps: Map<string, TokenApp> | undefined;

    constructor(private readonly options: McpConfigFilesOptions) {}

    /**
     * Writes the config file of a new session. With `appId`, it also records the app that issued the token, so the relay
     * sends the messages of the token to that app (`appOf`).
     * - Claude Code gets a file for --mcp-config.
     * - Gemini CLI gets a copy of the hook settings file with the server. The copy replaces the hook settings file.
     * - Codex and opencode get no file. They give the token from the environment of the session to `swr mcp`.
     * @throws An `Error` when the agent or the token is not valid.
     */
    async write(params: RuntimeMcpConfigParams, appId?: string): Promise<RuntimeMcpConfig> {
        const agent = typeof params?.agent === 'string' ? hookAgentOf(params.agent) : undefined;
        if (!agent || agent !== params.agent) throw new Error('The agent must be claude, codex, gemini, or opencode.');
        if (typeof params.token !== 'string' || !TOKEN_PATTERN.test(params.token)) throw new Error('The MCP token is not valid.');
        if (appId) this.recordApp(params.token, appId);
        const command = this.options.swrPath;
        let content: unknown;
        if (agent === 'claude') content = mcpStdioConfig(command, params.token);
        else if (agent === 'gemini') content = geminiStdioMcpSettings(await this.geminiHookSettings(), command, params.token);
        if (content === undefined) return { command };
        ensurePrivateFolder(this.options.folder, this.options.uid);
        const configFile = join(this.options.folder, `${randomBytes(16).toString('hex')}.json`);
        await writeFile(configFile, JSON.stringify(content, null, 2), { mode: 0o600, flag: 'wx' });
        return { command, configFile };
    }

    /**
     * Removes the config file of a session. A file that does not exist is not an error.
     * @throws An `Error` when the path is not a config file of the folder.
     */
    async remove(configFile: unknown): Promise<void> {
        if (typeof configFile !== 'string' || dirname(configFile) !== this.options.folder || !MCP_CONFIG_FILE_PATTERN.test(basename(configFile))) {
            throw new Error('The path is not an MCP config file of the runtime.');
        }
        await rm(configFile, { force: true });
    }

    /**
     * Returns the ID of the app that issued the token. Returns undefined when no record exists, for example when an older
     * app wrote the config. The record stays after a restart of the daemon.
     */
    appOf(token: string): string | undefined {
        return this.records().get(tokenHash(token))?.app;
    }

    /** Removes the config files and the token records that are older than the maximum age of a token. */
    async prune(now = Date.now()): Promise<void> {
        const apps = this.records();
        const old = [...apps].filter(([, record]) => now - record.at > MCP_TOKEN_MAX_AGE_MS).map(([hash]) => hash);
        if (old.length > 0) {
            old.forEach(hash => apps.delete(hash));
            this.saveRecords();
        }
        const names = await readdir(this.options.folder).catch(() => [] as string[]);
        await Promise.all(
            names
                .filter(name => MCP_CONFIG_FILE_PATTERN.test(name))
                .map(async name => {
                    const file = join(this.options.folder, name);
                    const info = await stat(file).catch(() => undefined);
                    if (info && now - info.mtimeMs > MCP_TOKEN_MAX_AGE_MS) await rm(file, { force: true });
                })
        );
    }

    private recordApp(token: string, app: string): void {
        this.records().set(tokenHash(token), { app, at: Date.now() });
        this.saveRecords();
    }

    /** Reads the record file one time. A missing or broken file gives no records. */
    private records(): Map<string, TokenApp> {
        if (this.apps) return this.apps;
        this.apps = new Map();
        try {
            const value: unknown = JSON.parse(readFileSync(join(this.options.folder, TOKEN_APPS_FILE), 'utf8'));
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                for (const [hash, record] of Object.entries(value as Record<string, Partial<TokenApp>>)) {
                    if (typeof record?.app === 'string' && typeof record.at === 'number') this.apps.set(hash, { app: record.app, at: record.at });
                }
            }
        } catch {
            // There is no record file yet.
        }
        return this.apps;
    }

    /** Writes the record file with mode 0600. A rename replaces the old file, so a reader never sees half a file. */
    private saveRecords(): void {
        ensurePrivateFolder(this.options.folder, this.options.uid);
        const file = join(this.options.folder, TOKEN_APPS_FILE);
        const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
        writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.records())), { mode: 0o600 });
        renameSync(temporary, file);
    }

    /** Reads the Gemini CLI hook settings file. A missing or broken file gives the hooks without the system defaults. */
    private async geminiHookSettings(): Promise<unknown> {
        try {
            return JSON.parse(await readFile(this.options.geminiHookSettingsPath, 'utf8'));
        } catch {
            return geminiHookSettings();
        }
    }
}
