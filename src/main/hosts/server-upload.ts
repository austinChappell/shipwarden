import type { ServerArchive } from '../lsp/server-install';
import { shellQuote } from './ssh-args';

/**
 * Returns the command that installs a language server on a host. It reads the archive on stdin. It checks the SHA-256,
 * unpacks the archive into a temporary folder, and renames that folder to
 * `<root>/<folder>`. `root` is `RuntimePaths.languageServers` of the host. A server that is running keeps its open files. An error keeps the old
 * server. The login shell of the user can be any shell, so the command runs the script with `sh -c`.
 */
export function serverUploadCommand(root: string, { folder, sha256 }: Pick<ServerArchive, 'folder' | 'sha256'>): string {
    if (!/^[a-z0-9-]+$/.test(folder)) throw new Error(`The folder name "${folder}" of the language server is not valid.`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('The SHA-256 of the language server is not valid.');
    if (!root.startsWith('/')) throw new Error(`The folder "${root}" on the host is not absolute.`);
    const script = [
        'set -e',
        `root=${shellQuote(root)}`,
        'mkdir -p "$root"',
        // An upload that stopped can leave its folder. Remove the folders that are older than one day.
        'find "$root" -maxdepth 1 -name ".install-*" -mmin +1440 -exec rm -rf {} + 2>/dev/null || true',
        'tmp=$(mktemp -d "$root/.install-XXXXXX")',
        `trap 'rm -rf "$tmp"' EXIT`,
        'cat > "$tmp/server.tgz"',
        `if ! printf "%s  %s\\n" ${sha256} "$tmp/server.tgz" | sha256sum -c - > /dev/null 2>&1; then`,
        '  echo "The SHA-256 of the language server is not correct after the upload." >&2',
        '  exit 3',
        'fi',
        'mkdir "$tmp/new"',
        'tar -xzf "$tmp/server.tgz" -C "$tmp/new"',
        `if [ -e "$root/${folder}" ]; then mv "$root/${folder}" "$tmp/old"; fi`,
        `mv "$tmp/new" "$root/${folder}"`
    ].join('\n');
    return `sh -c ${shellQuote(script)}`;
}
