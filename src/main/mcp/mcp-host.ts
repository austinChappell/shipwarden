import { promises as fs } from 'fs';
import { join } from 'path';
import { geminiHookSettings, hookAgentOf, type AgentMcpServer, type HookAgent } from '@shared/agents';
import { geminiMcpSettings, mcpConfig, type McpApprovals, type McpWatch } from '@shared/mcp';
import { McpApprovalGate, McpApprovalStore, type ApprovalRequest } from './approvals';
import type { RpcResponse } from './protocol';
import { McpHttpServer, type McpServerAddress } from './server';
import { McpTokens, type IssuedToken, type McpConfigContent, type RemoveHostConfig } from './tokens';
import { McpTools, type McpToolService } from './tools';
import { McpWatches } from './watches';

/** The text that the client gets in the answer to initialize. The agent shows it to the model. */
const INSTRUCTIONS =
    'ShipWarden runs this agent in a git worktree. The first tools act on this worktree: its task, its pull request and checks, its browser tab, its overlap with other worktrees, and questions to the agents of other worktrees. Call watch_pull_request after you push, so ShipWarden tells you about failed checks, conflicts, and review comments. To split a large task, start worker agents with start_worker, and get their results with wait_for_worker. A worker sends its result with report_result. The other tools do what the user can do in the ShipWarden window: plan_* for plans and their steps, automation_* for automations, pr_* for any pull request, task_* for any task, worktree_* for worktrees, and agent_* for the agents of other worktrees. The write tools need the approval of the user the first time in each worktree. A merge, a delete, and a stop need the approval at each call.';

export interface McpHostOptions {
    userData: string;
    version: string;
    /** The Gemini CLI hook settings file. The MCP config file of a Gemini CLI session starts from it. */
    geminiHookSettingsPath: string;
    service: Omit<McpToolService, 'approve' | 'watches'>;
    /** Asks the user to approve a write tool. The signal aborts when the time is over. */
    askUser(request: ApprovalRequest, signal: AbortSignal): Promise<boolean>;
    onApprovalsChanged(approvals: McpApprovals): void;
    /** Gets all watches of watch_pull_request after each change. */
    onWatchesChanged(watches: McpWatch[]): void;
    /** Removes the MCP config file of an agent session on an SSH host, when the session ends. */
    removeHostConfig?: RemoveHostConfig;
}

/** The SSH host of a new agent session, for `McpHost.issueStdio`. */
export interface McpSessionHost {
    /** The ID of the host. */
    id: string;
    /**
     * Writes the MCP config file of the session on the host (`mcp/writeConfig` of the runtime). Returns the full path of
     * `swr` on the host, and the config file when the agent gets one.
     */
    writeConfig(agent: HookAgent, token: string): Promise<{ command: string; configFile?: string }>;
}

/** The token of an agent session on an SSH host, and the MCP server that the agent command gets. */
export interface IssuedStdioSession {
    /** The hash of the token. `bindSession` uses it. */
    id: string;
    /** The token. The session gets it in `SHIPWARDEN_MCP_TOKEN`. */
    token: string;
    mcp: AgentMcpServer;
}

/** The error of a relayed message when the server is off. */
export const MCP_SERVER_OFF = 'The ShipWarden MCP server is off. Turn it on in Settings › Agents.';

/**
 * The ShipWarden MCP server in the main process: the HTTP server, the tokens of the agent sessions, and the approvals
 * of the write tools. Settings › Agents turns it on and off.
 */
export class McpHost {
    readonly approvals: McpApprovalStore;
    readonly watches: McpWatches;
    /** The tools. The `shipwarden` CLI calls them too, so both use the same code and the same approvals. */
    readonly tools: McpTools;
    private readonly gate: McpApprovalGate;
    private readonly tokens: McpTokens;
    private readonly server: McpHttpServer;
    private address: Promise<McpServerAddress | undefined> = Promise.resolve(undefined);
    private readonly geminiHookSettingsPath: string;

    constructor(options: McpHostOptions) {
        this.geminiHookSettingsPath = options.geminiHookSettingsPath;
        this.approvals = new McpApprovalStore(join(options.userData, 'mcp-approvals.json'), options.onApprovalsChanged);
        this.watches = new McpWatches(join(options.userData, 'mcp-watches.json'), options.onWatchesChanged);
        this.tokens = new McpTokens(join(options.userData, 'mcp-tokens.json'), join(options.userData, 'mcp'), Date.now, options.removeHostConfig);
        const gate = new McpApprovalGate({ store: this.approvals, ask: options.askUser });
        this.gate = gate;
        this.tools = new McpTools({
            ...options.service,
            watches: this.watches,
            approve: (worktree, tool, summary, signal, once) => gate.approve({ worktree, tool, summary, ...(once ? { once: true } : {}) }, signal)
        });
        this.server = new McpHttpServer({
            identify: token => this.tokens.identify(token),
            tools: this.tools,
            info: { name: 'shipwarden', title: 'ShipWarden', version: options.version, instructions: INSTRUCTIONS }
        });
    }

    /**
     * Asks the user to approve a write tool or a CLI command the first time in a worktree. Rejects with a message when
     * the user denies it, or does not answer in time.
     */
    approve(request: ApprovalRequest, signal?: AbortSignal): Promise<void> {
        return this.gate.approve(request, signal);
    }

    /** Starts or stops the server. A start that fails leaves the server off, and agents start without it. */
    async apply(enabled: boolean): Promise<void> {
        const current = await this.address;
        if (enabled === !!current) return;
        if (!enabled) {
            this.server.stop();
            this.address = Promise.resolve(undefined);
            return;
        }
        this.address = (async () => {
            try {
                const address = await this.server.start(await this.tokens.savedPort());
                await this.tokens.savePort(address.port);
                return address;
            } catch (error) {
                console.warn(`[mcp] The MCP server did not start: ${error instanceof Error ? error.message : String(error)}`);
                return undefined;
            }
        })();
        await this.address;
    }

    /**
     * Makes the token and the MCP config file of a new agent session in a worktree. Returns undefined when the server
     * is off, or when the agent program does not get the server.
     * - Claude Code gets a file for --mcp-config.
     * - Gemini CLI gets a copy of the hook settings file with the server. The copy replaces the hook settings file.
     * - Codex and opencode get no file. They read the token from the environment of the session.
     */
    async issue(command: string | undefined, worktree: string | undefined): Promise<IssuedToken | undefined> {
        const program = command ? hookAgentOf(command) : undefined;
        if (!worktree || !program) return undefined;
        const address = await this.address;
        if (!address) return undefined;
        let content: McpConfigContent;
        switch (program) {
            case 'claude':
                content = mcpConfig;
                break;
            case 'gemini': {
                const hookSettings = await this.geminiHookSettings();
                content = (url, token) => geminiMcpSettings(hookSettings, url, token);
                break;
            }
            default:
                content = () => undefined;
        }
        return this.tokens.issue(worktree, address.url, content);
    }

    /**
     * Makes the token of a new agent session on an SSH host (`docs/ssh-hosts-design.md`, section 7). The worktree is the
     * `sw-ssh://` path. The runtime writes the MCP config file of the session on the host. The agent gets a stdio
     * server: `swr mcp` sends its messages through the relay of the runtime to `relay`. Returns undefined when the server
     * is off, or when the agent program does not get the server.
     */
    async issueStdio(command: string | undefined, worktree: string | undefined, host: McpSessionHost): Promise<IssuedStdioSession | undefined> {
        const program = command ? hookAgentOf(command) : undefined;
        if (!worktree || !program) return undefined;
        if (!(await this.address)) return undefined;
        let swr = '';
        const issued = await this.tokens.issueStdio(worktree, {
            host: host.id,
            write: async token => {
                const written = await host.writeConfig(program, token);
                swr = written.command;
                return written.configFile;
            }
        });
        return { id: issued.id, token: issued.token, mcp: { command: swr, ...(issued.configFile ? { configFile: issued.configFile } : {}) } };
    }

    /**
     * Handles one MCP message of an agent on the SSH host with the ID. The token identifies the session, as for an HTTP
     * request. The token must be the token of a worktree on that host. Returns the answer, or undefined for a
     * notification. A request gets an error when the server is off.
     */
    async relay(hostId: string, token: string, message: unknown, signal?: AbortSignal): Promise<RpcResponse | undefined> {
        if (!(await this.address)) {
            const id = (message as { id?: unknown } | null)?.id;
            if (typeof id !== 'string' && typeof id !== 'number') return undefined;
            return { jsonrpc: '2.0', id, error: { code: -32000, message: MCP_SERVER_OFF } };
        }
        return this.server.handleRelayed(hostId, token, message, signal);
    }

    /** Reads the Gemini CLI hook settings file. A missing or broken file gives the hooks without the system defaults. */
    private async geminiHookSettings(): Promise<unknown> {
        try {
            return JSON.parse(await fs.readFile(this.geminiHookSettingsPath, 'utf8'));
        } catch {
            return geminiHookSettings();
        }
    }

    bindSession(id: string, sessionId: string): Promise<void> {
        return this.tokens.bindSession(id, sessionId);
    }

    /** Ends the tokens and the watches of a terminal session, for example when the agent exits. */
    async revokeSession(sessionId: string): Promise<void> {
        await this.watches.remove(watch => watch.sessionId === sessionId);
        await this.tokens.revokeSession(sessionId);
    }

    /** Removes the tokens that are older than the maximum age. */
    prune(): Promise<void> {
        return this.tokens.prune();
    }

    stop(): void {
        this.server.stop();
        this.address = Promise.resolve(undefined);
    }
}
