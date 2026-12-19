import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { mkdtemp, readdir, readFile, rm } from 'fs/promises';
import { join, resolve } from 'path';
import { promisify } from 'util';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packRuntimePackage, readRuntimePackage, type RuntimeArch, type RuntimePackage } from '../../src/main/host-runtime/package';
import type { RuntimeHello } from '../../src/main/host-runtime/protocol';
import { runPreflight } from '../../src/main/hosts/preflight';
import { installRuntime, shortBuildId } from '../../src/main/hosts/runtime-install';
import { SSH_BINARY, sshArgs, sshControlPath, sshEnv, type SshTarget } from '../../src/main/hosts/ssh-args';
import { runSshCommand } from '../../src/main/hosts/ssh-command';
import { dockerAvailable, startDockerHost, type DockerHost, type HostVariant } from './docker-host';

/**
 * The integration tests of the runtime install against Docker hosts (docs/ssh-hosts-design.md, sections 4 and 11).
 * They need the runtime package of the CPU type of Docker. Make it with `npm run runtime:package -- <x64|arm64>`, or
 * set SHIPWARDEN_RUNTIME_PACKAGES to the folder of the packages. CI downloads the packages of the host-runtime job.
 */

const run = promisify(execFile);
const env = sshEnv(process.env, undefined);
const PACKAGES = process.env.SHIPWARDEN_RUNTIME_PACKAGES ?? resolve('dist/host-runtime');

/** Reads the package of a CPU type from the packages folder. */
async function loadPackage(arch: RuntimeArch): Promise<RuntimePackage> {
    const names = await readdir(PACKAGES).catch(() => [] as string[]);
    const name = names.find(item => item.startsWith('shipwarden-runtime-') && item.endsWith(`-linux-${arch}.tar.gz`));
    if (!name) {
        throw new Error(`${PACKAGES} has no runtime package for linux-${arch}. Run "npm run runtime:package -- ${arch}" and run npm run test:remote again.`);
    }
    return readRuntimePackage(await readFile(join(PACKAGES, name)));
}

/** Makes a package of a new build: the same files, with a changed runtime.js. */
function newBuild(pkg: RuntimePackage): RuntimePackage {
    const files = new Map(pkg.files);
    const runtime = files.get('runtime.js');
    if (!runtime) throw new Error('The package has no runtime.js.');
    files.set('runtime.js', { ...runtime, data: Buffer.concat([runtime.data, Buffer.from('\n// A new build for the test.\n')]) });
    const { manifest } = pkg;
    const { archive } = packRuntimePackage({
        version: manifest.version,
        arch: manifest.platform.replace('linux-', '') as RuntimeArch,
        nodeVersion: manifest.nodeVersion,
        protocol: manifest.protocol,
        files
    });
    return readRuntimePackage(archive);
}

/** A JSON-RPC connection to a daemon through `swr connect` over SSH. */
interface RuntimeLink {
    connection: MessageConnection;
    child: ChildProcessWithoutNullStreams;
    close(): Promise<void>;
}

function connect(target: SshTarget, folder: string): RuntimeLink {
    const child = spawn(SSH_BINARY, sshArgs(target, `${folder}/bin/swr connect`), { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    let stderr = '';
    child.stderr.on('data', chunk => {
        stderr += String(chunk);
    });
    // A closed stream does not end a pending request. So the test stops it here, with the error of swr connect.
    child.once('close', code => {
        if (code !== 0) console.error(`swr connect (${folder}) stopped with code ${code}: ${stderr.trim()}`);
        connection.dispose();
    });
    connection.listen();
    return {
        connection,
        child,
        close: async () => {
            connection.dispose();
            child.stdin.end();
            if (child.exitCode === null) await new Promise(done => child.once('close', done));
        }
    };
}

beforeAll(async () => {
    if (!(await dockerAvailable())) {
        throw new Error('Docker is not running. Start Docker Desktop (or the Docker daemon) and run npm run test:remote again.');
    }
});

describe.each<HostVariant>(['plain', 'systemd'])('the runtime install on the %s test host', variant => {
    let host: DockerHost;
    let target: SshTarget;
    let pkg: RuntimePackage;
    let home: string;
    const links: RuntimeLink[] = [];

    beforeAll(async () => {
        host = await startDockerHost(variant);
        target = { alias: host.alias, agentForwarding: false, controlFolder: await mkdtemp('/tmp/sw-ctl-'), configFile: host.configFile, connectTimeout: 10 };
        const preflight = await runPreflight(target, { env });
        const arch = preflight.preflight?.facts.architecture;
        if (!arch) throw new Error(`The test host has no runtime architecture: ${JSON.stringify(preflight)}`);
        pkg = await loadPackage(arch);
    });

    afterAll(async () => {
        await Promise.all(links.splice(0).map(link => link.close()));
        if (target) {
            // Stop the master of the target.
            await run(
                SSH_BINARY,
                [
                    '-F',
                    host.configFile,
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
            await rm(target.controlFolder, { recursive: true, force: true });
        }
        await host?.stop();
    });

    async function token(): Promise<string> {
        const result = await runSshCommand(target, 'cat ~/.shipwarden/host/token', { env });
        return result.stdout.trim();
    }

    it('installs the runtime with the shared Node binary', async () => {
        const result = await installRuntime(target, pkg, { env });
        home = result.home;
        expect(result).toMatchObject({ uploaded: true, uploadedNode: true, removed: [], home: '/home/tester' });
        const node = await runSshCommand(
            target,
            `${result.folder}/bin/node --version && readlink ${result.folder}/bin/node && stat -c %a ~/.shipwarden/host/token`,
            {
                env
            }
        );
        expect(node.stdout.trim().split('\n')).toEqual([`v${pkg.manifest.nodeVersion}`, `../../../node/${pkg.manifest.nodeVersion}/bin/node`, '600']);
    });

    it('sends nothing when the build is on the host', async () => {
        expect(await installRuntime(target, pkg, { env })).toMatchObject({ uploaded: false, uploadedNode: false, removed: [] });
    });

    it('installs a new build while the daemon of the old build keeps its session', async () => {
        const oldFolder = `${home}/.shipwarden/host/runtime/${shortBuildId(pkg.manifest)}`;
        const first = connect(target, oldFolder);
        links.push(first);
        const hello = await first.connection.sendRequest<RuntimeHello>('hello', { token: await token() });
        expect(hello.buildId).toBe(shortBuildId(pkg.manifest));
        const session = await first.connection.sendRequest<{ id: string }>('create', {
            options: { cwd: home, title: 'old build', cols: 80, rows: 24, command: 'sleep 600' },
            env: { SHELL: '/bin/sh', PATH: '/usr/bin:/bin', HOME: home }
        });
        await first.close();

        const next = newBuild(pkg);
        expect(shortBuildId(next.manifest)).not.toBe(shortBuildId(pkg.manifest));
        // The old folder is older than 14 days, but its daemon runs. So the install keeps it.
        await host.exec(['touch', '-d', '20 days ago', oldFolder]);
        const result = await installRuntime(target, next, { env });
        expect(result).toMatchObject({ uploaded: true, uploadedNode: false, removed: [] });

        const second = connect(target, oldFolder);
        links.push(second);
        const again = await second.connection.sendRequest<RuntimeHello>('hello', { token: await token() });
        expect(again.pid).toBe(hello.pid);
        const sessions = await second.connection.sendRequest<{ id: string }[]>('list');
        expect(sessions.map(item => item.id)).toContain(session.id);
        await second.connection.sendRequest('kill', session.id);
        await second.close();

        const newest = connect(target, result.folder);
        links.push(newest);
        const newHello = await newest.connection.sendRequest<RuntimeHello>('hello', { token: await token() });
        expect(newHello.buildId).toBe(shortBuildId(next.manifest));
        expect(newHello.pid).not.toBe(hello.pid);
        await newest.close();
    });
});
