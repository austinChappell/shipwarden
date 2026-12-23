import { changesFolder, parentPath, type FilesChangedEvent, type SaveBase } from '@shared/files';
import { isRemoteWorkspacePath, parseWorkspacePath } from '@shared/workspace-path';
import { saveHostProblem } from '../hosts/host-queries';
import { monaco } from './monaco';

interface Document {
    root: string;
    path: string;
    model: monaco.editor.ITextModel;
    /** The version of the model that matches the file on disk. */
    savedVersion: number;
    /** The text on disk that the model started from. A save on an SSH host fails when the file has a different text. */
    base: SaveBase;
    /** Increases at each save and at each read of the file. An older read that ends later does not change the model. */
    revision: number;
    /** The save that is running. The next save waits for it, because it replaces the text of that save. */
    saving?: Promise<void>;
    conflict?: SaveConflict;
    /** The file on the host that caused the conflict. */
    overwrite?: SaveBase;
}

/** A save that ShipWarden stopped, because the file changed on the host after the editor read it. */
export interface SaveConflict {
    /** True when the file does not exist on the host now. */
    deleted: boolean;
}

/** A `savedVersion` that no model has: the versions of Monaco start at 1. */
const NEVER_SAVED = 0;

type DirtyListener = (root: string, path: string, dirty: boolean) => void;

function key(root: string, path: string): string {
    return `${root}\0${path}`;
}

/**
 * Returns the URI of the model of a file. A file on an SSH host gets the scheme `sw-ssh`, so only the language servers of
 * that host get it (`filePathOf` in `lsp/file-uris.ts`). The host ID is in the path, because Monaco changes the case of an authority.
 */
export function modelUri(root: string, path: string): monaco.Uri {
    if (!isRemoteWorkspacePath(root)) return monaco.Uri.file(`${root}/${path}`);
    const target = parseWorkspacePath(root);
    return monaco.Uri.from({ scheme: 'sw-ssh', path: `/${target.host}${target.path}/${path}` });
}

/**
 * Keeps one Monaco model for each open file.
 * A model keeps its undo history when the user changes tabs.
 * When a file changes on disk and the user has no unsaved changes, the model loads the new content.
 * A save of a file on an SSH host checks the file on the host first. A different file gives a conflict (`conflictOf`).
 */
export class DocumentStore {
    private readonly documents = new Map<string, Document>();
    private readonly loading = new Map<string, Promise<Document>>();
    private readonly dirtyListeners = new Set<DirtyListener>();
    private readonly conflictListeners = new Set<() => void>();
    /** The number of open documents in each worktree. The store watches a worktree while it has open documents. */
    private readonly openCounts = new Map<string, number>();
    private readonly api = window.shipwarden.files;

    constructor() {
        this.api.onChanged(event => this.onFilesChanged(event));
    }

    async open(root: string, path: string): Promise<monaco.editor.ITextModel> {
        const id = key(root, path);
        const existing = this.documents.get(id);
        if (existing) {
            return existing.model;
        }
        let promise = this.loading.get(id);
        if (!promise) {
            promise = this.load(root, path);
            this.loading.set(id, promise);
            promise.finally(() => this.loading.delete(id));
        }
        return (await promise).model;
    }

    /** Returns the model of the file when the store has the file. Does not load the file. */
    get(root: string, path: string): monaco.editor.ITextModel | undefined {
        return this.documents.get(key(root, path))?.model;
    }

    isDirty(root: string, path: string): boolean {
        const document = this.documents.get(key(root, path));
        return !!document && document.model.getAlternativeVersionId() !== document.savedVersion;
    }

    /**
     * Saves the file. A file on an SSH host saves only when the host is connected and when the file on the host is the
     * file that the editor read. Else the changes stay in the editor. A conflict shows in the editor (`conflictOf`).
     * @throws An `Error` when ShipWarden did not save the file, but not for a conflict.
     */
    async save(root: string, path: string): Promise<void> {
        const document = this.documents.get(key(root, path));
        if (!document) {
            return;
        }
        if (!isRemoteWorkspacePath(root)) {
            const { model } = document;
            const version = model.getAlternativeVersionId();
            await this.api.write(root, path, model.getValue());
            document.revision++;
            // A rename during the save gives the document a new model with its own versions.
            if (document.model === model) document.savedVersion = version;
            this.emitDirty(document);
            return;
        }
        const previous = document.saving ?? Promise.resolve();
        const saving = previous.catch(() => undefined).then(() => this.saveRemote(document));
        document.saving = saving;
        await saving;
    }

    private async saveRemote(document: Document): Promise<void> {
        const { root, path, model } = document;
        if (model.isDisposed()) return;
        const problem = saveHostProblem(root, path);
        if (problem) throw new Error(problem);
        const version = model.getAlternativeVersionId();
        const text = model.getValue();
        const result = await this.api.save(root, path, text, document.base);
        document.revision++;
        // A rename during the save gave the document a new path and a new model. A conflict is then for the old path.
        const renamed = document.model !== model;
        if (result.status === 'conflict') {
            if (renamed) return;
            this.setConflict(document, { deleted: result.hash === null });
            // "Overwrite" replaces exactly this file. A newer change on the host gives a new conflict.
            document.overwrite = { hash: result.hash };
            return;
        }
        document.base = { hash: result.hash };
        if (!renamed) document.savedVersion = version;
        else if (document.model.getValue() === text) document.savedVersion = document.model.getAlternativeVersionId();
        this.setConflict(document, undefined);
        this.emitDirty(document);
    }

    /** Returns the conflict of the last save of the file. The same conflict is the same object. */
    conflictOf(root: string, path: string): SaveConflict | undefined {
        return this.documents.get(key(root, path))?.conflict;
    }

    /** Calls the listener when a conflict starts or ends. Returns a function that removes the listener. */
    onConflictChange(listener: () => void): () => void {
        this.conflictListeners.add(listener);
        return () => this.conflictListeners.delete(listener);
    }

    /** Saves the text of the editor over the file of the conflict. */
    async overwrite(root: string, path: string): Promise<void> {
        const document = this.documents.get(key(root, path));
        if (!document?.conflict || !document.overwrite) return;
        document.base = document.overwrite;
        await this.save(root, path);
    }

    /** Replaces the text of the editor with the file on the host. Undo gives the text of the user again. */
    async loadFromDisk(root: string, path: string): Promise<void> {
        const document = this.documents.get(key(root, path));
        if (!document) return;
        const version = document.model.getAlternativeVersionId();
        const revision = ++document.revision;
        const content = await this.api.read(root, path);
        // The user changed the text during the read. The conflict stays, so the user can select again.
        if (document.model.isDisposed() || document.revision !== revision || document.model.getAlternativeVersionId() !== version) return;
        this.replaceText(document, content);
    }

    private setConflict(document: Document, conflict: SaveConflict | undefined): void {
        if (document.conflict === conflict) return;
        document.conflict = conflict;
        if (!conflict) document.overwrite = undefined;
        this.conflictListeners.forEach(listener => listener());
    }

    /** Puts the text of the file on disk into the model. An edit operation keeps the undo history. setValue removes it. */
    private replaceText(document: Document, content: string): void {
        if (content !== document.model.getValue()) {
            document.model.pushEditOperations([], [{ range: document.model.getFullModelRange(), text: content }], () => null);
        }
        document.base = { text: content };
        document.savedVersion = document.model.getAlternativeVersionId();
        this.setConflict(document, undefined);
        this.emitDirty(document);
    }

    /** Removes the model. Unsaved changes are lost. */
    close(root: string, path: string): void {
        const id = key(root, path);
        const document = this.documents.get(id);
        if (!document) {
            return;
        }
        document.model.dispose();
        this.documents.delete(id);
        this.release(root);
    }

    /**
     * Moves the document of a renamed file to the new path. The undo history is lost, because the model of the new path
     * is a new model. A document with unsaved changes moves without a read of the file, so a link that drops cannot lose
     * the text. It keeps its `base` and its conflict, so the next save still finds the change of an agent.
     */
    async rename(root: string, from: string, to: string): Promise<void> {
        const document = this.documents.get(key(root, from));
        if (!document) {
            return;
        }
        if (!this.isDirty(root, from)) {
            this.close(root, from);
            await this.open(root, to);
            return;
        }
        this.close(root, to);
        const old = document.model;
        const text = old.getValue();
        const uri = modelUri(root, to);
        const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(text, undefined, uri);
        if (model.getValue() !== text) {
            model.pushEditOperations([], [{ range: model.getFullModelRange(), text }], () => null);
        }
        this.documents.delete(key(root, from));
        document.path = to;
        document.model = model;
        document.savedVersion = NEVER_SAVED;
        // A read of the old path that ends later does not change the new model.
        document.revision++;
        this.documents.set(key(root, to), document);
        this.track(document);
        old.dispose();
        this.emitDirty(document);
        if (document.conflict) this.conflictListeners.forEach(listener => listener());
    }

    /** Removes the models of all files in a root. Unsaved changes are lost. */
    closeRoot(root: string): void {
        for (const document of [...this.documents.values()]) {
            if (document.root === root) this.close(root, document.path);
        }
    }

    /**
     * Starts to watch the worktree of an open document. Without its own watch, the store gets change events
     * only while the file explorer shows the same worktree. An agent changes files also when the explorer is closed.
     */
    private retain(root: string): void {
        const count = this.openCounts.get(root) ?? 0;
        if (count === 0) {
            this.api.watch(root);
        }
        this.openCounts.set(root, count + 1);
    }

    private release(root: string): void {
        const count = (this.openCounts.get(root) ?? 1) - 1;
        if (count <= 0) {
            this.openCounts.delete(root);
            this.api.unwatch(root);
        } else {
            this.openCounts.set(root, count);
        }
    }

    onDirtyChange(listener: DirtyListener): () => void {
        this.dirtyListeners.add(listener);
        return () => this.dirtyListeners.delete(listener);
    }

    private async load(root: string, path: string): Promise<Document> {
        const content = await this.api.read(root, path);
        // A rename during the read can give this path a document with unsaved changes.
        const existing = this.documents.get(key(root, path));
        if (existing) return existing;
        const uri = modelUri(root, path);
        const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(content, undefined, uri);
        const document: Document = { root, path, model, savedVersion: model.getAlternativeVersionId(), base: { text: content }, revision: 0 };
        this.track(document);
        this.documents.set(key(root, path), document);
        this.retain(root);
        return document;
    }

    /** Tells the listeners when an edit starts or ends the unsaved changes of the document. */
    private track(document: Document): void {
        const { model } = document;
        const isDirty = () => model.getAlternativeVersionId() !== document.savedVersion;
        let wasDirty = isDirty();
        model.onDidChangeContent(() => {
            const dirty = isDirty();
            if (dirty !== wasDirty) {
                wasDirty = dirty;
                this.emitDirty(document);
            }
        });
    }

    private emitDirty(document: Document): void {
        const dirty = this.isDirty(document.root, document.path);
        this.dirtyListeners.forEach(listener => listener(document.root, document.path, dirty));
    }

    private async onFilesChanged(event: FilesChangedEvent): Promise<void> {
        for (const document of [...this.documents.values()]) {
            if (document.root !== event.root || !changesFolder(event, parentPath(document.path))) {
                continue;
            }
            if (this.isDirty(document.root, document.path)) {
                continue;
            }
            const revision = ++document.revision;
            let content: string;
            try {
                content = await this.api.read(document.root, document.path);
            } catch {
                // The file was deleted or is not readable now. Keep the last content.
                continue;
            }
            // The read takes time. Keep the text that the user typed during the read, and the text of a newer read or save.
            if (document.model.isDisposed() || document.revision !== revision || this.isDirty(document.root, document.path)) {
                continue;
            }
            if (content === document.model.getValue()) {
                document.base = { text: content };
                continue;
            }
            this.replaceText(document, content);
        }
    }
}

export const documents = new DocumentStore();
