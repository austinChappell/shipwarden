import { describe, expect, it } from 'vitest';
import { agentsOnHost, missingAgentError } from '@shared/hosts';
import { remoteSessionEnv } from '../host-runtime/daemon';
import { AGENT_KEY_ENV } from '../host-runtime/protocol';
import { isRemoteSession, remoteSessionCommand } from './remote-sessions';

const HOST = { name: 'Build 1', home: '/home/me', agents: ['claude', 'codex'] };

describe('remoteSessionCommand', () => {
    it('gives an agent the hook files of the runtime on the host', () => {
        const result = remoteSessionCommand({ command: 'claude', isAgent: true }, HOST);
        expect(result.reportsAgentState).toBe(true);
        expect(result.command).toContain('/home/me/.shipwarden/host/agents/claude-hooks.json');
        expect(result.command).not.toContain('Library');
    });

    it('gives an agent the stdio MCP server of the host', () => {
        const command = '/home/me/.shipwarden/host/runtime/0123456789abcdef/bin/swr';
        const result = remoteSessionCommand({ command: 'claude', isAgent: true }, HOST, { command, configFile: '/home/me/.shipwarden/host/mcp/a.json' });
        expect(result.command).toContain("--mcp-config '/home/me/.shipwarden/host/mcp/a.json'");
        expect(remoteSessionCommand({ command: 'codex', isAgent: true }, HOST, { command }).command).toContain('mcp_servers.shipwarden.command');
    });

    it('does not change the command of a shell', () => {
        expect(remoteSessionCommand({ command: 'npm test', isAgent: false }, HOST)).toEqual({ command: 'npm test', reportsAgentState: false });
        expect(remoteSessionCommand({}, { ...HOST, home: undefined })).toEqual({ command: undefined, reportsAgentState: false });
    });

    it('refuses an agent that the check did not find, and an agent without the home folder of the host', () => {
        expect(() => remoteSessionCommand({ command: 'gemini', isAgent: true }, HOST)).toThrow(
            'The agent "gemini" is not installed on the host "Build 1". The agents on the host are: claude, codex.'
        );
        expect(() => remoteSessionCommand({ command: 'claude', isAgent: true }, { ...HOST, home: undefined })).toThrow('home folder');
    });
});

describe('the agents of a host', () => {
    const agents = [
        { id: 'a', command: 'claude --model opus' },
        { id: 'b', command: 'codex' },
        { id: 'c', command: 'my-agent' }
    ];

    it('keeps the agents that the check found and the agents that the check does not know', () => {
        expect(agentsOnHost(agents, ['claude']).map(agent => agent.id)).toEqual(['a', 'c']);
        expect(agentsOnHost(agents, []).map(agent => agent.id)).toEqual(['c']);
    });

    it('keeps all agents without a check result', () => {
        expect(agentsOnHost(agents, undefined)).toEqual(agents);
        expect(missingAgentError('codex', { name: 'h' })).toBeUndefined();
    });
});

describe('isRemoteSession', () => {
    it('is true for a session with a sw-ssh:// path', () => {
        expect(isRemoteSession({ cwd: 'sw-ssh://h1/home/me/src', worktreePath: 'sw-ssh://h1/home/me/src' })).toBe(true);
        expect(isRemoteSession({ cwd: 'sw-ssh://h1/home/me' })).toBe(true);
        expect(isRemoteSession({ cwd: '/Users/me/src', worktreePath: '/Users/me/src' })).toBe(false);
    });
});

describe('remoteSessionEnv', () => {
    const LINK = (key: string) => `/home/me/.shipwarden/host/run/ssh-agent-${key}.sock`;
    const integration = { hookSettingsPath: '/home/me/.shipwarden/host/agents/claude-hooks.json', bashInitFile: '/home/me/.shipwarden/host/agents/init.bash' };

    it('uses the environment of the daemon and the shell integration of the host', () => {
        const env = remoteSessionEnv({ PATH: '/usr/bin', SHELL: '/bin/bash', HOME: '/home/me' }, {}, integration, '/home/me', LINK);
        expect(env).toMatchObject({
            PATH: '/home/me/.shipwarden/host/bin:/usr/bin',
            SHELL: '/bin/bash',
            HOME: '/home/me',
            SHIPWARDEN_HOOK_SETTINGS: integration.hookSettingsPath,
            SHIPWARDEN_BASH_INIT: integration.bashInitFile
        });
    });

    it('adds the home folder and the login shell when the daemon does not have them', () => {
        expect(remoteSessionEnv({ PATH: '/usr/bin' }, {}, integration, '/home/me', LINK, () => '/usr/bin/zsh')).toMatchObject({
            HOME: '/home/me',
            SHELL: '/usr/bin/zsh'
        });
        expect(remoteSessionEnv({}, {}, integration, '/home/me', LINK, () => undefined).SHELL).toBe('/bin/sh');
    });

    it('sets SSH_AUTH_SOCK to the agent link of the host entry, and never gives the old socket of the daemon', () => {
        const env = remoteSessionEnv({ PATH: '/usr/bin', SSH_AUTH_SOCK: '/tmp/ssh-old/agent.1' }, { [AGENT_KEY_ENV]: 'h1' }, integration, '/home/me', LINK);
        expect(env.SSH_AUTH_SOCK).toBe(LINK('h1'));
        expect(env[AGENT_KEY_ENV]).toBeUndefined();
        expect(remoteSessionEnv({ PATH: '/usr/bin' }, { [AGENT_KEY_ENV]: 'h2' }, integration, '/home/me', LINK).SSH_AUTH_SOCK).toBe(LINK('h2'));
    });

    it('gives no SSH_AUTH_SOCK to a session without the key of a host entry', () => {
        expect(remoteSessionEnv({ PATH: '/usr/bin', SSH_AUTH_SOCK: '/tmp/ssh-old/agent.1' }, {}, integration, '/home/me', LINK)).not.toHaveProperty(
            'SSH_AUTH_SOCK'
        );
    });

    it('puts the folder of the shipwarden command at the start of the PATH one time', () => {
        expect(remoteSessionEnv({ PATH: '/home/me/.shipwarden/host/bin:/usr/bin' }, {}, integration, '/home/me', LINK).PATH).toBe(
            '/home/me/.shipwarden/host/bin:/usr/bin'
        );
        expect(remoteSessionEnv({}, {}, integration, '/home/me', LINK).PATH).toBe('/home/me/.shipwarden/host/bin');
    });

    it('keeps the variables of the app', () => {
        expect(remoteSessionEnv({ PATH: '/usr/bin' }, { MY_TOKEN: 'x' }, integration, '/home/me', LINK).MY_TOKEN).toBe('x');
    });
});
