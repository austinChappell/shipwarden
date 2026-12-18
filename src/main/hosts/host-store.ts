import { normalizeHostConfig, type HostConfig } from '@shared/hosts';
import { JsonStore } from '../tasks/json-store';

interface HostsFile {
    hosts: HostConfig[];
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
        const value = await this.store.get();
        const hosts = Array.isArray(value.hosts) ? value.hosts : [];
        return hosts.map(normalizeHostConfig).filter((host): host is HostConfig => host !== undefined);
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
        const hosts = await this.list();
        const index = hosts.findIndex(item => item.id === valid.id);
        const next = index < 0 ? [...hosts, valid] : hosts.map((item, i) => (i === index ? valid : item));
        await this.store.update(() => ({ hosts: next }));
        return valid;
    }

    /** Removes the host with this ID. It does nothing when the file has no such host. */
    async remove(id: string): Promise<void> {
        const hosts = await this.list();
        if (!hosts.some(host => host.id === id)) return;
        await this.store.update(() => ({ hosts: hosts.filter(host => host.id !== id) }));
    }
}
