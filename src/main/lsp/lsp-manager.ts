import * as path from 'path';
import { pathToFileURL } from 'url';
import type { ClientCapabilities, InitializeResult } from 'vscode-languageserver-protocol';
import { exitReason, lastLines, SERVER_CRASHED, type LspMissingServer, type LspServerCrash, type LspServerInfo, type LspServerMessage } from '@shared/lsp';
import type { WorkspaceHosts } from '../hosts/workspace-host';
import type { LspServerExit, LspServerProcess } from './lsp-transport';
import type { ServerInstaller } from './server-install';
import { serverForLanguage } from './servers';

interface RunningServer {
    info: LspServerInfo;
    process: LspServerProcess;
}

/** The notifications that the UI handles. Other notifications only go to the log. */
const FORWARDED_NOTIFICATIONS = new Set(['textDocument/publishDiagnostics']);

/** The crash banner shows this number of stderr lines. */
const CRASH_OUTPUT_LINES = 40;

/** After a failed "initialize" request, ShipWarden waits this time for the exit code of the server. */
const EXIT_WAIT_MS = 1000;

/** The UI must answer a "workspace/applyEdit" request in this time. If not, the server gets "not applied". */
const APPLY_EDIT_TIMEOUT_MS = 30_000;

/** The code action kinds that the UI can show. */
const CODE_ACTION_KINDS = [
    '',
    'quickfix',
    'refactor',
    'refactor.extract',
    'refactor.inline',
    'refactor.rewrite',
    'source',
    'source.organizeImports',
    'source.fixAll'
];

const CLIENT_CAPABILITIES: ClientCapabilities = {
    general: { positionEncodings: ['utf-16'] },
    workspace: {
        workspaceFolders: true,
        configuration: true,
        diagnostics: { refreshSupport: true },
        applyEdit: true,
        // The UI applies text edits only. It refuses an edit with file operations (create, rename, delete).
        workspaceEdit: { documentChanges: true, failureHandling: 'abort' },
        executeCommand: { dynamicRegistration: false }
    },
    textDocument: {
        synchronization: { didSave: true, dynamicRegistration: false },
        hover: { contentFormat: ['markdown', 'plaintext'] },
        definition: { linkSupport: true },
        typeDefinition: { linkSupport: true },
        implementation: { linkSupport: true },
        references: {},
        documentHighlight: {},
        completion: {
            completionItem: {
                snippetSupport: true,
                insertReplaceSupport: true,
                documentationFormat: ['markdown', 'plaintext'],
                resolveSupport: { properties: ['documentation', 'detail'] }
            },
            contextSupport: true
        },
        rename: { dynamicRegistration: false, prepareSupport: true, prepareSupportDefaultBehavior: 1 },
        codeAction: {
            dynamicRegistration: false,
            codeActionLiteralSupport: { codeActionKind: { valueSet: CODE_ACTION_KINDS } },
            isPreferredSupport: true,
            disabledSupport: true,
            dataSupport: true,
            resolveSupport: { properties: ['edit'] }
        },
        publishDiagnostics: { relatedInformation: true },
        diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false }
    }
};

/** Returns why a server stopped, for the crash banner. */
function stopReason({ code, signal, startError, failed }: LspServerExit): string {
    // The banner adds the period.
    if (failed !== undefined) return `a message was lost: ${failed.replace(/\.$/, '')}`;
    return startError === undefined ? exitReason(code, signal) : `it did not start: ${startError}`;
}

/**
 * Starts one language server for each worktree and language, and passes messages between the servers and the UI.
 * The host of the worktree runs the server (`LspTransport`).
 */
export class LspManager {
    private readonly servers = new Map<string, RunningServer>();
    private readonly starting = new Map<string, Promise<RunningServer | undefined>>();
    /** The server requests that wait for a result from the UI, by request ID. */
    private readonly waiting = new Map<number, (result: unknown) => void>();
    private nextRequestId = 1;

    /**
     * @param send Sends a server message to the UI.
     * @param ready Resolves when the environment is ready, for example when the login shell PATH is known.
     * @param installer Installs missing servers into the folder of the app.
     * @param hosts Finds the host of a worktree.
     */
    constructor(
        private readonly send: (message: LspServerMessage) => void,
        private readonly ready: Promise<void>,
        private readonly installer: ServerInstaller,
        private readonly hosts: Pick<WorkspaceHosts, 'resolve'>
    ) {}

    /** Starts the server for the language in the worktree, if necessary. Returns undefined when no server is available. */
    async ensure(root: string, languageId: string): Promise<LspServerInfo | undefined> {
        const definition = serverForLanguage(languageId);
        if (!definition) {
            return undefined;
        }
        const key = `${definition.id}:${root}`;
        const running = this.servers.get(key);
        if (running) {
            return running.info;
        }
        let promise = this.starting.get(key);
        if (!promise) {
            promise = this.start(key, definition.id, root, languageId).finally(() => this.starting.delete(key));
            this.starting.set(key, promise);
        }
        return (await promise)?.info;
    }

    /**
     * Returns the server that the language needs in the worktree, when the server is not installed.
     * Returns undefined when the server is available, or when no server supports the language.
     */
    async missing(root: string, languageId: string): Promise<LspMissingServer | undefined> {
        const definition = serverForLanguage(languageId);
        if (!definition || (!definition.installable && !definition.installableOnHost && !definition.installHint)) {
            return undefined;
        }
        await this.ready;
        const { host, path: hostRoot } = this.hosts.resolve(root);
        if (await host.lsp.resolve(languageId, hostRoot)) {
            return undefined;
        }
        const target = host.serverInstallTarget?.();
        const server = { serverId: definition.id, name: definition.name, ...(target ? { host: { id: target.id, name: target.name } } : {}) };
        if (definition.installable || (target && definition.installableOnHost)) {
            return { ...server, ...(await this.installer.plan(definition.id, target)) };
        }
        if (!definition.installHint) {
            return undefined;
        }
        // The runtime on a host reads the PATH again after one minute. The app reads it only at the start.
        const lastStep = target ? `Do this on "${target.name}". After one minute, close the file and open it again.` : 'Then restart ShipWarden.';
        return { ...server, unavailable: `${definition.installHint} ${lastStep}` };
    }

    request(key: string, method: string, params: unknown): Promise<unknown> {
        return this.get(key).process.connection.sendRequest(method, params);
    }

    notify(key: string, method: string, params: unknown): void {
        const server = this.servers.get(key);
        if (server) {
            server.process.connection.sendNotification(method, params).catch(() => undefined);
        }
    }

    /** Gives the result of the UI to the server request with the ID. */
    respond(id: number, result: unknown): void {
        const resolve = this.waiting.get(id);
        if (resolve) {
            this.waiting.delete(id);
            resolve(result);
        }
    }

    /** Sends a server request to the UI and waits for the result. After the timeout, the result is `fallback`. */
    private askUi(key: string, method: string, params: unknown, fallback: unknown, timeoutMs: number): Promise<unknown> {
        const id = this.nextRequestId++;
        return new Promise(resolve => {
            const timer = setTimeout(() => this.respond(id, fallback), timeoutMs);
            this.waiting.set(id, result => {
                clearTimeout(timer);
                resolve(result);
            });
            this.send({ key, method, params, id });
        });
    }

    /** Stops the servers of a worktree, for example when the user removes the worktree. */
    async stopRoot(root: string): Promise<void> {
        await Promise.all([...this.servers.values()].filter(server => server.info.root === root).map(server => this.stop(server)));
    }

    async stopAll(): Promise<void> {
        await Promise.all([...this.servers.values()].map(server => this.stop(server)));
    }

    private async start(key: string, serverId: string, root: string, languageId: string): Promise<RunningServer | undefined> {
        await this.ready;
        const definition = serverForLanguage(languageId)!;
        const { host, path: hostRoot } = this.hosts.resolve(root);
        const command = await host.lsp.resolve(languageId, hostRoot);
        if (!command) {
            return undefined;
        }
        // Keep the last lines of stderr. The crash banner shows them.
        let output = '';
        const serverProcess = await host.lsp.start({
            root: hostRoot,
            languageId,
            command,
            onStderr: text => {
                console.warn(`[lsp ${serverId}] ${text.trimEnd()}`);
                output = lastLines(output + text, CRASH_OUTPUT_LINES);
            }
        });
        const { connection } = serverProcess;
        const reportCrash = (reason: string): void => {
            const crash: LspServerCrash = {
                serverId,
                name: definition.name,
                root,
                languages: [...definition.languages],
                command: [command.command, ...command.args].join(' '),
                reason,
                output
            };
            console.warn(`[lsp ${serverId}] The server stopped: ${reason}.`);
            this.send({ key, method: SERVER_CRASHED, params: crash });
        };
        const server: RunningServer = {
            info: { key, serverId, root, capabilities: {} },
            process: serverProcess
        };
        void serverProcess.exit.then(exit => {
            // `stop` removes the server from the map first. So a server that is still in the map stopped without a request.
            if (this.servers.get(key) === server) {
                this.servers.delete(key);
                // Send the crash first. Then the UI does not start the server again when it gets "serverExited".
                // A server that the app lost with the link to its host did not crash. It can start again after a reconnect.
                if (exit.lost === undefined) reportCrash(stopReason(exit));
                else console.warn(`[lsp ${serverId}] The app lost the server: ${exit.lost}`);
                this.send({ key, method: 'shipwarden/serverExited', params: { code: exit.code } });
            }
            connection.dispose();
        });

        const rootUri = pathToFileURL(hostRoot).href;
        const folders = [{ uri: rootUri, name: path.basename(hostRoot) }];
        try {
            // These calls throw when the server stopped already and the connection is closed.
            connection.onRequest((method, params) => this.handleServerRequest(key, method, params, folders));
            connection.onNotification((method, params) => {
                if (FORWARDED_NOTIFICATIONS.has(method)) {
                    this.send({ key, method, params });
                } else if (method === 'window/logMessage' || method === 'window/showMessage') {
                    console.log(`[lsp ${serverId}] ${(params as { message?: string })?.message ?? ''}`);
                }
            });
            connection.listen();
            const result = await connection.sendRequest<InitializeResult>('initialize', {
                processId: process.pid,
                clientInfo: { name: 'ShipWarden' },
                rootUri,
                rootPath: hostRoot,
                workspaceFolders: folders,
                capabilities: CLIENT_CAPABILITIES,
                initializationOptions: command.initializationOptions
            });
            connection.sendNotification('initialized', {});
            server.info.capabilities = result.capabilities;
        } catch (error) {
            console.warn(`[lsp ${serverId}] The server did not start: ${error instanceof Error ? error.message : String(error)}`);
            // Wait a short time for the exit. Then the reason has the exit code and the output has the last stderr lines.
            const exit = await Promise.race([serverProcess.exit, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), EXIT_WAIT_MS))]);
            serverProcess.stop();
            if (exit?.lost !== undefined) throw new Error(exit.lost);
            reportCrash(exit ? stopReason(exit) : 'it did not answer the "initialize" request');
            return undefined;
        }
        this.servers.set(key, server);
        return server;
    }

    /** Answers the requests that a server sends to the client. */
    private handleServerRequest(key: string, method: string, params: unknown, folders: { uri: string; name: string }[]): unknown {
        switch (method) {
            case 'workspace/configuration':
                // ShipWarden has no server settings yet. Each server then uses its defaults.
                return ((params as { items?: unknown[] })?.items ?? []).map(() => null);
            case 'workspace/workspaceFolders':
                return folders;
            case 'workspace/diagnostic/refresh':
                this.send({ key, method, params });
                return null;
            case 'workspace/applyEdit':
                // The UI applies the edit to the models and the files. The server can send this during "workspace/executeCommand".
                return this.askUi(key, method, params, { applied: false, failureReason: 'The UI did not answer.' }, APPLY_EDIT_TIMEOUT_MS);
            default:
                // client/registerCapability, window/workDoneProgress/create and similar requests need no action.
                return null;
        }
    }

    private async stop(server: RunningServer): Promise<void> {
        this.servers.delete(server.info.key);
        const { connection } = server.process;
        try {
            await Promise.race([connection.sendRequest('shutdown'), new Promise(resolve => setTimeout(resolve, 1000))]);
            connection.sendNotification('exit').catch(() => undefined);
        } catch {
            // The server is not responding. Stop the process.
        }
        setTimeout(() => server.process.stop(), 500);
    }

    private get(key: string): RunningServer {
        const server = this.servers.get(key);
        if (!server) {
            throw new Error(`The language server "${key}" is not running.`);
        }
        return server;
    }
}
