import {
    ENABLE_LINGER_COMMAND,
    PREFLIGHT_AGENTS,
    type HostArchitecture,
    type HostFacts,
    type HostLibc,
    type HostPreflight,
    type PreflightAgent,
    type PreflightProblem
} from '@shared/hosts';
import type { SshTarget } from './ssh-args';
import { runSshCommand, type SshCommandOptions } from './ssh-command';
import type { SshError } from './ssh-errors';

/** The oldest glibc that the runtime supports. The CI builds pty.node on AlmaLinux 8, which has glibc 2.28. */
export const MIN_GLIBC = '2.28';

/** The prefix of the section lines of the preflight output. A line of a shell profile cannot match it by chance. */
const SECTION = '@@shipwarden-preflight:';

/**
 * The preflight script. The app sends it on stdin to `sh -s`, so the login shell of the host (for example fish) does
 * not read it. Each section starts with a line `@@shipwarden-preflight:<name>`. A command that fails gives an empty
 * section.
 */
export const PREFLIGHT_SCRIPT = `
s() { printf '\\n${SECTION}%s\\n' "$1"; }
s uname; uname -sm 2>/dev/null
s user; id -un 2>/dev/null
s home; printf '%s\\n' "$HOME"
s getconf; getconf GNU_LIBC_VERSION 2>/dev/null
s ldd; ldd --version 2>&1 | head -n 2
s git; git --version 2>/dev/null
s curl; command -v curl 2>/dev/null
s killuserprocesses
if command -v busctl >/dev/null 2>&1 && busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses 2>/dev/null; then :
else cat /etc/systemd/logind.conf /etc/systemd/logind.conf.d/*.conf /usr/lib/systemd/logind.conf.d/*.conf 2>/dev/null | grep -E '^[[:space:]]*KillUserProcesses[[:space:]]*='
fi
s linger; loginctl show-user "$(id -un)" -p Linger 2>/dev/null
# Agents often install into these folders. A shell without a login does not add them to the PATH.
PATH="$PATH:$HOME/.local/bin:$HOME/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.claude/local"
s agents; for a in ${PREFLIGHT_AGENTS.join(' ')}; do command -v "$a" >/dev/null 2>&1 && printf '%s\\n' "$a"; done
s end
`;

/** Splits the preflight output into its sections. Text before the first section (for example a banner) is ignored. */
export function preflightSections(output: string): Map<string, string> {
    const sections = new Map<string, string>();
    let name: string | undefined;
    let lines: string[] = [];
    const close = () => {
        if (name !== undefined) sections.set(name, lines.join('\n').trim());
    };
    for (const line of output.split(/\r?\n/)) {
        if (line.startsWith(SECTION)) {
            close();
            name = line.slice(SECTION.length).trim();
            lines = [];
        } else if (name !== undefined) {
            lines.push(line);
        }
    }
    close();
    return sections;
}

/** Returns the architecture of the runtime package for the machine of `uname -m`. */
export function architectureOf(machine: string): HostArchitecture | undefined {
    if (machine === 'x86_64' || machine === 'amd64') return 'x64';
    if (machine === 'aarch64' || machine === 'arm64') return 'arm64';
    return undefined;
}

/** Reads the C library from `getconf GNU_LIBC_VERSION` and `ldd --version`. */
export function parseLibc(getconf: string, ldd: string): HostLibc {
    const fromGetconf = /glibc\s+(\d+\.\d+)/i.exec(getconf);
    if (fromGetconf) return { kind: 'glibc', version: fromGetconf[1] };
    if (/musl/i.test(ldd)) {
        const version = /Version\s+(\d+\.\d+(?:\.\d+)?)/i.exec(ldd);
        return { kind: 'musl', ...(version ? { version: version[1] } : {}) };
    }
    if (/glibc|gnu libc/i.test(ldd)) {
        const version = /(\d+\.\d+)\s*$/m.exec(ldd.split('\n')[0] ?? '');
        return { kind: 'glibc', ...(version ? { version: version[1] } : {}) };
    }
    return { kind: 'unknown' };
}

/** Reads the git version from `git --version`, for example "git version 2.34.1" gives "2.34.1". */
export function parseGitVersion(text: string): string | undefined {
    return /git version (\d+(?:\.\d+)+)/.exec(text)?.[1];
}

/**
 * Reads the logind setting KillUserProcesses. `busctl` prints "b true" or "b false". The config files have
 * "KillUserProcesses=yes" lines, and the last line wins. The result is undefined when neither gives a value.
 */
export function parseKillUserProcesses(text: string): boolean | undefined {
    const busctl = /^b\s+(true|false)\s*$/m.exec(text);
    if (busctl) return busctl[1] === 'true';
    const lines = [...text.matchAll(/^\s*KillUserProcesses\s*=\s*(\S+)/gm)];
    const last = lines.at(-1)?.[1].toLowerCase();
    if (last === undefined) return undefined;
    return ['yes', 'true', '1', 'on'].includes(last);
}

/** Reads `loginctl show-user <user> -p Linger`. The result is undefined when the host has no logind. */
export function parseLinger(text: string): boolean | undefined {
    const match = /^Linger=(yes|no)\s*$/m.exec(text);
    return match ? match[1] === 'yes' : undefined;
}

/** Returns the facts of the preflight output. */
export function parsePreflight(output: string): HostFacts {
    const sections = preflightSections(output);
    const get = (name: string) => sections.get(name) ?? '';
    const [os = '', machine = ''] = get('uname').split(/\s+/);
    const architecture = architectureOf(machine);
    const gitVersion = parseGitVersion(get('git'));
    const killUserProcesses = parseKillUserProcesses(get('killuserprocesses'));
    const linger = parseLinger(get('linger'));
    const found = new Set(get('agents').split(/\s+/));
    return {
        os,
        machine,
        ...(architecture ? { architecture } : {}),
        libc: parseLibc(get('getconf'), get('ldd')),
        ...(gitVersion ? { gitVersion } : {}),
        curl: get('curl') !== '',
        ...(killUserProcesses !== undefined ? { killUserProcesses } : {}),
        ...(linger !== undefined ? { linger } : {}),
        user: get('user'),
        home: get('home'),
        agents: PREFLIGHT_AGENTS.filter((agent): agent is PreflightAgent => found.has(agent))
    };
}

/** Compares two versions such as "2.28" and "2.35". Returns a negative number when `a` is older. */
export function compareVersions(a: string, b: string): number {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

/** Returns the errors and the warnings of the facts of a host. */
export function checkHostFacts(facts: HostFacts): HostPreflight {
    const problems: PreflightProblem[] = [];
    const error = (code: PreflightProblem['code'], message: string) => problems.push({ level: 'error', code, message });
    if (facts.os !== 'Linux') {
        error('not-linux', `ShipWarden supports only Linux hosts. This host runs "${facts.os || 'an unknown system'}".`);
    } else {
        if (!facts.architecture) {
            error('architecture', `ShipWarden supports only x86_64 and aarch64 hosts. This host is "${facts.machine || 'unknown'}".`);
        }
        if (facts.libc.kind === 'musl') {
            error('musl', `This host uses musl libc (for example Alpine Linux). The ShipWarden runtime needs glibc ${MIN_GLIBC} or newer.`);
        } else if (facts.libc.kind === 'glibc' && facts.libc.version && compareVersions(facts.libc.version, MIN_GLIBC) < 0) {
            error(
                'old-glibc',
                `This host has glibc ${facts.libc.version}. The ShipWarden runtime needs glibc ${MIN_GLIBC} or newer (Debian 10, Ubuntu 20.04, RHEL 8, or newer).`
            );
        } else if (facts.libc.kind === 'unknown' || !facts.libc.version) {
            error('unknown-libc', `ShipWarden cannot find the glibc version of this host. The ShipWarden runtime needs glibc ${MIN_GLIBC} or newer.`);
        }
    }
    if (!facts.gitVersion) {
        error('no-git', 'Git is not installed on this host. Install git, and then check the host again.');
    }
    if (!facts.curl) {
        problems.push({
            level: 'warning',
            code: 'no-curl',
            message: 'curl is not installed on this host. Agents run, but ShipWarden does not show their states. Install curl to show them.'
        });
    }
    if (facts.killUserProcesses === true && facts.linger !== true) {
        problems.push({
            level: 'warning',
            code: 'kill-user-processes',
            message: 'Agents stop when you log out of the host. Run this command on the host to keep them alive.',
            command: ENABLE_LINGER_COMMAND
        });
    } else if (facts.linger === false) {
        problems.push({
            level: 'note',
            code: 'linger-off',
            message:
                'Linger is off for your user on this host. So systemd does not keep the runtime alive, and a logind setting can stop the agents when you log out. Run this command on the host to keep them alive.',
            command: ENABLE_LINGER_COMMAND
        });
    }
    if (facts.os === 'Linux' && facts.agents.length === 0) {
        problems.push({
            level: 'warning',
            code: 'no-agents',
            message: 'ShipWarden found no agent on this host (claude, codex, gemini, or opencode). Install an agent on the host to run it there.'
        });
    }
    return { facts, problems, ok: !problems.some(problem => problem.level === 'error') };
}

/** The result of `runPreflight`: the check, or the `ssh` error when the app cannot connect. */
export type PreflightOutcome = { preflight: HostPreflight; error?: undefined } | { preflight?: undefined; error: SshError };

/** Connects to the host and runs the preflight check (`docs/ssh-hosts-design.md`, sections 6, 9, and 12). */
export async function runPreflight(target: SshTarget, options: SshCommandOptions = {}): Promise<PreflightOutcome> {
    const result = await runSshCommand(target, 'sh -s', { ...options, input: PREFLIGHT_SCRIPT });
    if (result.error) {
        return { error: result.error };
    }
    return { preflight: checkHostFacts(parsePreflight(result.stdout)) };
}
