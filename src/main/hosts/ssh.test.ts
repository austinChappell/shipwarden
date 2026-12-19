import { mkdtemp, rm, stat, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostFacts } from '@shared/hosts';
import {
    checkHostFacts,
    compareVersions,
    parseKillUserProcesses,
    parseLibc,
    parseLinger,
    parsePreflight,
    PREFLIGHT_SCRIPT,
    preflightSections
} from './preflight';
import { ensureSshControlFolder, shellQuote, sshArgs, sshControlFolder, sshControlPath, sshDestination, sshEnv, sshMasterArgs } from './ssh-args';
import { includeFiles, parseSshConfigLines, readSshConfigHosts, type SshConfigFiles } from './ssh-config';
import { parseSshError } from './ssh-errors';

const target = { alias: 'build-box', agentForwarding: false, controlFolder: '/Users/me/Library/Application Support/ShipWarden/ssh' };

/** Returns the values of the `-o` options of an argument list. */
function optionsOf(args: string[]): string[] {
    return args.flatMap((arg, i) => (arg === '-o' ? [args[i + 1]] : []));
}

describe('sshArgs', () => {
    it('gives the ControlMaster, keepalive, and BatchMode options before the host and the command', () => {
        const args = sshArgs(target, 'uname -sm');
        expect(optionsOf(args)).toEqual([
            'ControlMaster=auto',
            `ControlPath=${sshControlPath(target.controlFolder, 'build-box')}`,
            'ControlPersist=10m',
            'ServerAliveInterval=15',
            'ServerAliveCountMax=3',
            'ConnectTimeout=15',
            'BatchMode=yes',
            'ForwardAgent=no'
        ]);
        expect(args.slice(-3)).toEqual(['-T', 'build-box', 'uname -sm']);
    });

    it('forwards the agent only when the host setting turns it on', () => {
        expect(optionsOf(sshArgs({ ...target, agentForwarding: true }, 'true'))).toContain('ForwardAgent=yes');
        expect(optionsOf(sshMasterArgs(target))).toContain('ForwardAgent=no');
    });

    it('gives a config file to the tests', () => {
        expect(sshArgs({ ...target, configFile: '/tmp/config' }, 'true').slice(0, 2)).toEqual(['-F', '/tmp/config']);
    });

    it('makes the master for "Connect in terminal" without BatchMode', () => {
        const args = sshMasterArgs(target);
        expect(optionsOf(args)).toContain('ControlMaster=yes');
        expect(optionsOf(args)).not.toContain('BatchMode=yes');
        expect(args.slice(-2)).toEqual(['-N', 'build-box']);
    });
});

describe('sshDestination', () => {
    it('keeps an alias and user@host', () => {
        expect(sshDestination(' build-box ')).toBe('build-box');
        expect(sshDestination('me@10.0.0.5')).toBe('me@10.0.0.5');
    });

    it('makes an ssh:// URL from user@host:port', () => {
        expect(sshDestination('me@box.example.com:2222')).toBe('ssh://me@box.example.com:2222');
        expect(sshDestination('box:22')).toBe('ssh://box:22');
    });

    it('refuses an option, a space, a shell character, and a wrong port', () => {
        expect(() => sshDestination('-oProxyCommand=x')).toThrow('is not valid');
        expect(() => sshDestination('a b')).toThrow('is not valid');
        expect(() => sshDestination('box;rm')).toThrow('is not valid');
        expect(() => sshDestination('')).toThrow('is not valid');
        expect(() => sshDestination('box:70000')).toThrow('port 70000');
    });
});

describe('sshControlFolder', () => {
    it('uses the app data folder when the socket path is short', () => {
        expect(sshControlFolder('/Users/me/Library/Application Support/ShipWarden', 501)).toBe('/Users/me/Library/Application Support/ShipWarden/ssh');
    });

    it('uses a short folder in /tmp when the socket path is too long', () => {
        const folder = sshControlFolder(`/Users/${'x'.repeat(40)}/Library/Application Support/ShipWarden`, 501);
        expect(folder).toMatch(/^\/tmp\/sw-501-ssh-[0-9a-f]{8}$/);
    });
});

describe('sshControlPath', () => {
    it('gives each host a short socket name that stays below the limit of macOS', () => {
        const folder = sshControlFolder('/Users/somebody-long/Library/Application Support/ShipWarden', 501);
        const path = sshControlPath(folder, 'build-box');
        expect(path).toMatch(/\/ssh\/[0-9a-f]{12}$/);
        // ssh adds 17 bytes while it makes the master.
        expect(Buffer.byteLength(path) + 17).toBeLessThan(104);
        expect(sshControlPath(folder, 'other')).not.toBe(path);
        expect(sshControlPath(folder, ' build-box ')).toBe(path);
    });

    it('gives a host with agent forwarding its own master, and keeps the old path without it', () => {
        const path = sshControlPath('/ssh', 'build-box');
        expect(sshControlPath('/ssh', 'build-box', '', false)).toBe(path);
        expect(sshControlPath('/ssh', 'build-box', '', true)).not.toBe(path);
        const target = { alias: 'build-box', agentForwarding: true, controlFolder: '/ssh' };
        expect(sshArgs(target, 'true')).toContain(`ControlPath=${sshControlPath('/ssh', 'build-box', '', true)}`);
        expect(sshMasterArgs(target)).toContain(`ControlPath=${sshControlPath('/ssh', 'build-box', '', true)}`);
    });

    it('escapes a % of the folder', () => {
        expect(sshControlPath('/a%b', 'x')).toMatch(/^\/a%%b\//);
    });
});

describe('ensureSshControlFolder', () => {
    let root: string | undefined;
    afterEach(async () => {
        if (root) await rm(root, { recursive: true, force: true });
    });

    it('makes the folder with mode 0700', async () => {
        root = await mkdtemp(join(tmpdir(), 'sw-ssh-'));
        const folder = join(root, 'ssh');
        await ensureSshControlFolder(folder);
        expect((await stat(folder)).mode & 0o777).toBe(0o700);
    });

    it('refuses a link', async () => {
        root = await mkdtemp(join(tmpdir(), 'sw-ssh-'));
        await writeFile(join(root, 'file'), '');
        await symlink(join(root, 'file'), join(root, 'link'));
        await expect(ensureSshControlFolder(join(root, 'link'))).rejects.toThrow();
    });
});

describe('shellQuote', () => {
    it('quotes only the words that need it', () => {
        expect(shellQuote('/home/me/repo')).toBe('/home/me/repo');
        expect(shellQuote('my repo')).toBe("'my repo'");
        expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    });
});

describe('sshEnv', () => {
    it('uses SSH_AUTH_SOCK of the login shell and stops askpass', () => {
        const env = sshEnv({ PATH: '/usr/bin', SSH_AUTH_SOCK: '/launchd/agent', SSH_ASKPASS: '/x' }, '/Users/me/.1password/agent.sock');
        expect(env.SSH_AUTH_SOCK).toBe('/Users/me/.1password/agent.sock');
        expect(env.SSH_ASKPASS).toBeUndefined();
        expect(env.SSH_ASKPASS_REQUIRE).toBe('never');
        expect(env.PATH).toBe('/usr/bin');
    });

    it('keeps SSH_AUTH_SOCK of the app when the login shell has none', () => {
        expect(sshEnv({ SSH_AUTH_SOCK: '/launchd/agent' }, undefined).SSH_AUTH_SOCK).toBe('/launchd/agent');
    });
});

describe('parseSshError', () => {
    it('finds an unknown host key', () => {
        const error = parseSshError(
            'box',
            255,
            'No ED25519 host key is known for box and you have requested strict checking.\r\nHost key verification failed.\r\n'
        );
        expect(error).toMatchObject({ kind: 'host-key', connectInTerminal: true, detail: 'Host key verification failed.' });
    });

    it('finds a changed host key', () => {
        const stderr = '@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@\nHost key verification failed.\n';
        expect(parseSshError('box', 255, stderr)?.kind).toBe('host-key');
    });

    it('finds permission denied', () => {
        const error = parseSshError(
            'box',
            255,
            "Warning: Permanently added 'box' (ED25519) to the list of known hosts.\nme@box: Permission denied (publickey,password).\n"
        );
        expect(error).toMatchObject({ kind: 'permission-denied', connectInTerminal: true, detail: 'me@box: Permission denied (publickey,password).' });
        expect(error?.message).toContain('Connect in terminal');
    });

    it('finds a timeout', () => {
        expect(parseSshError('box', 255, 'ssh: connect to host 10.0.0.9 port 22: Operation timed out\n')?.kind).toBe('timeout');
        expect(parseSshError('box', 255, 'ssh: connect to host 10.0.0.9 port 22: Connection timed out\n')?.kind).toBe('timeout');
        expect(parseSshError('box', 255, 'Connection timed out during banner exchange\n')?.kind).toBe('timeout');
        expect(parseSshError('box', 255, 'Timeout, server box not responding.\n')?.kind).toBe('timeout');
    });

    it('finds a host that it cannot reach', () => {
        expect(parseSshError('box', 255, 'ssh: Could not resolve hostname box: nodename nor servname provided, or not known\n')).toMatchObject({
            kind: 'unreachable',
            connectInTerminal: false
        });
        expect(parseSshError('box', 255, 'ssh: connect to host box port 22: Connection refused\n')?.kind).toBe('unreachable');
    });

    it('gives the last line for another error', () => {
        const error = parseSshError('box', 255, 'kex_exchange_identification: read: Something new\n');
        expect(error).toMatchObject({ kind: 'other', detail: 'kex_exchange_identification: read: Something new' });
        expect(error?.message).toContain('Something new');
    });

    it('ignores the exit code of the command on the host', () => {
        expect(parseSshError('box', 0, '')).toBeUndefined();
        expect(parseSshError('box', 1, 'grep: Permission denied')).toBeUndefined();
    });
});

/** A fake file system for the config parser. */
function fakeFiles(files: Record<string, string>): SshConfigFiles {
    return {
        readFile: async path => {
            if (!(path in files)) throw new Error(`ENOENT ${path}`);
            return files[path];
        },
        readDir: async folder =>
            Object.keys(files)
                .filter(path => path.startsWith(`${folder}/`) && !path.slice(folder.length + 1).includes('/'))
                .map(path => path.slice(folder.length + 1))
    };
}

describe('parseSshConfigLines', () => {
    it('reads "Keyword value", "Keyword=value", quotes, and comments', () => {
        expect(parseSshConfigLines('# comment\nHost a "b c"\n  HostName=10.0.0.1\n\nINCLUDE  config.d/*')).toEqual([
            { keyword: 'host', args: ['a', 'b c'] },
            { keyword: 'hostname', args: ['10.0.0.1'] },
            { keyword: 'include', args: ['config.d/*'] }
        ]);
    });
});

describe('readSshConfigHosts', () => {
    const home = '/Users/me';

    it('reads the Host lines without the patterns', async () => {
        const files = fakeFiles({
            '/Users/me/.ssh/config': 'Host *\n  ServerAliveInterval 30\nHost build-box gpu-?? !bastion\n  HostName 10.0.0.5\nHost *.corp web-1\nMatch host x\n'
        });
        expect(await readSshConfigHosts({ home, files })).toEqual(['build-box', 'web-1']);
    });

    it('reads the Include files in order, with ~, relative paths, globs, and no duplicates', async () => {
        const files = fakeFiles({
            '/Users/me/.ssh/config': 'Include ~/.orbstack/ssh/config config.d/*\nHost main\nInclude /etc/ssh/extra.conf\n',
            '/Users/me/.orbstack/ssh/config': 'Host orb\n',
            '/Users/me/.ssh/config.d/b-work': 'Host work main\n',
            '/Users/me/.ssh/config.d/a-home': 'Host home\n',
            '/Users/me/.ssh/config.d/.hidden': 'Host hidden\n',
            '/etc/ssh/extra.conf': 'Host extra\n'
        });
        expect(await readSshConfigHosts({ home, files })).toEqual(['orb', 'home', 'work', 'main', 'extra']);
    });

    it('stops a loop of Include files', async () => {
        const files = fakeFiles({ '/Users/me/.ssh/config': 'Host a\nInclude config\n' });
        expect(await readSshConfigHosts({ home, files })).toEqual(['a']);
    });

    it('gives no hosts when the file does not exist', async () => {
        expect(await readSshConfigHosts({ home, files: fakeFiles({}) })).toEqual([]);
    });

    it('gives no files for a glob in a folder that does not exist', async () => {
        const files: SshConfigFiles = {
            readFile: async () => '',
            readDir: async () => {
                throw new Error('ENOENT');
            }
        };
        expect(await includeFiles('nothing/*', home, files)).toEqual([]);
    });
});

/** Returns the preflight output of the sections, as the script prints it. */
function preflightOutput(sections: Record<string, string>): string {
    return `Welcome to the host!\n${Object.entries(sections)
        .map(([name, text]) => `\n@@shipwarden-preflight:${name}\n${text}`)
        .join('')}\n@@shipwarden-preflight:end\n`;
}

const ubuntu = {
    uname: 'Linux x86_64',
    user: 'me',
    home: '/home/me',
    getconf: 'glibc 2.35',
    ldd: 'ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35\nCopyright (C) 2022 Free Software Foundation, Inc.',
    git: 'git version 2.34.1',
    curl: '/usr/bin/curl',
    killuserprocesses: 'b false',
    linger: 'Linger=no',
    agents: 'claude\nopencode'
};

describe('parsePreflight', () => {
    it('reads the facts of an Ubuntu host', () => {
        expect(parsePreflight(preflightOutput(ubuntu))).toEqual({
            os: 'Linux',
            machine: 'x86_64',
            architecture: 'x64',
            libc: { kind: 'glibc', version: '2.35' },
            gitVersion: '2.34.1',
            curl: true,
            killUserProcesses: false,
            linger: false,
            user: 'me',
            home: '/home/me',
            agents: ['claude', 'opencode']
        });
    });

    it('reads a host without systemd, git, curl, or agents', () => {
        const facts = parsePreflight(preflightOutput({ ...ubuntu, uname: 'Linux aarch64', git: '', curl: '', killuserprocesses: '', linger: '', agents: '' }));
        expect(facts).toMatchObject({ architecture: 'arm64', curl: false, agents: [] });
        expect(facts.gitVersion).toBeUndefined();
        expect(facts.killUserProcesses).toBeUndefined();
        expect(facts.linger).toBeUndefined();
    });

    it('splits the sections and ignores the text before them', () => {
        const sections = preflightSections('banner\n@@shipwarden-preflight:a\n one \n@@shipwarden-preflight:b\n');
        expect([...sections]).toEqual([
            ['a', 'one'],
            ['b', '']
        ]);
    });

    it('has a section in the script for each fact', () => {
        for (const name of Object.keys(ubuntu)) {
            expect(PREFLIGHT_SCRIPT).toContain(`s ${name}`);
        }
    });
});

describe('parseLibc', () => {
    it('reads glibc from getconf or from ldd', () => {
        expect(parseLibc('glibc 2.28', '')).toEqual({ kind: 'glibc', version: '2.28' });
        expect(parseLibc('', 'ldd (GNU libc) 2.17')).toEqual({ kind: 'glibc', version: '2.17' });
    });

    it('reads musl', () => {
        expect(parseLibc('', 'musl libc (x86_64)\nVersion 1.2.4')).toEqual({ kind: 'musl', version: '1.2.4' });
    });

    it('gives unknown for other output', () => {
        expect(parseLibc('', 'sh: ldd: not found')).toEqual({ kind: 'unknown' });
    });
});

describe('parseKillUserProcesses and parseLinger', () => {
    it('reads busctl and the logind config files', () => {
        expect(parseKillUserProcesses('b true')).toBe(true);
        expect(parseKillUserProcesses('b false')).toBe(false);
        expect(parseKillUserProcesses('KillUserProcesses=no\n  KillUserProcesses = yes')).toBe(true);
        expect(parseKillUserProcesses('')).toBeUndefined();
    });

    it('reads loginctl', () => {
        expect(parseLinger('Linger=yes')).toBe(true);
        expect(parseLinger('Linger=no')).toBe(false);
        expect(parseLinger('Failed to connect to bus')).toBeUndefined();
    });
});

describe('checkHostFacts', () => {
    // Linger is on, so the good host gets no note.
    const facts: HostFacts = { ...parsePreflight(preflightOutput(ubuntu)), linger: true };

    it('accepts a good host', () => {
        expect(checkHostFacts(facts)).toMatchObject({ ok: true, problems: [] });
    });

    it('refuses macOS, another architecture, musl, and an old glibc', () => {
        expect(checkHostFacts({ ...facts, os: 'Darwin' }).problems.map(p => p.code)).toEqual(['not-linux']);
        expect(checkHostFacts({ ...facts, machine: 'riscv64', architecture: undefined }).problems.map(p => p.code)).toEqual(['architecture']);
        const musl = checkHostFacts({ ...facts, libc: { kind: 'musl', version: '1.2.4' } });
        expect(musl.ok).toBe(false);
        expect(musl.problems[0].message).toContain('musl libc');
        const old = checkHostFacts({ ...facts, libc: { kind: 'glibc', version: '2.17' } });
        expect(old.ok).toBe(false);
        expect(old.problems[0]).toMatchObject({ code: 'old-glibc' });
        expect(old.problems[0].message).toContain('glibc 2.17');
        expect(old.problems[0].message).toContain('2.28 or newer');
        expect(checkHostFacts({ ...facts, libc: { kind: 'glibc', version: '2.28' } }).ok).toBe(true);
    });

    it('refuses a host without git', () => {
        expect(checkHostFacts({ ...facts, gitVersion: undefined })).toMatchObject({ ok: false, problems: [{ code: 'no-git', level: 'error' }] });
    });

    it('warns about curl, logind, and agents', () => {
        const result = checkHostFacts({ ...facts, curl: false, killUserProcesses: true, linger: false, agents: [] });
        expect(result.ok).toBe(true);
        expect(result.problems.map(p => p.code)).toEqual(['no-curl', 'kill-user-processes', 'no-agents']);
        expect(result.problems[1].command).toBe('loginctl enable-linger');
    });

    it('does not warn about logind when linger is on', () => {
        expect(checkHostFacts({ ...facts, killUserProcesses: true, linger: true }).problems).toEqual([]);
    });

    it('gives the linger command as a note when linger is off and logind does not stop the agents', () => {
        const result = checkHostFacts({ ...facts, killUserProcesses: false, linger: false });
        expect(result.ok).toBe(true);
        expect(result.problems).toMatchObject([{ code: 'linger-off', level: 'note', command: 'loginctl enable-linger' }]);
        expect(checkHostFacts({ ...facts, killUserProcesses: undefined, linger: undefined }).problems).toEqual([]);
    });
});

describe('compareVersions', () => {
    it('compares each number', () => {
        expect(compareVersions('2.28', '2.28')).toBe(0);
        expect(compareVersions('2.9', '2.28')).toBeLessThan(0);
        expect(compareVersions('2.35', '2.28')).toBeGreaterThan(0);
    });
});
