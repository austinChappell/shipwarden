import { URI } from 'monaco-editor/base/common/uri.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostConnectionState, HostStatus } from '@shared/hosts';
import type { LspInstallState, LspServerMessage } from '@shared/lsp';

type Provider = Record<string, (...args: unknown[]) => Promise<unknown>>;

const state = vi.hoisted(() => ({
    models: [] as unknown[],
    providers: {} as Record<string, Provider>,
    markers: new Map<string, { message: string }[]>(),
    opener: undefined as { openCodeEditor(source: unknown, resource: unknown, position?: unknown): boolean } | undefined
}));

class FakeModel {
    private readonly onDispose: (() => void)[] = [];
    disposed = false;
    constructor(
        readonly uri: URI,
        private text: string
    ) {}
    getValue = () => this.text;
    isDisposed = () => this.disposed;
    onDidChangeContent = () => ({ dispose: () => undefined });
    onWillDispose = (listener: () => void) => {
        this.onDispose.push(listener);
        return { dispose: () => undefined };
    };
    pushStackElement = () => undefined;
    pushEditOperations = (_before: unknown, edits: { text: string }[]) => {
        this.text = edits[0].text;
    };
}

vi.mock('../editor/monaco', async () => {
    const { URI: Uri } = await import('monaco-editor/base/common/uri.js');
    const defaults = { setModeConfiguration: () => undefined };
    return {
        monaco: {
            Uri,
            MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
            typescript: { typescriptDefaults: defaults, javascriptDefaults: defaults },
            editor: {
                registerCommand: () => undefined,
                registerEditorOpener: (opener: typeof state.opener) => {
                    state.opener = opener;
                },
                getModels: () => state.models,
                getModel: (uri: URI) => (state.models as FakeModel[]).find(model => model.uri.toString() === uri.toString()) ?? null,
                onDidCreateModel: () => undefined,
                setModelMarkers: (model: FakeModel, _owner: string, markers: { message: string }[]) => state.markers.set(model.uri.toString(), markers)
            },
            // Each "register…Provider" call keeps its provider by name.
            languages: new Proxy(
                {},
                {
                    get: (_target, name: string) =>
                        name.startsWith('register') ? (_selector: unknown, provider: Provider) => Object.assign(state.providers, { [name]: provider }) : {}
                }
            )
        }
    };
});

const documents = vi.hoisted(() => ({ open: vi.fn(async () => undefined), get: vi.fn(() => undefined), isDirty: vi.fn(() => false), save: vi.fn() }));
vi.mock('../editor/documents', () => ({ documents }));

let onMessage: (message: LspServerMessage) => void = () => undefined;
let onHosts: (list: HostStatus[]) => void = () => undefined;
let onInstall: (state: LspInstallState) => void = () => undefined;
const lsp = {
    ensure: vi.fn(async (root: string, languageId: string) => ({ key: `${languageId}:${root}`, serverId: languageId, root, capabilities: {} })),
    missing: vi.fn(async (): Promise<unknown> => undefined),
    install: vi.fn(async () => undefined),
    request: vi.fn(async (): Promise<unknown> => null),
    notify: vi.fn(),
    respond: vi.fn(),
    onMessage: (listener: typeof onMessage) => {
        onMessage = listener;
    },
    onInstallState: (listener: typeof onInstall) => {
        onInstall = listener;
    }
};
const files = {
    read: vi.fn(async () => 'let a = 1;'),
    write: vi.fn(async () => undefined),
    save: vi.fn(async (): Promise<unknown> => ({ status: 'saved', hash: 'h' })),
    readExternal: vi.fn(async () => 'text')
};
vi.stubGlobal('window', {
    shipwarden: {
        lsp,
        files,
        hosts: {
            onChanged: (listener: typeof onHosts) => {
                onHosts = listener;
            }
        }
    }
});

const { LspBridge } = await import('./bridge');
const { missingServers } = await import('./missing-servers');

const ROOT = 'sw-ssh://Box/srv/app';
const FILE = 'sw-ssh:/Box/srv/app/src/a.ts';
const KEY = `typescript:${ROOT}`;
const connect = (connection: HostConnectionState) => onHosts([{ config: { id: 'Box', displayName: 'Box' }, connection } as unknown as HostStatus]);
const settle = () => new Promise(resolve => setTimeout(resolve));
const range = { start: { line: 0, character: 4 }, end: { line: 0, character: 5 } };
const opened = () => lsp.notify.mock.calls.filter(call => call[1] === 'textDocument/didOpen').map(call => call[2].textDocument.uri);
const definition = () =>
    state.providers.registerDefinitionProvider.provideDefinition(state.models[0], { lineNumber: 1, column: 1 }) as Promise<{ uri: URI }[] | null>;

describe('LspBridge for a worktree on an SSH host', () => {
    let bridge: InstanceType<typeof LspBridge>;
    beforeEach(async () => {
        vi.clearAllMocks();
        state.markers.clear();
        state.models = [new FakeModel(URI.parse(FILE), 'let a = 1;')];
        bridge = new LspBridge();
        await settle();
        bridge.setRoots(['/r/app', ROOT]);
        await settle();
    });

    it('opens the file on the server of the host and shows its diagnostics', () => {
        expect(lsp.ensure).toHaveBeenCalledWith(ROOT, 'typescript');
        expect(opened()).toEqual([FILE]);
        onMessage({ key: KEY, method: 'textDocument/publishDiagnostics', params: { uri: FILE, diagnostics: [{ range, message: 'Not a string.' }] } });
        expect(state.markers.get(FILE)?.map(marker => marker.message)).toEqual(['Not a string.']);
    });

    it('goes to a definition on the host, and opens it in the worktree', async () => {
        const target = 'sw-ssh:/Box/srv/app/src/b.ts';
        // A server on a host must not lead to a file of this Mac or of another host.
        lsp.request.mockResolvedValueOnce([
            { uri: target, range },
            { uri: 'file://localhost/r/app/secret.ts', range },
            { uri: 'sw-ssh:/other/srv/app/c.ts', range }
        ]);
        const links = await definition();
        expect(links?.map(link => link.uri.toString())).toEqual([target]);
        expect(documents.open.mock.calls).toEqual([[ROOT, 'src/b.ts']]);
        expect(files.readExternal).not.toHaveBeenCalled();

        const opener = vi.fn();
        bridge.setOpener(opener);
        expect(state.opener?.openCodeEditor(undefined, URI.parse(target), { lineNumber: 3, column: 2 })).toBe(true);
        expect(opener).toHaveBeenCalledWith(ROOT, 'src/b.ts', 3, 2);
    });

    it('stops when the link drops, and starts again after the reconnect', async () => {
        connect('connected');
        await settle();
        const other = 'sw-ssh:/Box/srv/app/src/late.ts';
        onMessage({ key: KEY, method: 'textDocument/publishDiagnostics', params: { uri: FILE, diagnostics: [{ range, message: 'Old.' }] } });
        onMessage({ key: KEY, method: 'textDocument/publishDiagnostics', params: { uri: other, diagnostics: [{ range, message: 'Old.' }] } });
        onMessage({ key: KEY, method: 'shipwarden/serverExited', params: { code: null } });
        connect('reconnecting');
        expect(state.markers.get(FILE)).toEqual([]);
        expect(await definition()).toBeNull();

        // A file that opens now does not start a server.
        vi.clearAllMocks();
        state.models.push(new FakeModel(URI.parse(other), ''));
        bridge.setRoots(['/r/app', ROOT]);
        await settle();
        expect(lsp.ensure).not.toHaveBeenCalled();

        connect('connected');
        await settle();
        expect(opened()).toEqual([FILE, other]);
        // The diagnostics from before the drop are not valid now.
        expect(state.markers.get(other)).toBeUndefined();

        // Another change of the host list does not open the files again.
        vi.clearAllMocks();
        connect('connected');
        await settle();
        expect(opened()).toEqual([]);
    });

    it('tracks a file again when its try started before the host connected', async () => {
        const uri = 'sw-ssh:/Box/srv/app/src/early.ts';
        state.models = [new FakeModel(URI.parse(uri), '')];
        let refuse: (error: Error) => void = () => undefined;
        lsp.ensure.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    refuse = reject;
                })
        );
        bridge.setRoots([ROOT]);
        await settle();
        vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined);
        connect('connected');
        refuse(new Error('The host is not connected.'));
        await settle();
        expect(opened()).toContain(uri);
    });

    it('changes only the files of the host, and does not replace a file that an agent changed', async () => {
        const edit = (uri: string) => ({ changes: { [uri]: [{ range, newText: 'b' }] } });
        expect(await bridge.applyWorkspaceEdit(edit('sw-ssh:/Box/srv/app/src/b.ts'), ROOT)).toEqual({ applied: true });
        expect(files.save).toHaveBeenCalledWith(ROOT, 'src/b.ts', 'let b = 1;', { text: 'let a = 1;' });

        files.save.mockResolvedValueOnce({ status: 'conflict', hash: 'x' });
        const conflict = await bridge.applyWorkspaceEdit(edit('sw-ssh:/Box/srv/app/src/b.ts'), ROOT);
        expect(conflict).toMatchObject({ applied: false, failureReason: expect.stringContaining('changed on the host') });

        files.save.mockClear();
        for (const uri of ['file://localhost/r/app/a.ts', 'sw-ssh:/other/srv/app/a.ts']) {
            expect((await bridge.applyWorkspaceEdit(edit(uri), ROOT)).applied).toBe(false);
        }
        onMessage({ key: KEY, method: 'workspace/applyEdit', id: 7, params: { edit: edit('file://localhost/r/app/a.ts') } });
        await settle();
        expect(lsp.respond).toHaveBeenCalledWith(7, expect.objectContaining({ applied: false }));
        expect(files.write).not.toHaveBeenCalled();
        expect(files.save).not.toHaveBeenCalled();
    });

    it('installs a missing server on the host and shows the state of that host', async () => {
        const uri = 'sw-ssh:/Box/srv/app/main.go';
        state.models = [new FakeModel(URI.parse(uri), '')];
        const server = { serverId: 'gopls', name: 'gopls', host: { id: 'Box', name: 'Box' }, install: { description: '', source: '', folder: '' } };
        lsp.ensure.mockResolvedValueOnce(undefined as never);
        lsp.missing.mockResolvedValueOnce(server);
        bridge.setRoots([ROOT]);
        await settle();
        expect(missingServers.get(ROOT, 'go')?.server).toBe(server);

        lsp.install.mockImplementationOnce(async () => {
            onInstall({ serverId: 'gopls', hostId: 'Box', status: 'running', step: 'Sending' });
            expect(missingServers.get(ROOT, 'go')?.install?.step).toBe('Sending');
        });
        await bridge.install(server);
        await settle();
        expect(lsp.install).toHaveBeenCalledWith('gopls', 'Box');
        expect(missingServers.has(ROOT, 'go')).toBe(false);
        expect(opened()).toContain(uri);
    });
});

describe('LspBridge for a local worktree', () => {
    it('uses the file URIs and a plain write as before', async () => {
        vi.clearAllMocks();
        state.models = [new FakeModel(URI.file('/r/app/a.ts'), '')];
        const bridge = new LspBridge();
        await settle();
        bridge.setRoots(['/r/app', ROOT]);
        await settle();
        expect(lsp.ensure.mock.calls).toEqual([['/r/app', 'typescript']]);
        expect(opened()).toEqual(['file:///r/app/a.ts']);
        const edit = { changes: { 'file:///r/app/b.ts': [{ range, newText: 'b' }] } };
        expect(await bridge.applyWorkspaceEdit(edit, '/r/app')).toEqual({ applied: true });
        expect(files.write).toHaveBeenCalledWith('/r/app', 'b.ts', 'let b = 1;');
        expect(files.save).not.toHaveBeenCalled();
    });
});
