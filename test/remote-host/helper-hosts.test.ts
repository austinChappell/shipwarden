import { type ChildProcess, spawn } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import { join, resolve } from 'path';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import { version } from '../../package.json';
import { connectHelper, releaseHelperHosts, type HelperConnection } from '../../src/main/helper/helper-link';
import { hostSessionLists } from '../../src/main/helper/host-sessions';
import { hostInstaller } from '../../src/main/hosts/host-installer';
import { HostStore } from '../../src/main/hosts/host-store';
import { readInstallId } from '../../src/main/hosts/install-id';
import { runPreflight } from '../../src/main/hosts/preflight';
import { HostRuntimeStore } from '../../src/main/hosts/runtime-store';
import { ensureSshControlFolder, sshControlFolder, type SshTarget } from '../../src/main/hosts/ssh-args';
import { runSshControl } from '../../src/main/hosts/ssh-command';
import { SshHosts } from '../../src/main/hosts/ssh-hosts';
import { TerminalRouter } from '../../src/main/hosts/terminal-router';
import type { WorkspaceHost } from '../../src/main/hosts/workspace-host';
import { dockerAvailable, startDockerHost, type DockerHost } from './docker-host';
import type { HelperCommand, HelperMessage } from './helper-program';
import { PACKAGES } from './runtime-package';

/**
 * The integration test of the SSH hosts of the background helper (docs/ARCHITECTURE.md, "Background helper"). The helper
 * code runs in a second process with plain Node, without Electron. This process has the hosts of the app. Both use one
 * app data folder, so they share the ControlMaster. It needs the runtime package (see runtime-install.test.ts).
 */

/** Runs a check again until it passes. */
async function until(check: () => boolean | Promise<boolean>, what: string, timeout = 60_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`Not in time: ${what}`);
        await new Promise(done => setTimeout(done, 100));
    }
}

/** `Omit` for each member of a union. */
type Command = HelperCommand extends infer C ? (C extends HelperCommand ? Omit<C, 'id'> : never) : never;

describe('the SSH hosts of the background helper in plain Node', () => {
    let docker: DockerHost;
    let userData: string;
    let program: string;
    let target: SshTarget;
    let child: ChildProcess;
    let app: SshHosts | undefined;
    let link: HelperConnection | undefined;
    const helperData: Record<string, string> = {};
    const appData: Record<string, string> = {};
    const answers = new Map<number, (message: Extract<HelperMessage, { type: 'answer' }>) => void>();
    let nextId = 0;

    const ask = <T>(command: Command): Promise<T> =>
        new Promise((done, fail) => {
            const id = ++nextId;
            answers.set(id, message => (message.error ? fail(new Error(message.error)) : done(message.result as T)));
            child.send({ ...command, id });
        });
    const helperStates = () => ask<Record<string, string>>({ type: 'states' });

    /** Makes the hosts of the app, as `services.ts` does. */
    async function startApp(): Promise<SshHosts> {
        const runtimes = new HostRuntimeStore({
            folder: join(userData, 'host-runtime'),
            localFolder: PACKAGES,
            version,
            ready: Promise.resolve(),
            token: async () => undefined
        });
        const controlFolder = sshControlFolder(userData);
        const hosts = new SshHosts({
            controlFolder,
            configFile: docker.configFile,
            installId: readInstallId(join(userData, 'install-id')),
            router: new TerminalRouter({ id: 'local' } as WorkspaceHost),
            events: {
                data: (id, data) => {
                    appData[id] = (appData[id] ?? '') + data;
                    link?.hosts.terminalData(id, data, 0);
                },
                exit: () => undefined,
                agentState: () => undefined
            },
            install: hostInstaller({ controlFolder, runtimes, log: message => console.log(`[app] ${message}`) })
        });
        hosts.sync(await new HostStore(join(userData, 'hosts.json')).list());
        return hosts;
    }

    beforeAll(async () => {
        if (!(await dockerAvailable())) {
            throw new Error('Docker is not running. Start Docker Desktop (or the Docker daemon) and run npm run test:remote again.');
        }
        userData = await mkdtemp('/tmp/sw-helper-');
        // The program must find the packages of node_modules, so it is in the repository. git ignores `out`.
        program = resolve('out/test-helper');
        const built = build({
            configFile: false,
            logLevel: 'warn',
            resolve: { alias: { '@shared': resolve('src/shared') } },
            build: {
                ssr: resolve('test/remote-host/helper-program.ts'),
                outDir: program,
                emptyOutDir: true,
                target: 'node24',
                rollupOptions: { output: { format: 'cjs', entryFileNames: 'helper.cjs' } }
            }
        });
        [docker] = await Promise.all([startDockerHost('plain'), built]);
        target = { alias: docker.alias, agentForwarding: false, controlFolder: sshControlFolder(userData), configFile: docker.configFile };
        await ensureSshControlFolder(target.controlFolder);
        const architecture = (await runPreflight(target)).preflight?.facts.architecture;
        if (!architecture) throw new Error('The test host has no runtime architecture.');
        // The helper must make its own login. The preflight check above left a master.
        await runSshControl(target, 'exit');
        await new HostStore(join(userData, 'hosts.json')).save({
            id: 'docker',
            alias: docker.alias,
            displayName: docker.alias,
            architecture,
            settings: { agentForwarding: false, appTools: true }
        });

        child = spawn(process.execPath, [join(program, 'helper.cjs'), userData, docker.configFile, PACKAGES, version], {
            stdio: ['ignore', 'inherit', 'inherit', 'ipc']
        });
        await new Promise<void>((ready, fail) => {
            child.once('exit', code => fail(new Error(`The helper program stopped (exit code ${code}).`)));
            child.on('message', (message: HelperMessage) => {
                if (message.type === 'ready') ready();
                else if (message.type === 'data') helperData[message.id] = (helperData[message.id] ?? '') + message.data;
                else {
                    answers.get(message.id)?.(message);
                    answers.delete(message.id);
                }
            });
        });
    });

    afterAll(async () => {
        link?.close();
        app?.dispose();
        child?.kill();
        if (target) await runSshControl(target, 'exit').catch(() => undefined);
        await docker?.stop();
        if (userData) await rm(userData, { recursive: true, force: true });
        if (program) await rm(program, { recursive: true, force: true });
    });

    it('connects both processes with one login, and moves the host between them', async () => {
        // The app is closed: the helper installs the runtime and starts an agent.
        await until(async () => (await helperStates()).docker === 'connected', 'the helper is connected', 120_000);
        const cwd = 'sw-ssh://docker/home/tester';
        const session = await ask<TerminalSession>({ type: 'create', cwd, command: 'cat' });
        expect(session.cwd).toBe(cwd);

        // sshd refuses each new login from now on. So the app can connect only through the master of the helper.
        await docker.exec(['mv', '/home/tester/.ssh/authorized_keys', '/home/tester/.ssh/off']);
        app = await startApp();
        const appHost = app.get('docker');
        if (!appHost) throw new Error('The app has no host.');
        await until(() => appHost.state === 'connected', 'the app is connected');
        expect(await helperStates()).toEqual({ local: 'connected', docker: 'connected' });

        // Both processes use one runtime: the app sees the session of the helper, and both get its output.
        expect((await appHost.terminals.list()).map(item => item.id)).toEqual([session.id]);
        appHost.terminals.write(session.id, 'hello-from-the-app\r');
        await until(() => [appData, helperData].every(data => (data[session.id] ?? '').includes('hello-from-the-app')), 'both processes have the output');

        // The app tells the helper that it is open. The helper closes only its own link.
        await releaseHelperHosts(join(userData, 'h.sock'));
        expect(await helperStates()).toEqual({ local: 'connected' });
        expect(appHost.state).toBe('connected');
        expect((await appHost.terminals.list())[0]).toMatchObject({ id: session.id, exited: false });

        // The phone server of the helper uses the host through the app: the list, the screen, the input, and the live output.
        const appHosts = app;
        link = await connectHelper(join(userData, 'h.sock'), {
            snapshot: async () => ({ projects: [], agents: [] }),
            approvePullRequest: async () => undefined,
            answerRun: async () => undefined,
            startOptions: async () => ({ repos: [], agents: [], tasks: [] }),
            startAgent: async () => Promise.reject(new Error('not used')),
            hostSessions: async () => {
                const configs = await new HostStore(join(userData, 'hosts.json')).list();
                const links = configs.map(config => ({ config, connection: appHosts.get(config.id)?.state ?? ('offline' as const) }));
                return hostSessionLists(links, { all: () => appHosts.list() });
            },
            hostReplay: id => appHost.terminals.replay(id),
            hostWrite: (id, data) => appHost.terminals.write(id, data),
            statusChanged: () => undefined
        });
        await link?.hello();
        expect(await ask<TerminalSession[]>({ type: 'phoneList' })).toEqual([expect.objectContaining({ id: session.id, cwd, exited: false })]);
        expect((await ask<TerminalReplay>({ type: 'phoneReplay', session: session.id })).data).toContain('hello-from-the-app');
        await ask({ type: 'phoneWrite', session: session.id, data: 'hello-from-the-phone\r' });
        await until(() => /\[app\].*hello-from-the-phone/s.test(helperData[session.id] ?? ''), 'the phone server has the output from the app');
        link?.close();
        link = undefined;

        // The app closes. The phone keeps the agent while no process is connected to the host.
        expect((await ask<TerminalSession[]>({ type: 'phoneList' })).map(item => item.id)).toEqual([session.id]);
        // The helper connects again through the same master and finds the session.
        app.dispose();
        app = undefined;
        await until(async () => (await helperStates()).docker === 'connected', 'the helper is connected again');
        const sessions = await ask<TerminalSession[]>({ type: 'list' });
        expect(sessions).toEqual([expect.objectContaining({ id: session.id, cwd, exited: false })]);
        expect((await ask<TerminalReplay>({ type: 'phoneReplay', session: session.id })).data).toContain('hello-from-the-phone');
    }, 240_000);
});
