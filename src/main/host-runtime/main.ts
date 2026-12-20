/**
 * The entry point of the runtime on an SSH host (`swr`). See `docs/ssh-hosts-design.md`, sections 4 to 7.
 *
 * Commands:
 * - `swr daemon [socket]`: the long-lived process. It is the PTY host server with the worktree methods.
 * - `swr connect [socket]`: copies bytes between the daemon socket and stdin and stdout. It starts the daemon first
 *   when no daemon listens. The app runs this command through SSH.
 * - `swr mcp [socket]`: the stdio MCP server of an agent session. It sends the messages of the agent with the token in
 *   `SHIPWARDEN_MCP_TOKEN` to the relay socket of the daemon (section 7).
 * - `swr cli <args>`: the `shipwarden` command on the host. It reads `~/.shipwarden/cli.json`, which the daemon writes,
 *   and sends the request to the relay socket of the daemon (section 7).
 *
 * Without a socket, the runtime uses the socket of its build in the socket folder of the user.
 */
import { createHash } from 'crypto';
import { readFileSync, unlinkSync } from 'fs';
import { homedir, userInfo } from 'os';
import { dirname, join } from 'path';
import { runBridge } from './bridge';
import { startRuntimeDaemon } from './daemon';
import { currentUid } from './files';
import { MCP_TOKEN_ENV } from '@shared/mcp';
import { daemonEnv, launchDaemon } from './launch';
import { runMcpShim } from './mcp-shim';
import { runCli } from '../../cli/run';
import { AGENT_KEY_ENV, relaySocketPath, RUNTIME_BUILD_ID_LENGTH, runtimeLogPath, runtimeSocketPath } from './protocol';

const USAGE = 'Usage: swr daemon [socket] | swr connect [socket] | swr mcp [socket] | swr cli <args>';

/** The version of the app that built this runtime. The build replaces the value. */
declare const __SHIPWARDEN_VERSION__: string | undefined;
const VERSION = typeof __SHIPWARDEN_VERSION__ === 'string' ? __SHIPWARDEN_VERSION__ : 'dev';

function log(message: string): void {
    console.log(`${new Date().toISOString()} [runtime] ${message}`);
}

/**
 * Returns the build ID of this runtime. It is in `manifest.json` next to the script.
 * A development build has no manifest. Then the ID is a hash of the script.
 */
function buildIdOf(script: string): string {
    try {
        const manifest = JSON.parse(readFileSync(join(dirname(script), 'manifest.json'), 'utf8')) as { buildId?: unknown };
        if (typeof manifest.buildId === 'string' && /^[0-9a-f]+$/.test(manifest.buildId)) {
            return manifest.buildId.slice(0, RUNTIME_BUILD_ID_LENGTH);
        }
    } catch {
        // No manifest. Use the hash of the script.
    }
    try {
        return createHash('sha256').update(readFileSync(script)).digest('hex').slice(0, RUNTIME_BUILD_ID_LENGTH);
    } catch {
        return '0'.repeat(RUNTIME_BUILD_ID_LENGTH);
    }
}

const script = process.argv[1];
const [command, socketArg] = process.argv.slice(2);
const home = homedir();
const uid = currentUid();
const buildId = buildIdOf(script);
const socketPath = socketArg || runtimeSocketPath(home, uid, buildId);

if (command === 'daemon') {
    runDaemon();
} else if (command === 'connect') {
    runConnect();
} else if (command === 'mcp') {
    runMcp();
} else if (command === 'cli') {
    // All arguments after "cli" go to the CLI. The CLI sets the exit code.
    void runCli(process.argv.slice(3));
} else {
    console.error(USAGE);
    process.exit(2);
}

function runDaemon(): void {
    let stop: () => void = () => undefined;
    function exit(code: number): void {
        stop();
        try {
            unlinkSync(socketPath);
        } catch {
            // The socket file is already removed.
        }
        process.exit(code);
    }
    process.on('SIGTERM', () => {
        log('The daemon got SIGTERM. The daemon stops.');
        exit(0);
    });
    process.on('SIGINT', () => {
        log('The daemon got SIGINT. The daemon stops.');
        exit(0);
    });
    // The daemon has no terminal. A write to a closed pipe must not stop it.
    process.on('SIGPIPE', () => undefined);
    process.on('uncaughtException', error => log(`Uncaught error: ${error.stack ?? error.message}`));

    startRuntimeDaemon({
        socketPath,
        buildId,
        home,
        uid,
        swrPath: join(dirname(script), 'bin', 'swr'),
        version: VERSION,
        onIdle: reason => {
            log(`${reason} The daemon stops.`);
            exit(0);
        }
    }).then(
        server => {
            stop = () => server.stop();
            log(`Listening on ${socketPath} (pid ${process.pid}, build ${buildId}).`);
        },
        error => {
            log(`The daemon did not start: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
    );
}

function runConnect(): void {
    const logPath = runtimeLogPath(home, buildId);
    runBridge({
        socketPath,
        input: process.stdin,
        output: process.stdout,
        // The daemon can live longer than this SSH session. So the sessions of the host entry use a link to the agent of
        // the newest bridge of the entry.
        agentKey: process.env[AGENT_KEY_ENV] || undefined,
        agentSocket: process.env.SSH_AUTH_SOCK || undefined,
        startDaemon: async () => {
            const way = await launchDaemon({
                command: { node: process.execPath, script, socketPath, buildId, logPath, env: daemonEnv(process.env) },
                user: userInfo().username,
                log: message => process.stderr.write(`[runtime] ${message}\n`)
            });
            process.stderr.write(`[runtime] The bridge started the daemon with ${way}.\n`);
        }
    }).then(
        // Exit after the last bytes are on stdout.
        () => process.stdout.write('', () => process.exit(0)),
        error => {
            // The app reads stderr of the SSH command and shows this message.
            process.stderr.write(`[runtime] ${error instanceof Error ? error.message : String(error)} Log: ${logPath}\n`);
            process.exit(1);
        }
    );
}

function runMcp(): void {
    // The agent reads only JSON-RPC on stdout. A write to a closed pipe must not stop the shim with an error.
    process.stdout.on('error', () => process.exit(0));
    runMcpShim({
        input: process.stdin,
        output: process.stdout,
        socketPath: relaySocketPath(socketPath, buildId),
        token: process.env[MCP_TOKEN_ENV] || undefined
    }).then(
        () => process.stdout.write('', () => process.exit(0)),
        error => {
            process.stderr.write(`[runtime] ${error instanceof Error ? error.message : String(error)}\n`);
            process.exit(1);
        }
    );
}
