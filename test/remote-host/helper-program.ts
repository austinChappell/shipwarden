import { join } from 'path';
import type { RemoteServer } from '../../src/main/remote/remote-server';
import { HelperHosts, helperLocalHost } from '../../src/main/helper/helper-hosts';
import { HelperServer } from '../../src/main/helper/helper-server';
import { HostSessions, hostSessionLists } from '../../src/main/helper/host-sessions';
import { HostRuntimeStore } from '../../src/main/hosts/runtime-store';
import type { HostTerminals } from '../../src/main/hosts/workspace-host';

/**
 * The SSH hosts of the background helper in a plain Node process, for helper-hosts.test.ts. The test builds this file with
 * Vite, starts it with `node`, and sends it commands with the IPC of Node. It has the control socket of the helper too.
 * Arguments: <app data folder> <SSH config file> <packages folder> <version>.
 */
const [userData, configFile, localFolder, version] = process.argv.slice(2);

export type HelperCommand =
    | { id: number; type: 'states' }
    | { id: number; type: 'list' }
    | { id: number; type: 'phoneList' }
    | { id: number; type: 'phoneReplay'; session: string }
    | { id: number; type: 'phoneWrite'; session: string; data: string }
    | { id: number; type: 'create'; cwd: string; command: string };
export type HelperMessage = { type: 'ready' } | { type: 'data'; id: string; data: string } | { type: 'answer'; id: number; result?: unknown; error?: string };

const send = (message: HelperMessage) => process.send?.(message);

const helper = new HelperHosts({
    userData,
    configFile,
    local: helperLocalHost({ list: async () => [], isConnected: () => false } as unknown as HostTerminals),
    isLocalSession: () => false,
    allowed: async () => true,
    runtimes: new HostRuntimeStore({ folder: join(userData, 'host-runtime'), localFolder, version, ready: Promise.resolve(), token: async () => undefined }),
    events: { data: (id, data) => send({ type: 'data', id, data }), exit: () => undefined, agentState: () => undefined },
    log: message => console.log(`[helper] ${message}`),
    handoverMs: 1000
});
const server = new HelperServer({
    socketPath: join(userData, 'h.sock'),
    buildId: 'test',
    // The phone server gets the events of the hosts from the app while the app is open.
    remote: {
        terminalData: (id: string, data: string) => send({ type: 'data', id, data: `[app]${data}` }),
        hostConnected: () => undefined,
        agentsChanged: () => undefined
    } as unknown as RemoteServer,
    onResize: () => undefined,
    onAppConnected: connected => helper.setAppConnected(connected)
});

/** The sessions for the phone, as `helper/main.ts` makes them. */
const phone = new HostSessions(() =>
    server.hasApp()
        ? { lists: () => server.appHostSessions(), replay: id => server.appHostReplay(id), write: (id, data) => server.appHostWrite(id, data) }
        : {
              lists: async () => hostSessionLists(await helper.links(), helper.hosts),
              replay: id => helper.hosts.ofSession(id).terminals.replay(id),
              write: (id, data) => helper.hosts.ofSession(id).terminals.write(id, data)
          }
);

async function run(command: HelperCommand): Promise<unknown> {
    if (command.type === 'states') return Object.fromEntries(helper.hosts.all().map(host => [host.id, host.state]));
    if (command.type === 'list') return (await Promise.all(helper.hosts.all().map(host => host.terminals.list()))).flat();
    if (command.type === 'phoneList') return phone.list();
    if (command.type === 'phoneReplay') return phone.replay(command.session);
    if (command.type === 'phoneWrite') return phone.write(command.session, command.data);
    const { host } = helper.hosts.resolve(command.cwd);
    return host.terminals.create({ cwd: command.cwd, title: 'helper', cols: 80, rows: 24, command: command.command }, {});
}

process.on('message', (command: HelperCommand) => {
    run(command).then(
        result => send({ type: 'answer', id: command.id, result }),
        error => send({ type: 'answer', id: command.id, error: String(error) })
    );
});
process.on('disconnect', () => process.exit(0));
void server.start().then(() => {
    helper.start();
    send({ type: 'ready' });
});
