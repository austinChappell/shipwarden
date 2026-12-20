import { closeSync, openSync, renameSync, statSync, symlinkSync, unlinkSync } from 'fs';
import { connect, type Socket } from 'net';
import { dirname } from 'path';
import { ensurePrivateFolder } from './files';
import { agentSocketLink } from './protocol';

export interface BridgeOptions {
    socketPath: string;
    /** Starts the daemon on the socket. The bridge calls it only when no daemon listens. */
    startDaemon(): Promise<void>;
    /** The input from the app, normally `process.stdin`. */
    input: NodeJS.ReadableStream;
    /** The output to the app, normally `process.stdout`. */
    output: NodeJS.WritableStream;
    /** The time that the bridge waits for a new daemon. */
    timeoutMs?: number;
    /** The key of the agent link (the ID of the host entry of the app). Without a key, the bridge does not change a link. */
    agentKey?: string;
    /** The `SSH_AUTH_SOCK` of the SSH session, or undefined when `ssh` does not forward the agent. */
    agentSocket?: string;
}

/** A lock file older than this time is from a bridge that stopped. */
const STALE_LOCK_MS = 30_000;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Connects to a socket. Returns undefined when no process listens on it. */
export function tryConnect(socketPath: string): Promise<Socket | undefined> {
    return new Promise(resolve => {
        const socket = connect(socketPath);
        const onError = () => {
            socket.destroy();
            resolve(undefined);
        };
        socket.once('error', onError);
        socket.once('connect', () => {
            socket.off('error', onError);
            resolve(socket);
        });
    });
}

/**
 * Makes the lock file. Returns false when another bridge has the lock.
 * A lock file older than 30 seconds is from a bridge that stopped, so the function removes it.
 */
function takeLock(lockPath: string): boolean {
    try {
        closeSync(openSync(lockPath, 'wx', 0o600));
        return true;
    } catch {
        try {
            if (Date.now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS) {
                unlinkSync(lockPath);
            }
        } catch {
            // Another bridge removed the lock.
        }
        return false;
    }
}

function releaseLock(lockPath: string): void {
    try {
        unlinkSync(lockPath);
    } catch {
        // The lock file is already removed.
    }
}

/**
 * Connects to the daemon. When no daemon listens, it starts one and waits until it listens.
 * A lock file stops two bridges from starting two daemons at the same time.
 * @throws An `Error` when the socket folder is not a folder of this user, or when no daemon listens after the time limit.
 */
export async function connectToDaemon(options: Pick<BridgeOptions, 'socketPath' | 'startDaemon' | 'timeoutMs'>): Promise<Socket> {
    const deadline = Date.now() + (options.timeoutMs ?? 15_000);
    const lockPath = `${options.socketPath}.lock`;
    let started = false;
    // Check the folder before the first connect. The name of a folder in /tmp is not secret. Another user can make it
    // first and listen on the socket to get the token and the terminal input. Only this user can open the folder.
    ensurePrivateFolder(dirname(options.socketPath));
    while (Date.now() < deadline) {
        const socket = await tryConnect(options.socketPath);
        if (socket) {
            return socket;
        }
        if (!started && takeLock(lockPath)) {
            try {
                // Another bridge can start the daemon before this bridge has the lock.
                const existing = await tryConnect(options.socketPath);
                if (existing) {
                    return existing;
                }
                started = true;
                await options.startDaemon();
                while (Date.now() < deadline) {
                    const ready = await tryConnect(options.socketPath);
                    if (ready) {
                        return ready;
                    }
                    await sleep(50);
                }
            } finally {
                releaseLock(lockPath);
            }
        }
        await sleep(100);
    }
    throw new Error(`No runtime daemon listens on ${options.socketPath}. See the log of the runtime.`);
}

/**
 * Points the agent link of a host entry (`agentSocketLink`) to the SSH agent of this bridge. The change is atomic, so a
 * session never sees a missing link while the entry connects again. Without an agent, the function removes the link,
 * so the sessions of the entry do not use an agent that the user does not forward now. The links of the other entries
 * do not change.
 * The sessions read the link at each use. So an open session gets the new agent after each connect of its entry.
 */
export function updateAgentLink(socketPath: string, key: string, agentSocket: string | undefined): void {
    const link = agentSocketLink(socketPath, key);
    try {
        if (!agentSocket) {
            unlinkSync(link);
            return;
        }
        const temporary = `${link}.${process.pid}`;
        try {
            unlinkSync(temporary);
        } catch {
            // No old temporary link.
        }
        symlinkSync(agentSocket, temporary);
        renameSync(temporary, link);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || agentSocket) {
            process.stderr.write(`[runtime] ShipWarden cannot update the SSH agent link ${link}: ${(error as Error).message}\n`);
        }
    }
}

/**
 * Copies bytes between the daemon socket and the streams of the app, until one side closes.
 * The promise resolves when the connection ends.
 * @throws An `Error` when the bridge cannot connect to the daemon.
 */
export async function runBridge(options: BridgeOptions): Promise<void> {
    const socket = await connectToDaemon(options);
    // The folder of the socket exists now.
    if (options.agentKey) updateAgentLink(options.socketPath, options.agentKey, options.agentSocket);
    await new Promise<void>(resolve => {
        let ended = false;
        const end = () => {
            if (ended) {
                return;
            }
            ended = true;
            options.input.unpipe(socket);
            socket.unpipe(options.output as NodeJS.WritableStream);
            socket.destroy();
            resolve();
        };
        // When the app closes its side (for example, the SSH session ends), the pipe ends the socket. The daemon then
        // closes its side too, and the socket closes.
        options.input.once('close', () => socket.end());
        // The daemon stopped, or the connection ended.
        socket.once('close', end);
        socket.once('error', end);
        options.input.pipe(socket);
        socket.pipe(options.output as NodeJS.WritableStream, { end: false });
    });
}
