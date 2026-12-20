import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync } from 'fs';

/** Returns the user ID of this process. */
export function currentUid(): number {
    return process.getuid?.() ?? 0;
}

/**
 * Makes a folder that only this user can open (mode 0700).
 * A folder in `/tmp` can exist before, from another user. So the function checks the owner and the type.
 * @throws An `Error` when the path is a link or not a folder, or when another user owns the folder.
 */
export function ensurePrivateFolder(folder: string, uid = currentUid()): void {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const stat = lstatSync(folder);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`${folder} is not a folder. Remove it and try again.`);
    }
    if (stat.uid !== uid) {
        throw new Error(`Another user owns ${folder}. Remove it and try again.`);
    }
    if ((stat.mode & 0o077) !== 0) {
        chmodSync(folder, 0o700);
    }
}

/**
 * Reads the token of the runtime. Only this user can read the token file.
 * @throws An `Error` when the file does not exist, is empty, or other users can read or write it.
 */
export function readTokenFile(path: string, uid = currentUid()): string {
    let stat: ReturnType<typeof statSync>;
    try {
        stat = statSync(path);
    } catch {
        throw new Error(`The token file ${path} does not exist. Install the runtime again.`);
    }
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
        throw new Error(`The token file ${path} must be a file of this user with mode 0600.`);
    }
    const token = readFileSync(path, 'utf8').trim();
    if (!token) {
        throw new Error(`The token file ${path} is empty. Install the runtime again.`);
    }
    return token;
}
