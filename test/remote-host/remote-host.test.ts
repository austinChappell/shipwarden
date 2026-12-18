import { execFile } from 'child_process';
import { appendFile, mkdtemp, rm } from 'fs/promises';
import { createServer, type Server } from 'net';
import { join } from 'path';
import { promisify } from 'util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runPreflight } from '../../src/main/hosts/preflight';
import { SSH_BINARY, sshControlPath, sshEnv, type SshTarget } from '../../src/main/hosts/ssh-args';
import { runSshCommand } from '../../src/main/hosts/ssh-command';
import { dockerAvailable, hostConfig, startDockerHost, type DockerHost, type HostVariant } from './docker-host';

const run = promisify(execFile);

/**
 * The integration tests of the SSH transport against Docker hosts (docs/ssh-hosts-design.md, section 11).
 * Run them with `npm run test:remote`. They need Docker. Without Docker, they fail, so that CI cannot skip them by mistake.
 */

const env = sshEnv(process.env, undefined);

/** A short control folder. The temporary folder of macOS is too long for a socket path. */
async function controlFolder(): Promise<string> {
    return mkdtemp('/tmp/sw-ctl-');
}

/** Stops the master of a target, if it runs. */
async function stopMaster(target: SshTarget): Promise<void> {
    await run(
        SSH_BINARY,
        [
            '-F',
            target.configFile ?? '',
            '-o',
            `ControlPath=${sshControlPath(target.controlFolder, target.alias, target.configFile)}`,
            '-O',
            'exit',
            target.alias
        ],
        {
            env
        }
    ).catch(() => undefined);
}

beforeAll(async () => {
    if (!(await dockerAvailable())) {
        throw new Error('Docker is not running. Start Docker Desktop (or the Docker daemon) and run npm run test:remote again.');
    }
});

describe.each<HostVariant>(['plain', 'systemd'])('the %s test host', variant => {
    let host: DockerHost;
    let target: SshTarget;

    beforeAll(async () => {
        host = await startDockerHost(variant);
        target = { alias: host.alias, agentForwarding: false, controlFolder: await controlFolder(), configFile: host.configFile, connectTimeout: 10 };
    });

    afterAll(async () => {
        if (target) {
            await stopMaster(target);
            await rm(target.controlFolder, { recursive: true, force: true });
        }
        await host?.stop();
    });

    it('runs a command and keeps the master for the next commands', async () => {
        const first = await runSshCommand(target, 'printf %s "$USER"', { env });
        expect(first).toMatchObject({ code: 0, stdout: 'tester' });
        expect(first.error).toBeUndefined();

        const check = await run(
            SSH_BINARY,
            ['-F', host.configFile, '-o', `ControlPath=${sshControlPath(target.controlFolder, target.alias, target.configFile)}`, '-O', 'check', target.alias],
            { env }
        );
        expect(check.stderr).toContain('Master running');

        const second = await runSshCommand(target, 'exit 3', { env });
        expect(second.code).toBe(3);
        expect(second.error).toBeUndefined();
    });

    it('gives the input to the command', async () => {
        const result = await runSshCommand(target, 'sh -s', { env, input: 'echo "it works"\n' });
        expect(result.stdout.trim()).toBe('it works');
    });

    it('reads the facts of the host in the preflight check', async () => {
        const outcome = await runPreflight(target, { env });
        expect(outcome.error).toBeUndefined();
        const preflight = outcome.preflight;
        expect(preflight?.ok).toBe(true);
        expect(preflight?.facts).toMatchObject({
            os: 'Linux',
            libc: { kind: 'glibc', version: '2.35' },
            curl: true,
            user: 'tester',
            home: '/home/tester',
            agents: ['claude']
        });
        expect(preflight?.facts.architecture).toMatch(/^(x64|arm64)$/);
        expect(preflight?.facts.gitVersion).toMatch(/^2\./);
        if (variant === 'systemd') {
            expect(preflight?.facts.linger).toBe(true);
            expect(preflight?.facts.killUserProcesses).toBe(false);
        } else {
            expect(preflight?.facts.linger).toBeUndefined();
        }
    });

    it('warns when logind stops the processes of the user and linger is off', async () => {
        if (variant !== 'plain') return;
        await host.exec(['sh', '-c', 'mkdir -p /etc/systemd && printf "[Login]\\nKillUserProcesses=yes\\n" > /etc/systemd/logind.conf']);
        try {
            const outcome = await runPreflight(target, { env });
            expect(outcome.preflight?.facts.killUserProcesses).toBe(true);
            expect(outcome.preflight?.problems.map(problem => problem.code)).toEqual(['kill-user-processes']);
        } finally {
            await host.exec(['rm', '-f', '/etc/systemd/logind.conf']);
        }
    });

    it('refuses a host without git', async () => {
        if (variant !== 'plain') return;
        await host.exec(['mv', '/usr/bin/git', '/usr/bin/git.off']);
        try {
            const outcome = await runPreflight(target, { env });
            expect(outcome.preflight).toMatchObject({ ok: false, problems: [{ code: 'no-git', level: 'error' }] });
        } finally {
            await host.exec(['mv', '/usr/bin/git.off', '/usr/bin/git']);
        }
    });
});

describe('the ssh errors', () => {
    let host: DockerHost;
    let folder: string;
    let server: Server | undefined;

    beforeAll(async () => {
        host = await startDockerHost('plain');
        folder = await controlFolder();
    });

    afterAll(async () => {
        server?.close();
        await rm(folder, { recursive: true, force: true });
        await host?.stop();
    });

    /** Adds a Host block to the config file of the test host and returns its target. */
    async function targetWith(alias: string, port: number, key: string, knownHosts: string, extra: string[] = []): Promise<SshTarget> {
        await appendFile(host.configFile, `\n${hostConfig(alias, port, key, knownHosts, extra)}`);
        return { alias, agentForwarding: false, controlFolder: folder, configFile: host.configFile, connectTimeout: 3 };
    }

    it('finds an unknown host key', async () => {
        const target = await targetWith('strict', host.port, join(host.folder, 'id_ed25519'), join(host.folder, 'empty_known_hosts'), [
            'StrictHostKeyChecking yes'
        ]);
        const result = await runSshCommand(target, 'true', { env });
        expect(result.error?.kind).toBe('host-key');
        expect(result.error?.connectInTerminal).toBe(true);
    });

    it('finds permission denied', async () => {
        const other = join(host.folder, 'other_key');
        await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', other]);
        const target = await targetWith('denied', host.port, other, join(host.folder, 'known_hosts'));
        const result = await runSshCommand(target, 'true', { env });
        expect(result.error?.kind).toBe('permission-denied');
    });

    it('finds a host that refuses the connection', async () => {
        const closed = await freePort();
        const target = await targetWith('refused', closed, join(host.folder, 'id_ed25519'), join(host.folder, 'known_hosts'));
        const result = await runSshCommand(target, 'true', { env });
        expect(result.error?.kind).toBe('unreachable');
    });

    it('finds a timeout', async () => {
        // A server that accepts the connection and never sends the SSH banner.
        server = createServer(() => {});
        await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        const target = await targetWith('silent', port, join(host.folder, 'id_ed25519'), join(host.folder, 'known_hosts'));
        const result = await runSshCommand(target, 'true', { env });
        expect(result.error?.kind).toBe('timeout');
    });
});

/** Returns a port of 127.0.0.1 that no process listens on. */
async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    await new Promise(resolve => server.close(resolve));
    return port;
}
