import { execFile, spawn } from 'child_process';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

const run = promisify(execFile);

/** The target of test/remote-host/Dockerfile: sshd as PID 1, or systemd as PID 1. */
export type HostVariant = 'plain' | 'systemd';

const FOLDER = __dirname;

/** Runs a command and returns its stdout. Docker builds can take a few minutes. */
async function exec(command: string, args: string[], timeout = 600_000): Promise<string> {
    const { stdout } = await run(command, args, { timeout, maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
}

/** Runs a command with text on stdin. */
function execWithInput(command: string, args: string[], input: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', chunk => {
            stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', code => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} failed: ${stderr}`))));
        child.stdin.end(input);
    });
}

/** True when the Docker daemon answers. */
export async function dockerAvailable(): Promise<boolean> {
    try {
        await exec('docker', ['info', '--format', '{{.ServerVersion}}'], 20_000);
        return true;
    } catch {
        return false;
    }
}

/** One running test host, with a key and an SSH config file on this machine. */
export interface DockerHost {
    variant: HostVariant;
    /** The Host alias of the config file. */
    alias: string;
    /** The SSH config file with the alias. */
    configFile: string;
    /** The folder of the key, the config file, and the known hosts. */
    folder: string;
    port: number;
    /** Runs a command in the container as root. */
    exec(args: string[]): Promise<string>;
    stop(): Promise<void>;
}

/** Waits until sshd of the container accepts the test key. */
async function waitForSsh(configFile: string, alias: string): Promise<void> {
    const deadline = Date.now() + 90_000;
    let last = '';
    while (Date.now() < deadline) {
        try {
            await exec('ssh', ['-F', configFile, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', alias, 'true'], 15_000);
            return;
        } catch (error) {
            last = error instanceof Error ? error.message : String(error);
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }
    throw new Error(`sshd of the test host did not start: ${last}`);
}

/**
 * Builds the image of the variant, starts a container, and copies a new public key into it.
 * The container publishes port 22 on a free port of 127.0.0.1.
 */
export async function startDockerHost(variant: HostVariant): Promise<DockerHost> {
    const image = `shipwarden-remote-host:${variant}`;
    await exec('docker', ['build', '--quiet', '--target', variant, '--tag', image, FOLDER]);
    const systemdArgs =
        variant === 'systemd'
            ? ['--privileged', '--cgroupns=host', '--volume', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '--tmpfs', '/run', '--tmpfs', '/run/lock']
            : [];
    const id = await exec('docker', ['run', '--detach', '--rm', '--publish', '127.0.0.1::22', ...systemdArgs, image]);
    const stop = async () => {
        await exec('docker', ['rm', '--force', id], 60_000).catch(() => undefined);
    };
    try {
        const mapping = await exec('docker', ['port', id, '22/tcp']);
        const port = Number(/:(\d+)\s*$/m.exec(mapping)?.[1]);
        const folder = await mkdtemp(join(tmpdir(), `sw-remote-${variant}-`));
        const key = join(folder, 'id_ed25519');
        await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'shipwarden-test', '-f', key]);
        await execWithInput(
            'docker',
            [
                'exec',
                '--interactive',
                id,
                'sh',
                '-c',
                'install -d -m 700 -o tester -g tester /home/tester/.ssh && cat > /home/tester/.ssh/authorized_keys && chown tester:tester /home/tester/.ssh/authorized_keys && chmod 600 /home/tester/.ssh/authorized_keys'
            ],
            await readFile(`${key}.pub`, 'utf8')
        );
        const alias = `sw-test-${variant}`;
        const configFile = join(folder, 'config');
        await writeFile(configFile, hostConfig(alias, port, key, join(folder, 'known_hosts')));
        await waitForSsh(configFile, alias);
        return {
            variant,
            alias,
            configFile,
            folder,
            port,
            exec: args => exec('docker', ['exec', id, ...args], 60_000),
            stop: async () => {
                await stop();
                await rm(folder, { recursive: true, force: true });
            }
        };
    } catch (error) {
        await stop();
        throw error;
    }
}

/** Returns an SSH config block for the test host. Each test host gets its own known hosts file. */
export function hostConfig(alias: string, port: number, key: string, knownHosts: string, extra: string[] = []): string {
    return [
        `Host ${alias}`,
        // ssh uses the first value of each option, so the extra lines come first.
        ...extra.map(line => `  ${line}`),
        '  HostName 127.0.0.1',
        `  Port ${port}`,
        '  User tester',
        `  IdentityFile ${key}`,
        '  IdentitiesOnly yes',
        `  UserKnownHostsFile ${knownHosts}`,
        '  StrictHostKeyChecking accept-new',
        ''
    ].join('\n');
}
