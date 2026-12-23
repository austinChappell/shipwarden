import { hostFileUri, parseHostFileUri, parseRemoteFileUri, remoteFileUri } from '@shared/workspace-path';

/** The fields of LSP messages that have a URI. */
const URI_FIELDS = new Set(['uri', 'targetUri', 'rootUri', 'oldUri', 'newUri', 'scopeUri', 'baseUri', 'target', 'href']);

/** The fields of LSP messages whose value is an object with URIs as keys. */
const URI_KEY_FIELDS = new Set(['changes', 'relatedDocuments']);

/**
 * The fields that the mapping does not change:
 * - `data` and `arguments`: only the server reads them. The app sends them back as they are.
 * - `text` and `newText`: the text of a file.
 * - `initializationOptions` and `capabilities`: they have no URI of a file.
 */
const OPAQUE_FIELDS = new Set(['data', 'arguments', 'text', 'newText', 'initializationOptions', 'capabilities']);

type MapUri = (uri: string) => string;

function mapValue(value: unknown, map: MapUri): unknown {
    if (Array.isArray(value)) return value.map(item => mapValue(item, map));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, item]): [string, unknown] => {
            if (OPAQUE_FIELDS.has(key)) return [key, item];
            if (typeof item === 'string') return [key, URI_FIELDS.has(key) ? map(item) : item];
            const mapped = mapValue(item, map);
            if (!URI_KEY_FIELDS.has(key) || !mapped || typeof mapped !== 'object' || Array.isArray(mapped)) return [key, mapped];
            return [key, Object.fromEntries(Object.entries(mapped).map(([uri, entry]) => [map(uri), entry]))];
        })
    );
}

/**
 * Returns an LSP message of the app for a server on an SSH host. Each `sw-ssh:` URI of the host becomes a `file://` URI.
 * A `file://` URI already has a path on the host, for example the `rootUri` of `LspManager`. It does not change.
 */
export function toHostMessage<T>(message: T, hostId: string): T {
    return mapValue(message, uri => {
        const file = parseRemoteFileUri(uri);
        return file?.host === hostId ? hostFileUri(file.path) : uri;
    }) as T;
}

/** Returns an LSP message of a server on an SSH host for the app. Each `file://` URI becomes a `sw-ssh:` URI (`remoteFileUri`). */
export function toAppMessage<T>(message: T, hostId: string): T {
    return mapValue(message, uri => {
        const path = parseHostFileUri(uri);
        return path === undefined ? uri : remoteFileUri(hostId, path);
    }) as T;
}
