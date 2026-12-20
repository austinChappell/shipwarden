/** The kinds of `ssh` errors that the app tells apart (`docs/ssh-hosts-design.md`, section 5). */
export type SshErrorKind = 'host-key' | 'permission-denied' | 'timeout' | 'unreachable' | 'other';

export interface SshError {
    kind: SshErrorKind;
    /** The message for the user. */
    message: string;
    /** The last line of the `ssh` output that tells the error. */
    detail: string;
    /** True when the user can correct the error in a terminal: accept the host key, or type a password or a code. */
    connectInTerminal: boolean;
}

/** `ssh` exits with 255 when it fails. Each other code comes from the command on the host. */
export const SSH_FAILURE_CODE = 255;

interface Rule {
    kind: SshErrorKind;
    pattern: RegExp;
}

/** The first rule that matches the output gives the kind. The host key rules come first, because their output is long. */
const RULES: Rule[] = [
    { kind: 'host-key', pattern: /REMOTE HOST IDENTIFICATION HAS CHANGED/ },
    { kind: 'host-key', pattern: /Host key verification failed/i },
    { kind: 'host-key', pattern: /No \S+ host key is known for/i },
    { kind: 'host-key', pattern: /host key for .* has changed/i },
    { kind: 'permission-denied', pattern: /Permission denied/i },
    { kind: 'permission-denied', pattern: /Too many authentication failures/i },
    { kind: 'permission-denied', pattern: /Authentication failed/i },
    { kind: 'timeout', pattern: /timed out/i },
    { kind: 'timeout', pattern: /Timeout, server .* not responding/i },
    { kind: 'unreachable', pattern: /Could not resolve hostname/i },
    { kind: 'unreachable', pattern: /Connection refused/i },
    { kind: 'unreachable', pattern: /No route to host/i },
    { kind: 'unreachable', pattern: /Network is unreachable/i },
    { kind: 'unreachable', pattern: /Connection closed by .* port|Connection reset by/i }
];

const MESSAGES: Record<SshErrorKind, (host: string) => string> = {
    'host-key': host =>
        `SSH cannot verify the host key of "${host}". The key is new, or it is not the same as the key in known_hosts. Click "Connect in terminal" and check the key.`,
    'permission-denied': host =>
        `SSH cannot log in to "${host}" without a prompt. Click "Connect in terminal" and type the password or the code, or add your key to the SSH agent.`,
    timeout: host => `The connection to "${host}" timed out. Make sure that the host is on and that this Mac can reach it (VPN or ProxyJump).`,
    unreachable: host => `SSH cannot reach "${host}". Make sure that the name is correct and that this Mac can reach the host (VPN or ProxyJump).`,
    other: host => `SSH cannot connect to "${host}".`
};

/** Returns the last line of the output that is not empty and not a warning of `ssh`. */
function lastLine(stderr: string): string {
    const lines = stderr
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !/^Warning: Permanently added/i.test(line));
    return lines.at(-1) ?? '';
}

/**
 * Returns the error of an `ssh` command, or undefined when `ssh` connected. A code that is not 255 comes from the command
 * on the host, so it is not an `ssh` error.
 */
export function parseSshError(host: string, code: number | null, stderr: string): SshError | undefined {
    const rule = RULES.find(item => item.pattern.test(stderr));
    if (code !== SSH_FAILURE_CODE && !(code === null && rule)) {
        return undefined;
    }
    const kind = rule?.kind ?? 'other';
    const detail = lastLine(stderr);
    const message = kind === 'other' && detail ? `${MESSAGES.other(host)} ${detail}` : MESSAGES[kind](host);
    return { kind, message, detail, connectInTerminal: kind === 'host-key' || kind === 'permission-denied' };
}

/**
 * Returns true when a message of `parseSshError` for this host tells the user to click "Connect in terminal". The
 * connection of a host keeps only the message, so Settings › Hosts uses this to show the button.
 */
export function sshMessageNeedsTerminal(host: string, message: string | undefined): boolean {
    return message === MESSAGES['host-key'](host) || message === MESSAGES['permission-denied'](host);
}
