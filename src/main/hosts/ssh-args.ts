import { createHash } from 'crypto';
import { lstat, mkdir, chmod } from 'fs/promises';
import { join } from 'path';
import { isSshAlias } from '@shared/hosts';

/** The `ssh` of macOS. The app does not use another `ssh` from the PATH. */
export const SSH_BINARY = '/usr/bin/ssh';

/** The time that the master connection stays open after the last channel closes. */
export const CONTROL_PERSIST = '10m';

/** The seconds between the keepalive messages. After 3 messages without an answer, `ssh` stops: about 45 seconds. */
export const SERVER_ALIVE_INTERVAL = 15;
export const SERVER_ALIVE_COUNT_MAX = 3;

/** The seconds that `ssh` waits for the TCP connection. */
export const CONNECT_TIMEOUT = 15;

/**
 * macOS accepts a socket path of at most 104 bytes, with the last zero byte. While `ssh` makes the master, it adds a
 * temporary suffix of 17 bytes to the path.
 */
const MAX_SOCKET_PATH_BYTES = 103;
const MASTER_SUFFIX_BYTES = 17;

/** The length of the socket name: a part of the SHA-256 of the alias. `%C` of ssh has 40 bytes and is too long. */
const CONTROL_NAME_BYTES = 12;

/**
 * Returns the folder of the ControlMaster sockets: `<app data>/ssh`.
 * When a socket path in that folder is too long, the folder is `/tmp/sw-<uid>-ssh-<hash>`. The temporary folder of
 * macOS (`$TMPDIR`) is long, so the function uses `/tmp`.
 */
export function sshControlFolder(appDataFolder: string, uid: number = process.getuid?.() ?? 0): string {
    const folder = join(appDataFolder, 'ssh');
    if (Buffer.byteLength(folder) + 1 + CONTROL_NAME_BYTES + MASTER_SUFFIX_BYTES <= MAX_SOCKET_PATH_BYTES) {
        return folder;
    }
    const hash = createHash('sha256').update(appDataFolder).digest('hex').slice(0, 8);
    return `/tmp/sw-${uid}-ssh-${hash}`;
}

/**
 * Returns the ControlPath of a host: a short hash of the alias, the config file, and the agent forwarding in the control
 * folder. `ssh` expands the `%` tokens in the path, so a `%` of the folder becomes `%%`.
 *
 * A master keeps the agent forwarding of its first connection, and sshd gives its agent socket to each later session.
 * So a host with agent forwarding gets a different master. A host without agent forwarding keeps the path of earlier
 * versions.
 */
export function sshControlPath(controlFolder: string, alias: string, configFile = '', agentForwarding = false): string {
    const key = `${alias.trim()}\0${configFile}${agentForwarding ? '\0agent' : ''}`;
    const name = createHash('sha256').update(key).digest('hex').slice(0, CONTROL_NAME_BYTES);
    return join(controlFolder, name).replaceAll('%', '%%');
}

/**
 * Makes the control folder with mode 0700.
 * @throws An `Error` when the path is a link or not a folder, or when another user owns it.
 */
export async function ensureSshControlFolder(folder: string, uid: number | undefined = process.getuid?.()): Promise<void> {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const stat = await lstat(folder);
    if (!stat.isDirectory()) {
        throw new Error(`The SSH control folder "${folder}" is not a folder. Remove it and try again.`);
    }
    if (uid !== undefined && stat.uid !== uid) {
        throw new Error(`Another user owns the SSH control folder "${folder}". Remove it and try again.`);
    }
    if ((stat.mode & 0o777) !== 0o700) {
        await chmod(folder, 0o700);
    }
}

/** The connection options of one host. */
export interface SshTarget {
    /** The SSH alias, `user@host`, or `user@host:port`. */
    alias: string;
    /** True to forward the SSH agent to the host. It is off by default. */
    agentForwarding: boolean;
    /** The folder of the ControlMaster sockets (`sshControlFolder`). */
    controlFolder: string;
    /** A config file in place of `~/.ssh/config`. Only the tests use it. */
    configFile?: string;
    /** The seconds that `ssh` waits for the connection. The default is `CONNECT_TIMEOUT`. Only the tests change it. */
    connectTimeout?: number;
}

const HOST_AND_PORT = /^((?:[^@\s:]+@)?)([^@\s:[\]]+):(\d{1,5})$/;

/**
 * Returns the destination argument of `ssh` for an alias. `user@host:port` becomes `ssh://user@host:port`, because
 * `ssh` does not read a port after a colon.
 * @throws An `Error` when the alias is empty, starts with "-", or has a space or a shell character.
 */
export function sshDestination(alias: string): string {
    const value = alias.trim();
    if (!isSshAlias(value)) {
        throw new Error(`The SSH host "${alias}" is not valid. Use an alias of ~/.ssh/config, user@host, or user@host:port.`);
    }
    const match = HOST_AND_PORT.exec(value);
    if (match) {
        const port = Number(match[3]);
        if (port < 1 || port > 65535) {
            throw new Error(`The port ${match[3]} of the SSH host "${alias}" is not valid. Use a port from 1 to 65535.`);
        }
        return `ssh://${match[1]}${match[2]}:${port}`;
    }
    return value;
}

/** Returns the `-o` options that each `ssh` command of a host gets (`docs/ssh-hosts-design.md`, section 5). */
export function sshOptions(target: SshTarget): string[] {
    const options = [
        'ControlMaster=auto',
        `ControlPath=${sshControlPath(target.controlFolder, target.alias, target.configFile, target.agentForwarding)}`,
        `ControlPersist=${CONTROL_PERSIST}`,
        `ServerAliveInterval=${SERVER_ALIVE_INTERVAL}`,
        `ServerAliveCountMax=${SERVER_ALIVE_COUNT_MAX}`,
        `ConnectTimeout=${target.connectTimeout ?? CONNECT_TIMEOUT}`,
        // No prompt for a password, a passphrase, or an unknown host key. The app never types into ssh.
        'BatchMode=yes',
        `ForwardAgent=${target.agentForwarding ? 'yes' : 'no'}`
    ];
    return [...(target.configFile ? ['-F', target.configFile] : []), ...options.flatMap(option => ['-o', option])];
}

/**
 * Returns the arguments of `ssh` that run one command on the host. `ssh` gives the command to the login shell of the
 * host, so quote each word of it with `shellQuote`.
 */
export function sshArgs(target: SshTarget, command: string): string[] {
    return [...sshOptions(target), '-T', sshDestination(target.alias), command];
}

/**
 * Returns the arguments of `ssh` for "Connect in terminal": the user types the password, the code, or the answer about
 * the host key. The command makes the master and keeps it open. The other commands then use the master with BatchMode.
 */
export function sshMasterArgs(target: SshTarget): string[] {
    return [
        ...(target.configFile ? ['-F', target.configFile] : []),
        ...[
            'ControlMaster=yes',
            `ControlPath=${sshControlPath(target.controlFolder, target.alias, target.configFile, target.agentForwarding)}`,
            `ControlPersist=${CONTROL_PERSIST}`
        ].flatMap(option => ['-o', option]),
        '-o',
        `ForwardAgent=${target.agentForwarding ? 'yes' : 'no'}`,
        '-N',
        sshDestination(target.alias)
    ];
}

/**
 * Returns the arguments of `ssh -O <operation>` for the master of a host. "check" exits with 0 when the master runs.
 * "exit" stops the master. Neither opens a new connection.
 */
export function sshControlArgs(target: SshTarget, operation: 'check' | 'exit'): string[] {
    return [
        ...(target.configFile ? ['-F', target.configFile] : []),
        '-o',
        `ControlPath=${sshControlPath(target.controlFolder, target.alias, target.configFile, target.agentForwarding)}`,
        '-O',
        operation,
        sshDestination(target.alias)
    ];
}

/** Returns the word in single quotes for a POSIX shell. */
export function shellQuote(word: string): string {
    return /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * Returns the environment of `ssh`: the environment of the app, with SSH_AUTH_SOCK of the login shell.
 * An app that starts from Finder gets the agent of launchd, but the shell profile can set another agent, for example
 * 1Password or Secretive.
 */
export function sshEnv(base: NodeJS.ProcessEnv, loginShellAuthSock: string | undefined): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...base };
    if (loginShellAuthSock) {
        env.SSH_AUTH_SOCK = loginShellAuthSock;
    }
    // BatchMode stops the prompts. These lines also stop a graphical askpass program.
    env.SSH_ASKPASS_REQUIRE = 'never';
    delete env.SSH_ASKPASS;
    return env;
}
