import { remoteFileUri, remoteHostOf, parseRemoteFileUri, workspacePath } from '@shared/workspace-path';

/** The parts of a Monaco URI that give the path of a file. The path is not percent-encoded. */
interface FileUri {
    scheme: string;
    path: string;
}

/**
 * Returns the path of a file as the app uses it: a plain path for a file of this Mac, or a `sw-ssh://<host id>/<path>`
 * path for a file on an SSH host. It is the reverse of `modelUri`. Returns undefined for another URI.
 */
export function filePathOf(uri: FileUri): string | undefined {
    if (uri.scheme === 'file') return uri.path;
    if (uri.scheme !== 'sw-ssh') return undefined;
    // The parser reads the text of a URI, so the path is encoded first. Then a "%" in a file name stays.
    const slash = uri.path.indexOf('/', 1);
    const target = slash > 0 ? parseRemoteFileUri(remoteFileUri(uri.path.slice(1, slash), uri.path.slice(slash))) : undefined;
    return target && workspacePath(target);
}

/**
 * Returns true when a language server of the worktree can name the file. A server on an SSH host can name only the files
 * of that host. So a host cannot read or change a file of this Mac or of another host through an LSP message.
 */
export function isOnHostOf(root: string, uri: FileUri): boolean {
    const path = filePathOf(uri);
    // A server of this Mac can also use a URI that is not a file.
    if (path === undefined) return remoteHostOf(root) === undefined;
    return remoteHostOf(root) === remoteHostOf(path);
}
