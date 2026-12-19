import { normalizeHostConfig, type HostConfig } from '@shared/hosts';
import { JsonStore } from '../tasks/json-store';

interface HostsFile {
    hosts: HostConfig[];
}

/** The valid hosts of a file value. An entry that is not valid is not in the result. */
function validHosts(value: HostsFile): HostConfig[] {
    const hosts = Array.isArray(value.hosts) ? value.hosts : [];
    return hosts.map(normalizeHostConfig).filter((host): host is HostConfig => host !== undefined);
}

/**
 * Keeps the SSH hosts in `<app data>/hosts.json`. The file has no secrets: SSH reads the keys and the passwords itself.
 * The file stays empty until Settings › Hosts adds a host in a later version.
 */
export class HostStore {
    private readonly store: JsonStore<HostsFile>;

    constructor(file: string) {
        this.store = new JsonStore<HostsFile>(file, () => ({ hosts: [] }));
    }

    /** The valid hosts of the file. The store ignores an entry that is not valid. */
    async list(): Promise<HostConfig[]> {
        return validHosts(await this.store.get());
    }

    async get(id: string): Promise<HostConfig | undefined> {
        return (await this.list()).find(host => host.id === id);
    }

    /**
     * Adds the host, or replaces the host with the same ID.
     * @throws An `Error` when the host is not valid.
     */
    async save(host: HostConfig): Promise<HostConfig> {
        const valid = normalizeHostConfig(host);
        if (!valid) {
            throw new Error(`The host "${String(host?.id)}" is not valid. A host needs an ID with only letters, digits, "-", and "_", and an SSH alias.`);
        }
        // Calculate the new list from the value that the store gives. Two calls at the same time then do not overwrite each other.
        await this.store.update(file => {
            const hosts = validHosts(file);
            const index = hosts.findIndex(item => item.id === valid.id);
            return { hosts: index < 0 ? [...hosts, valid] : hosts.map((item, i) => (i === index ? valid : item)) };
        });
        return valid;
    }

    /** Removes the host with this ID. It does nothing when the file has no such host. */
    async remove(id: string): Promise<void> {
        if (!(await this.list()).some(host => host.id === id)) return;
        await this.store.update(file => {
            const hosts = validHosts(file);
            // Return undefined to keep the value when the file has no such host.
            return hosts.some(host => host.id === id) ? { hosts: hosts.filter(host => host.id !== id) } : undefined;
        });
    }
}
