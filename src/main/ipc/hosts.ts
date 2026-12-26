import { ipcMain } from 'electron';
import { IpcChannels } from '@shared/api';
import type { Services } from '../services';

/**
 * Registers the IPC handlers of Settings › Hosts. Hosts are a setup screen, as the connections of the task managers.
 * So they have no operation of the CLI or the MCP server.
 */
export function registerHostIpc({ hostSettings }: Pick<Services, 'hostSettings'>): void {
    ipcMain.handle(IpcChannels.hostsList, () => hostSettings.list());
    ipcMain.handle(IpcChannels.hostsAnswers, (_event, id: unknown) => hostSettings.answers(String(id)));
    ipcMain.handle(IpcChannels.hostsSuggestions, () => hostSettings.suggestions());
    ipcMain.handle(IpcChannels.hostsAdd, (_event, input: unknown) => {
        const alias = input && typeof input === 'object' ? (input as Record<string, unknown>).alias : undefined;
        return hostSettings.add({ alias: typeof alias === 'string' ? alias : '' });
    });
    ipcMain.handle(IpcChannels.hostsCheck, (_event, id: unknown) => hostSettings.check(String(id)));
    ipcMain.handle(IpcChannels.hostsSetAgentForwarding, (_event, id: unknown, on: unknown) => hostSettings.setAgentForwarding(String(id), on === true));
    ipcMain.handle(IpcChannels.hostsSetAppTools, (_event, id: unknown, on: unknown) => hostSettings.setAppTools(String(id), on === true));
    ipcMain.handle(IpcChannels.hostsRemove, (_event, id: unknown) => hostSettings.remove(String(id)));
    ipcMain.handle(IpcChannels.hostsConnectInTerminal, (_event, id: unknown) => hostSettings.connectInTerminal(String(id)));
}
