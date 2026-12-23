/**
 * The paths of repositories and worktrees on other machines (`docs/ssh-hosts-design.md`, section 8).
 *
 * A local path is a plain absolute path of this Mac. A path on an SSH host is a URI with a fixed form:
 *
 * ```text
 * sw-ssh://<host id>/<absolute path on the host>
 * ```
 *
 * The host ID is the ID of an entry in `<app data>/hosts.json`. The path part is not percent-encoded: the URI keeps the
 * path of the host as it is. A local path never starts with `sw-ssh://`, so the stores keep their string keys.
 */

/** The scheme of a path on an SSH host. */
export const SSH_PATH_SCHEME = 'sw-ssh://';

/** The host ID of this Mac. */
export const LOCAL_HOST = 'local';

/** A repository or worktree path, with the host that has it. */
export interface WorkspacePath {
    /** `local` for this Mac. Else the ID of an entry in `hosts.json`. */
    host: typeof LOCAL_HOST | (string & {});
    /** The path on the host. */
    path: string;
}

/** The characters of a host ID. The ID is also a part of file names and URIs, so it has no other characters. */
const HOST_ID = /^[A-Za-z0-9_-]+$/;

/** Returns true when the text is a valid host ID for a path on an SSH host. `local` is not valid, because this Mac uses it. */
export function isHostId(value: string): boolean {
    return HOST_ID.test(value) && value !== LOCAL_HOST;
}

/** Returns true when the path is on an SSH host. The function does not check the rest of the URI. */
export function isRemoteWorkspacePath(pathOrUri: string): boolean {
    return pathOrUri.startsWith(SSH_PATH_SCHEME);
}

/**
 * Splits a repository or worktree path into its host and the path on that host.
 * A plain path is local. It does not change. A `sw-ssh://` URI must have a valid host ID and an absolute path.
 * @throws An `Error` when a `sw-ssh://` URI is not valid.
 */
export function parseWorkspacePath(pathOrUri: string): WorkspacePath {
    if (!isRemoteWorkspacePath(pathOrUri)) {
        return { host: LOCAL_HOST, path: pathOrUri };
    }
    const rest = pathOrUri.slice(SSH_PATH_SCHEME.length);
    const slash = rest.indexOf('/');
    if (slash < 0) {
        throw new Error(`The path "${pathOrUri}" has no path on the host. Use the form sw-ssh://<host id>/<absolute path>.`);
    }
    const host = rest.slice(0, slash);
    if (!isHostId(host)) {
        throw new Error(
            `The path "${pathOrUri}" has an incorrect host ID "${host}". A host ID has only letters, digits, "-", and "_", and it is not "${LOCAL_HOST}".`
        );
    }
    return { host, path: rest.slice(slash) };
}

/**
 * Makes the path of a repository or worktree from its host and the path on that host. It is the reverse of `parseWorkspacePath`.
 * @throws An `Error` when the host ID is not valid, or when a path on an SSH host is not absolute.
 */
export function workspacePath({ host, path }: WorkspacePath): string {
    if (host === LOCAL_HOST) {
        return path;
    }
    if (!isHostId(host)) {
        throw new Error(`The host ID "${host}" is not valid. A host ID has only letters, digits, "-", and "_".`);
    }
    if (!path.startsWith('/')) {
        throw new Error(`The path "${path}" on the host "${host}" is not absolute. Use a path that starts with "/".`);
    }
    return `${SSH_PATH_SCHEME}${host}${path}`;
}

/**
 * Returns true when the text is a valid key for a repository or a worktree: an absolute local path, or a valid
 * `sw-ssh://` URI. The stores use it to keep their valid entries.
 */
export function isWorkspacePathKey(value: string): boolean {
    if (!isRemoteWorkspacePath(value)) return value.startsWith('/');
    try {
        return parseWorkspacePath(value).path.startsWith('/');
    } catch {
        return false;
    }
}

/** Returns the host ID of a path on an SSH host. Returns undefined for a local path or a URI that is not valid. */
export function remoteHostOf(pathOrUri: string): string | undefined {
    if (!isRemoteWorkspacePath(pathOrUri)) return undefined;
    try {
        return parseWorkspacePath(pathOrUri).host;
    } catch {
        return undefined;
    }
}

/** Returns true when both paths are on the same host: both on this Mac, or both on one SSH host. */
export function onSameHost(a: string, b: string): boolean {
    return isRemoteWorkspacePath(a) === isRemoteWorkspacePath(b) && remoteHostOf(a) === remoteHostOf(b);
}

/**
 * Returns true when the caller is a worktree on an SSH host and the target is not on the same host, for example a
 * local worktree. An approval in a worktree on a host must not apply to work outside that host.
 */
export function outsideCallerHost(caller: string, target: string): boolean {
    const host = remoteHostOf(caller);
    return host !== undefined && remoteHostOf(target) !== host;
}

/** Returns the path on the host for a `sw-ssh://` URI, for the page to show. A local path does not change. */
export function pathOnHost(pathOrUri: string): string {
    if (!isRemoteWorkspacePath(pathOrUri)) return pathOrUri;
    try {
        return parseWorkspacePath(pathOrUri).path;
    } catch {
        return pathOrUri;
    }
}

/** Encodes a path for a URI as Monaco does: each character is escaped, but not letters, digits, "-", ".", "_", "~", and "/". */
function encodeUriPath(path: string): string {
    return path
        .split('/')
        .map(part => encodeURIComponent(part).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`))
        .join('/');
}

/** Decodes the path of a URI. A path that is not a valid encoded path does not change. */
function decodeUriPath(path: string): string {
    try {
        return decodeURIComponent(path);
    } catch {
        return path;
    }
}

/**
 * Returns the URI of a file on an SSH host, as the language features of the app use it: `sw-ssh:/<host id>/<path>`. It is
 * the text of the URI of the Monaco model of the file (`modelUri`). The host ID is in the path, because Monaco changes the
 * case of an authority. The path is percent-encoded, but the path of a `sw-ssh://` workspace path is not.
 */
export function remoteFileUri(host: string, path: string): string {
    return `sw-ssh:/${host}${encodeUriPath(path)}`;
}

/** Splits the URI of a file on an SSH host. It accepts `sw-ssh:/<host id>/<path>` and `sw-ssh://<host id>/<path>`. */
export function parseRemoteFileUri(uri: string): WorkspacePath | undefined {
    const match = /^sw-ssh:\/{1,2}([^/]+)(\/.*)$/.exec(uri);
    return match && isHostId(match[1]) ? { host: match[1], path: decodeUriPath(match[2]) } : undefined;
}

/** Returns the `file://` URI of an absolute path on an SSH host. */
export function hostFileUri(path: string): string {
    return `file://${encodeUriPath(path)}`;
}

/** Returns the path of a `file:///` URI. Returns undefined for another URI. */
export function parseHostFileUri(uri: string): string | undefined {
    return uri.startsWith('file:///') ? decodeUriPath(uri.slice('file://'.length)) : undefined;
}

/** The text of the views that remote worktrees do not have in phase 1 (`docs/ssh-hosts-design.md`, section 11). */
export const REMOTE_NOT_AVAILABLE = 'Not available for remote worktrees yet';
