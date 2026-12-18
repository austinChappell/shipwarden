import { describe, expect, it } from 'vitest';
import { agentsOnHost, missingAgentError } from '@shared/hosts';
import { remoteSessionEnv } from '../host-runtime/daemon';
import { isRemoteSession, remoteSessionCommand } from './remote-sessions';

const HOST = { name: 'Build 1', home: '/home/me', agents: ['claude', 'codex'] };

describe('remoteSessionCommand', () => {
    it('gives an agent the hook files of the runtime on the host', () => {
        const result = remoteSessionCommand({ command: 'claude', isAgent: true }, HOST);
        expect(result.reportsAgentState).toBe(true);
        expect(result.command).toContain('/home/me/.shipwarden/host/agents/claude-hooks.json');
        expect(result.command).not.toContain('Library');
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
    const integration = { hookSettingsPath: '/home/me/.shipwarden/host/agents/claude-hooks.json', bashInitFile: '/home/me/.shipwarden/host/agents/init.bash' };

    it('uses the environment of the daemon and the shell integration of the host', () => {
        const env = remoteSessionEnv({ PATH: '/usr/bin', SHELL: '/bin/bash', HOME: '/home/me' }, {}, integration, '/home/me');
        expect(env).toMatchObject({
            PATH: '/usr/bin',
            SHELL: '/bin/bash',
            HOME: '/home/me',
            SHIPWARDEN_HOOK_SETTINGS: integration.hookSettingsPath,
            SHIPWARDEN_BASH_INIT: integration.bashInitFile
        });
    });

    it('adds the home folder and the login shell when the daemon does not have them', () => {
        expect(remoteSessionEnv({ PATH: '/usr/bin' }, {}, integration, '/home/me', () => '/usr/bin/zsh')).toMatchObject({
            HOME: '/home/me',
            SHELL: '/usr/bin/zsh'
        });
        expect(remoteSessionEnv({}, {}, integration, '/home/me', () => undefined).SHELL).toBe('/bin/sh');
    });

    it('keeps the variables of the app', () => {
        expect(remoteSessionEnv({ PATH: '/usr/bin' }, { MY_TOKEN: 'x' }, integration, '/home/me').MY_TOKEN).toBe('x');
    });
});
