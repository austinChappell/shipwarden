import type { AgentMcpServer } from '@shared/agents';
import { missingAgentError } from '@shared/hosts';
import type { CreateTerminalOptions, TerminalSession } from '@shared/terminal';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { hookSettingsPaths } from '../agents/hook-files';
import { runtimePaths } from '../host-runtime/protocol';
import { terminalCommand } from '../ipc/args';

/** The facts of an SSH host that a new session needs. */
export interface RemoteSessionHost {
    /** The name of the host in messages. */
    name: string;
    /** The home folder of the user on the host, from the `hello` of the runtime. */
    home: string | undefined;
    /** The agents that the last preflight check found on the host. It is undefined when the app has no check result. */
    agents: readonly string[] | undefined;
}

/** Returns true when a session runs on an SSH host. Its paths are `sw-ssh://` paths. */
export function isRemoteSession(session: Pick<TerminalSession, 'cwd' | 'worktreePath'>): boolean {
    return isRemoteWorkspacePath(session.worktreePath ?? session.cwd);
}

/**
 * Checks that a new agent session can start on an SSH host.
 * @throws An `Error` when the agent is not on the host, or when the app does not know the home folder of the host.
 */
export function checkRemoteAgent(options: Pick<CreateTerminalOptions, 'command' | 'isAgent'>, host: RemoteSessionHost): void {
    if (!options.isAgent) return;
    const missing = missingAgentError(options.command, host);
    if (missing) throw new Error(missing);
    if (!host.home) throw new Error(`ShipWarden does not know the home folder on the host "${host.name}". Try again when the host is connected.`);
}

/**
 * Returns the command of a new session on an SSH host (`docs/ssh-hosts-design.md`, section 7). An agent gets the hook
 * settings files of the runtime on the host. With `mcp`, the agent also gets the stdio ShipWarden MCP server
 * (`swr mcp`), with the config file of the session on the host.
 * @throws An `Error` when the agent is not on the host, or when the app does not know the home folder of the host.
 */
export function remoteSessionCommand(
    options: Pick<CreateTerminalOptions, 'command' | 'isAgent'>,
    host: RemoteSessionHost,
    mcp?: AgentMcpServer
): { command?: string; reportsAgentState: boolean } {
    if (!options.isAgent) return { command: options.command, reportsAgentState: false };
    checkRemoteAgent(options, host);
    return terminalCommand(options, hookSettingsPaths(runtimePaths(host.home as string).agents), mcp);
}
