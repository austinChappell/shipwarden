import type { HostArchitecture, HostConfig } from '@shared/hosts';
import { runPreflight } from './preflight';
import { installRuntime } from './runtime-install';
import type { HostRuntimeStore } from './runtime-store';
import { ensureSshControlFolder, type SshTarget } from './ssh-args';

export interface HostInstallerOptions {
    /** The folder of the ControlMaster sockets (`sshControlFolder`). */
    controlFolder: string;
    runtimes: Pick<HostRuntimeStore, 'get'>;
    /** The CPU types from the preflight checks, by host ID. The installer adds the results of its own checks. */
    architectures?: Map<string, HostArchitecture>;
    log(message: string): void;
}

/**
 * Returns the `install` function of `SshHosts` for the app and for the background helper. It makes the control folder,
 * finds the CPU type of the host, and installs the runtime when the host does not have it.
 */
export function hostInstaller(options: HostInstallerOptions): (target: SshTarget, host: HostConfig) => Promise<string> {
    const architectures = options.architectures ?? new Map<string, HostArchitecture>();
    return async (target, host) => {
        await ensureSshControlFolder(options.controlFolder);
        let arch = host.architecture ?? architectures.get(host.id);
        if (!arch) {
            const outcome = await runPreflight(target);
            if (outcome.error) throw new Error(outcome.error.message);
            const refused = outcome.preflight.problems.find(problem => problem.level === 'error');
            if (refused) throw new Error(refused.message);
            arch = outcome.preflight.facts.architecture;
            if (!arch) throw new Error(`ShipWarden has no runtime for the CPU of "${host.displayName}".`);
            architectures.set(host.id, arch);
        }
        const stored = await options.runtimes.get(arch);
        return (await installRuntime(target, stored.package, { log: options.log })).folder;
    };
}
