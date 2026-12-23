import { spawn } from 'child_process';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';
import type { LspServerExit, LspServerProcess, LspServerStart, LspTransport } from './lsp-transport';
import { serverForLanguage, type ServerCommand } from './servers';

/** Runs the language servers on this Mac. Each server is a child process of the app and uses stdio. */
export class LocalLspTransport implements LspTransport {
    async resolve(languageId: string, root: string): Promise<ServerCommand | undefined> {
        return serverForLanguage(languageId)?.resolve(root);
    }

    async start({ root, command, onStderr }: LspServerStart): Promise<LspServerProcess> {
        const child = spawn(command.command, command.args, { cwd: root, env: { ...process.env, ...command.env }, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stderr.on('data', data => onStderr(String(data)));
        const exit = new Promise<LspServerExit>(resolve => {
            // "close" comes after "exit", when stderr is complete. Then the caller has all the output.
            child.on('close', (code, signal) => resolve({ code, signal }));
            // The process cannot start, for example because the command does not exist.
            child.on('error', error => resolve({ code: null, signal: null, startError: error.message }));
        });
        return {
            connection: createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin)),
            exit,
            stop: () => {
                child.kill();
            }
        };
    }
}
