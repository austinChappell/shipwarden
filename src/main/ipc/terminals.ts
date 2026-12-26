import { clipboard, ClipboardItem, ipcMain, nativeImage } from 'electron';
import { CTRL_V } from '@shared/shortcuts';
import { MCP_TOKEN_ENV } from '@shared/mcp';
import { isRemoteWorkspacePath, LOCAL_HOST, REMOTE_NOT_AVAILABLE } from '@shared/workspace-path';
import { IpcChannels } from '@shared/api';
import type { CreateTerminalOptions } from '@shared/terminal';
import { shellIntegrationEnv } from '../agents/shell-integration';
import { loadGhosttySettings } from '../terminal/ghostty-loader';
import type { Services } from '../services';
import { onlyStrings, terminalCommand } from './args';
import { ScreenMirror } from '../remote/screen-mirror';
import { chatTranscriptRoots, readChatTranscript } from '../agents/transcript-reader';
import { ChatTranscriptWatcher } from '../agents/transcript-watcher';
import { checkRemoteAgent, remoteSessionCommand } from '../hosts/remote-sessions';

type TerminalIpcDependencies = Pick<
    Services,
    | 'hosts'
    | 'ptyHost'
    | 'sshHosts'
    | 'window'
    | 'terminalSessions'
    | 'terminalSizes'
    | 'killTerminal'
    | 'shellAgents'
    | 'remote'
    | 'processes'
    | 'hookPaths'
    | 'shellIntegration'
    | 'transcriptIndex'
    | 'mcp'
    | 'opencodeVersions'
    | 'hostAgents'
    | 'agentFileHosts'
>;

/**
 * Throws when the folder or the worktree of a new terminal is on an SSH host. The local path of `terminals:create` calls
 * it before it adds the environment of this Mac and the MCP token, so these never go to a host. A terminal on a host
 * goes through the host and gets the environment of the host.
 */
export function refuseRemoteTerminal(options: Pick<CreateTerminalOptions, 'cwd' | 'worktreePath'>): void {
    const remote = [options.cwd, options.worktreePath].find(path => typeof path === 'string' && isRemoteWorkspacePath(path));
    if (remote) throw new Error(`Terminals: ${REMOTE_NOT_AVAILABLE}. "${remote}" is on an SSH host. Open a terminal in a local worktree.`);
}

/** Registers the IPC handlers of the terminal sessions and the processes of the worktrees. */
export function registerTerminalIpc(deps: TerminalIpcDependencies): void {
    const { hosts, terminalSizes, shellAgents, remote, processes } = deps;
    /** The terminals of the host of a session. */
    const terminalsOf = (id: string) => hosts.ofSession(id).terminals;
    ipcMain.handle(IpcChannels.terminalsSettings, () => loadGhosttySettings());
    ipcMain.handle(IpcChannels.terminalsList, deps.terminalSessions);
    ipcMain.handle(IpcChannels.terminalsCreate, async (_event, options: CreateTerminalOptions) => {
        const { host, path } = hosts.resolve(options.cwd);
        if (host.id !== LOCAL_HOST) {
            // A session on an SSH host gets the hook files of the host. The runtime adds the environment of the host, so
            // the environment of this Mac does not go to the host. Only the MCP token of the session goes to the host.
            const facts = await deps.hostAgents(host.id);
            const sessionHost = { name: facts?.name ?? host.id, home: host.home, agents: facts?.agents };
            checkRemoteAgent(options, sessionHost);
            const ssh = deps.sshHosts.get(host.id);
            // An agent tab gets the stdio MCP server, with a token for its sw-ssh:// worktree. The runtime writes the
            // config file on the host. A failure only leaves out the server.
            const issued =
                options.isAgent && ssh
                    ? await deps.mcp
                          .issueStdio(options.command, options.worktreePath, { id: host.id, writeConfig: (agent, token) => ssh.writeMcpConfig(agent, token) })
                          .catch(error => {
                              console.warn(
                                  `[mcp] No MCP config for the new agent on "${sessionHost.name}": ${error instanceof Error ? error.message : String(error)}`
                              );
                              return undefined;
                          })
                    : undefined;
            const { command, reportsAgentState } = remoteSessionCommand(options, sessionHost, issued?.mcp);
            // Codex and opencode give the token from the environment to `swr mcp`, so the token is not in the command line.
            const session = await host.terminals.create({ ...options, command, reportsAgentState }, issued ? { [MCP_TOKEN_ENV]: issued.token } : {});
            if (issued) void deps.mcp.bindSession(issued.id, session.id).catch(() => undefined);
            terminalSizes.set(session.id, { cols: options.cols, rows: options.rows });
            remote.hosts.agentsChanged();
            return session;
        }
        // The environment below has the variables of this Mac and the MCP token. They must not go to an SSH host. The
        // folder is local here, but the worktree can still be on a host.
        refuseRemoteTerminal(options);
        // An agent tab gets the MCP server, with a token for its worktree. A failure only leaves out the server.
        const issued = options.isAgent
            ? await deps.mcp.issue(options.command, options.worktreePath).catch(error => {
                  console.warn(`[mcp] No MCP config for the new agent: ${error instanceof Error ? error.message : String(error)}`);
                  return undefined;
              })
            : undefined;
        const mcp = issued ? { url: issued.url, configFile: issued.configFile } : undefined;
        const standalone = options.isAgent ? await deps.opencodeVersions.needsStandalone(options.command).catch(() => false) : false;
        const { command, reportsAgentState } = terminalCommand(options, deps.hookPaths, mcp, standalone);
        // Codex and opencode read the token from the environment, so the token is not in the command line.
        const env = {
            ...process.env,
            ...shellIntegrationEnv(process.env, deps.shellIntegration),
            ...(issued ? { [MCP_TOKEN_ENV]: issued.token } : {})
        };
        const session = await host.terminals.create({ ...options, cwd: path, command, reportsAgentState }, env);
        if (issued) void deps.mcp.bindSession(issued.id, session.id).catch(() => undefined);
        void shellAgents.poll();
        terminalSizes.set(session.id, { cols: options.cols, rows: options.rows });
        remote.agentsChanged();
        return session;
    });
    ipcMain.handle(IpcChannels.terminalsReplay, (_event, id: string) => terminalsOf(id).replay(id));
    ipcMain.handle(IpcChannels.terminalsScreenText, async (_event, id: string) => {
        const sessionId = String(id);
        if (!(await deps.terminalSessions()).some(session => session.id === sessionId)) return undefined;
        // The page has no terminal for a session that it does not show. A headless terminal makes the screen from the replay.
        const size = terminalSizes.get(sessionId) ?? { cols: 120, rows: 32 };
        const mirror = new ScreenMirror(size.cols, size.rows);
        try {
            const replay = await terminalsOf(sessionId).replay(sessionId);
            await mirror.write(replay.data, replay.seq);
            return mirror.screenText();
        } finally {
            mirror.dispose();
        }
    });
    // A sw-ssh:// transcript is a file of an agent on an SSH host. The runtime of the host reads it.
    ipcMain.handle(IpcChannels.terminalsReadTranscript, (_event, file: unknown, offset: unknown) =>
        readChatTranscript(String(file), typeof offset === 'number' && Number.isFinite(offset) ? offset : -1, deps.agentFileHosts)
    );
    // The watches of the chats. Each window has its own page, so each page has its own list of watches. A reload or a
    // close of a page ends its chats without a stop, so these events stop the watches of that page only.
    // The search index reads the new lines of each changed transcript too.
    const transcripts = new ChatTranscriptWatcher(
        file => {
            deps.window.send(IpcChannels.terminalsTranscriptChanged, file);
            deps.transcriptIndex.update(file);
        },
        chatTranscriptRoots(),
        deps.agentFileHosts
    );
    const pageWatches = new Map<Electron.WebContents, string[]>();
    const stopPageWatches = (page: Electron.WebContents) => {
        pageWatches.get(page)?.forEach(file => transcripts.stop(file));
        pageWatches.set(page, []);
    };
    ipcMain.handle(IpcChannels.terminalsWatchTranscript, async (event, file: unknown) => {
        const page = event.sender;
        if (!pageWatches.has(page)) {
            pageWatches.set(page, []);
            page.on('did-start-loading', () => stopPageWatches(page));
            page.once('destroyed', () => {
                stopPageWatches(page);
                pageWatches.delete(page);
            });
        }
        await transcripts.start(String(file));
        pageWatches.get(page)?.push(String(file));
    });
    ipcMain.on(IpcChannels.terminalsUnwatchTranscript, (event, file: unknown) => {
        const files = pageWatches.get(event.sender);
        const index = files?.indexOf(String(file)) ?? -1;
        if (index < 0) return;
        files?.splice(index, 1);
        transcripts.stop(String(file));
    });
    ipcMain.handle(IpcChannels.terminalsKill, (_event, id: string) => deps.killTerminal(String(id)));
    ipcMain.handle(IpcChannels.terminalsStopOutdated, async () => {
        // The outdated hosts on this Mac, and the daemons of older builds on the SSH hosts.
        const counts = await Promise.all([deps.ptyHost.shutdownOutdatedHosts(), ...deps.sshHosts.list().map(host => host.shutdownOutdated())]);
        const stopped = counts.reduce((sum, count) => sum + count, 0);
        remote.agentsChanged();
        return stopped;
    });
    ipcMain.handle(IpcChannels.terminalsPasteImage, async (_event, id: unknown, dataUrl: unknown) => {
        if (typeof dataUrl !== 'string' || !/^data:image\/(png|jpeg|gif|webp);base64,/.test(dataUrl)) {
            throw new Error('The image is not a PNG, JPEG, GIF, or WebP data URL.');
        }
        const image = nativeImage.createFromDataURL(dataUrl);
        if (image.isEmpty()) throw new Error('ShipWarden cannot read the image.');
        // Claude Code reads a PNG from the clipboard. The image goes in as a PNG for all source types.
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
        terminalsOf(String(id)).write(String(id), CTRL_V);
    });
    ipcMain.on(IpcChannels.terminalsWrite, (_event, id: string, data: string) => terminalsOf(id).write(id, data));
    ipcMain.on(IpcChannels.terminalsResize, (_event, id: string, cols: number, rows: number) => {
        terminalsOf(id).resize(id, cols, rows);
        if (cols > 0 && rows > 0) {
            terminalSizes.set(id, { cols, rows });
            remote.terminalResized(id, cols, rows);
        }
    });

    ipcMain.handle(IpcChannels.processesList, (_event, worktreePaths: unknown) => processes.scan(onlyStrings(worktreePaths)));
    ipcMain.handle(IpcChannels.processesStop, (_event, worktreePath: string, pid: number) => processes.stop(String(worktreePath), Number(pid)));
}
