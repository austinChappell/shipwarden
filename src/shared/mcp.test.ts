import { describe, expect, it } from 'vitest';
import {
    geminiMcpSettings,
    geminiStdioMcpSettings,
    isCliWriteAction,
    isWriteTool,
    mcpConfig,
    mcpStdioConfig,
    normalizeApprovals,
    opencodeMcpServers,
    opencodeStdioMcpServers
} from './mcp';

describe('normalizeApprovals', () => {
    it('keeps the known write tools of absolute worktree paths', () => {
        expect(
            normalizeApprovals({
                '/w/a': ['set_task_status', 'ask_agent', 'ask_agent', 'list_worktrees', 3],
                'relative/b': ['ask_agent'],
                '/w/c': [],
                '/w/d': 'ask_agent'
            })
        ).toEqual({ '/w/a': ['ask_agent', 'set_task_status'] });
    });
    it('keeps the write commands of the CLI', () => {
        expect(normalizeApprovals({ '/w/a': ['cli_worktree_create', 'cli_unknown', 'set_task_status'] })).toEqual({
            '/w/a': ['cli_worktree_create', 'set_task_status']
        });
    });
    it('gives an empty object for a wrong value', () => {
        expect(normalizeApprovals(undefined)).toEqual({});
        expect(normalizeApprovals([])).toEqual({});
    });
});

describe('isWriteTool', () => {
    it('knows the write tools', () => {
        expect(isWriteTool('ask_agent')).toBe(true);
        expect(isWriteTool('set_task_status')).toBe(true);
        expect(isWriteTool('get_task')).toBe(false);
        expect(isWriteTool('cli_agent_send')).toBe(false);
    });
    it('knows the write commands of the CLI', () => {
        expect(isCliWriteAction('cli_agent_send')).toBe(true);
        expect(isCliWriteAction('ask_agent')).toBe(false);
    });
});

describe('mcpConfig', () => {
    it('gives an HTTP server with the bearer token', () => {
        expect(mcpConfig('http://127.0.0.1:4000/mcp', 'abc')).toEqual({
            mcpServers: { shipwarden: { type: 'http', url: 'http://127.0.0.1:4000/mcp', headers: { Authorization: 'Bearer abc' } } }
        });
    });
});

describe('geminiMcpSettings', () => {
    it('adds the server to the hook settings, and the other servers and values stay', () => {
        const hookSettings = { hooks: { Stop: [] }, general: { vimMode: true }, mcpServers: { github: { command: 'gh-mcp' } } };
        expect(geminiMcpSettings(hookSettings, 'http://127.0.0.1:4000/mcp', 'abc')).toEqual({
            hooks: { Stop: [] },
            general: { vimMode: true },
            mcpServers: {
                github: { command: 'gh-mcp' },
                shipwarden: { httpUrl: 'http://127.0.0.1:4000/mcp', headers: { Authorization: 'Bearer abc' } }
            }
        });
        expect(hookSettings.mcpServers).toEqual({ github: { command: 'gh-mcp' } });
    });
    it('starts from an empty object for a value that is not an object', () => {
        expect(geminiMcpSettings(null, 'http://x/mcp', 'abc')).toEqual({
            mcpServers: { shipwarden: { httpUrl: 'http://x/mcp', headers: { Authorization: 'Bearer abc' } } }
        });
    });
});

describe('opencodeMcpServers', () => {
    it('gives a remote server that reads the token from the environment', () => {
        expect(opencodeMcpServers('http://x/mcp')).toEqual({
            shipwarden: { type: 'remote', url: 'http://x/mcp', enabled: true, headers: { Authorization: 'Bearer {env:SHIPWARDEN_MCP_TOKEN}' } }
        });
    });
});

describe('the stdio MCP server of an SSH host', () => {
    const swr = '/home/me/.shipwarden/host/runtime/0123456789abcdef/bin/swr';

    it('gives Claude Code and Gemini CLI the full path of swr and the token in the environment of the server', () => {
        expect(mcpStdioConfig(swr, 'tok')).toEqual({
            mcpServers: { shipwarden: { type: 'stdio', command: swr, args: ['mcp'], env: { SHIPWARDEN_MCP_TOKEN: 'tok' } } }
        });
        const own = { mcpServers: { mine: { command: 'x' } }, hooks: { a: 1 } };
        expect(geminiStdioMcpSettings(own, swr, 'tok')).toEqual({
            hooks: { a: 1 },
            mcpServers: { mine: { command: 'x' }, shipwarden: { command: swr, args: ['mcp'], env: { SHIPWARDEN_MCP_TOKEN: 'tok' } } }
        });
    });

    it('gives opencode the token from the environment of the session', () => {
        expect(opencodeStdioMcpServers(swr)).toEqual({
            shipwarden: { type: 'local', command: [swr, 'mcp'], enabled: true, environment: { SHIPWARDEN_MCP_TOKEN: '{env:SHIPWARDEN_MCP_TOKEN}' } }
        });
    });

    it('keeps the approvals of a worktree on an SSH host', () => {
        expect(normalizeApprovals({ 'sw-ssh://devbox/home/me/repo': ['set_task_status'], 'relative/path': ['set_task_status'] })).toEqual({
            'sw-ssh://devbox/home/me/repo': ['set_task_status']
        });
    });
});
