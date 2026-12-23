import type { CliRequest, CliResult } from '@shared/cli';
import type { OpContext } from '../ops/ops-runner';
import type { CliHandler, CliRelayHost } from './cli-server';

/** Runs an operation. `OpsRunner` does it in the app. The tests give a fake. */
export interface OpsRun {
    run(name: string, input: Record<string, unknown>, context: OpContext): Promise<CliResult>;
}

/**
 * The commands of the `shipwarden` CLI. Each command is an operation of `src/shared/ops.ts`, so the CLI and the MCP
 * server run the same code with the same approvals.
 */
export class CliActions implements CliHandler {
    constructor(private readonly ops: OpsRun) {}

    handle(request: CliRequest, signal: AbortSignal, host?: CliRelayHost): Promise<CliResult> {
        return this.ops.run(request.command, request.args, { source: 'cli', cwd: request.cwd, signal, ...(host ? { host } : {}) });
    }
}
