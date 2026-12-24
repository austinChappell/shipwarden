import { describe, expect, it } from 'vitest';
import {
    activeRelayUrl,
    cleanRelayUrl,
    DEFAULT_PUSH_RELAY_URL,
    DEFAULT_REMOTE_PORT,
    DEFAULT_REMOTE_SETTINGS,
    inputWrites,
    keyBytes,
    normalizeRemoteSettings,
    openTaskChoices,
    pairingLink,
    parsePairingLink,
    parsePushRegistration,
    parseStartRequest,
    promptBranchName
} from './remote';
import type { Task } from './tasks';

const fingerprint = 'ab'.repeat(32);
const modes = { bracketedPaste: false, applicationCursorKeys: false };

describe('pairing links', () => {
    it('reads the link that it makes', () => {
        const link = { name: "Austin's Mac", hosts: ['mac.local', '192.168.1.4'], port: 7429, fingerprint, code: 'abc_-123' };
        expect(parsePairingLink(pairingLink(link))).toEqual(link);
    });

    it('refuses other links and links with missing parts', () => {
        expect(parsePairingLink('https://example.com')).toBeUndefined();
        expect(parsePairingLink('not a link')).toBeUndefined();
        expect(parsePairingLink(`shipwarden://pair?h=mac.local&p=7429&fp=${fingerprint}`)).toBeUndefined();
        expect(parsePairingLink(`shipwarden://pair?h=mac.local&p=7429&fp=1234&c=x`)).toBeUndefined();
        expect(parsePairingLink(`shipwarden://pair?h=&p=7429&fp=${fingerprint}&c=x`)).toBeUndefined();
        expect(parsePairingLink(`shipwarden://pair?h=mac.local&p=99999&fp=${fingerprint}&c=x`)).toBeUndefined();
    });
});

describe('normalizeRemoteSettings', () => {
    const push = { notifications: false, relayUrl: DEFAULT_PUSH_RELAY_URL };
    it('is off by default and keeps a valid port only', () => {
        expect(normalizeRemoteSettings(undefined)).toEqual({ enabled: false, port: DEFAULT_REMOTE_PORT, keepRunning: false, connectHosts: false, ...push });
        expect(normalizeRemoteSettings({ enabled: true, port: 8443 })).toEqual({ enabled: true, port: 8443, keepRunning: false, connectHosts: false, ...push });
        expect(normalizeRemoteSettings({ enabled: true, port: 8443, keepRunning: true })).toEqual({
            enabled: true,
            port: 8443,
            keepRunning: true,
            connectHosts: false,
            ...push
        });
        // A user who turned the helper on before the update did not agree to the SSH connections.
        expect(normalizeRemoteSettings({ keepRunning: true }).connectHosts).toBe(false);
        expect(normalizeRemoteSettings({ keepRunning: true, connectHosts: true }).connectHosts).toBe(true);
        expect(normalizeRemoteSettings({ enabled: 'yes', port: 80 })).toEqual({
            enabled: false,
            port: DEFAULT_REMOTE_PORT,
            keepRunning: false,
            connectHosts: false,
            ...push
        });
    });

    it('keeps the notification switch and a valid relay address', () => {
        expect(normalizeRemoteSettings({ notifications: true, relayUrl: 'https://relay.example.com/' })).toMatchObject({
            notifications: true,
            relayUrl: 'https://relay.example.com'
        });
        expect(normalizeRemoteSettings({ relayUrl: 'http://relay.example.com' }).relayUrl).toBe(DEFAULT_PUSH_RELAY_URL);
    });
});

describe('the relay address', () => {
    it('needs HTTPS, except for localhost', () => {
        expect(cleanRelayUrl('https://relay.example.com/push/')).toBe('https://relay.example.com/push');
        expect(cleanRelayUrl('http://localhost:8787')).toBe('http://localhost:8787');
        expect(cleanRelayUrl('http://relay.example.com')).toBeUndefined();
        expect(cleanRelayUrl('https://relay.example.com/?a=1')).toBeUndefined();
        expect(cleanRelayUrl('not a url')).toBeUndefined();
        expect(cleanRelayUrl(42)).toBeUndefined();
    });

    it('is active only with the phone connection, the switch, and a relay that is not the placeholder', () => {
        const on = { ...DEFAULT_REMOTE_SETTINGS, enabled: true, notifications: true, relayUrl: 'https://relay.example.com' };
        expect(activeRelayUrl(on)).toBe('https://relay.example.com');
        expect(activeRelayUrl({ ...on, enabled: false })).toBeUndefined();
        expect(activeRelayUrl({ ...on, notifications: false })).toBeUndefined();
        expect(activeRelayUrl({ ...on, relayUrl: DEFAULT_PUSH_RELAY_URL })).toBeUndefined();
        expect(activeRelayUrl(undefined)).toBeUndefined();
    });
});

describe('parsePushRegistration', () => {
    const valid = { relayUrl: 'https://relay.example.com', ticket: `v1.${'a'.repeat(80)}`, key: 'k'.repeat(43) };
    it('accepts a ticket and a key of the relay', () => {
        expect(parsePushRegistration(valid)).toEqual(valid);
    });

    it('refuses values that are not valid', () => {
        expect(() => parsePushRegistration({ ...valid, relayUrl: 'http://relay.example.com' })).toThrow('relay address');
        expect(() => parsePushRegistration({ ...valid, ticket: 'abc' })).toThrow('ticket');
        expect(() => parsePushRegistration({ ...valid, key: 'short' })).toThrow('push key');
        expect(() => parsePushRegistration(null)).toThrow('relay address');
    });
});

describe('input', () => {
    it('knows only the listed keys', () => {
        expect(keyBytes('enter')).toBe('\r');
        expect(keyBytes('shiftTab')).toBe('\x1b[Z');
        expect(keyBytes('rm -rf')).toBeUndefined();
        expect(keyBytes(42)).toBeUndefined();
    });

    it('sends the text and Enter in separate writes', () => {
        expect(inputWrites({ text: 'yes', submit: true }, modes)).toEqual(['yes', '\r']);
        expect(inputWrites({ key: 'escape' }, modes)).toEqual(['\x1b']);
        expect(inputWrites({}, modes)).toEqual([]);
    });

    it('sends text with new lines as a bracketed paste when the program accepts it', () => {
        expect(inputWrites({ text: 'a\nb', submit: true }, { ...modes, bracketedPaste: true })).toEqual(['\x1b[200~a\nb\x1b[201~', '\r']);
        expect(inputWrites({ text: 'a\n\x1b[201~\rb' }, { ...modes, bracketedPaste: true })).toEqual(['\x1b[200~a\n[201~\nb\x1b[201~']);
        expect(inputWrites({ text: 'a\nb' }, modes)).toEqual(['a\nb']);
        expect(inputWrites({ text: 'one line' }, { ...modes, bracketedPaste: true })).toEqual(['one line']);
    });

    it('sends the application form of the arrow keys in that mode', () => {
        expect(inputWrites({ key: 'up' }, { ...modes, applicationCursorKeys: true })).toEqual(['\x1bOA']);
        expect(inputWrites({ key: 'up' }, modes)).toEqual(['\x1b[A']);
    });
});

describe('parseStartRequest', () => {
    it('accepts a prompt or a task, and cleans the branch', () => {
        expect(parseStartRequest({ repoPath: '/repo', prompt: '  Fix the login page ', branch: 'fix login', model: 'opus', agentId: 'claude' })).toEqual({
            repoPath: '/repo',
            prompt: 'Fix the login page',
            branch: 'fix-login',
            model: 'opus',
            agentId: 'claude'
        });
        expect(parseStartRequest({ repoPath: '/repo', task: { connectionId: 'c1', id: '7' }, prompt: '' })).toEqual({
            repoPath: '/repo',
            task: { connectionId: 'c1', id: '7' }
        });
    });

    it('refuses a request without a repository, without work, or with a task and a prompt', () => {
        expect(() => parseStartRequest(undefined)).toThrow('Select a repository.');
        expect(() => parseStartRequest({ repoPath: '/repo' })).toThrow('Select a task or type a prompt.');
        expect(() => parseStartRequest({ repoPath: '/repo', prompt: 'x', task: { connectionId: 'c', id: '1' } })).toThrow('not both');
        expect(() => parseStartRequest({ repoPath: '/repo', task: { id: '1' } })).toThrow('connection and an ID');
        expect(() => parseStartRequest({ repoPath: 42, prompt: 'x' })).toThrow('must be text');
    });

    it('refuses a model with spaces, a branch that git does not accept, and a long prompt', () => {
        expect(() => parseStartRequest({ repoPath: '/repo', prompt: 'x', model: 'opus; rm -rf' })).toThrow('one word');
        expect(() => parseStartRequest({ repoPath: '/repo', prompt: 'x', branch: '...' })).toThrow('not a valid branch name');
        expect(() => parseStartRequest({ repoPath: '/repo', prompt: 'x'.repeat(16_001) })).toThrow('too long');
    });
});

describe('promptBranchName', () => {
    it('uses the first words of the prompt', () => {
        expect(promptBranchName('Fix the login page on Safari, and add a test for it')).toBe('fix-the-login-page-on-safari');
    });

    it('uses the time when the prompt has no letters or digits', () => {
        expect(promptBranchName('!!! ???', Date.UTC(2026, 10, 23, 9, 5))).toBe('phone-202611230905');
    });
});

describe('openTaskChoices', () => {
    const task = (id: string, category: Task['status']['category']): Task => ({ id, title: `Task ${id}`, status: { id: category, name: category, category } });

    it('lists the open tasks without a worktree', () => {
        const links = { '/wt/a': { connectionId: 'c1', pluginId: 'p', taskId: '2', title: 'Task 2' } };
        const choices = openTaskChoices(
            'c1',
            [task('1', 'todo'), task('2', 'todo'), task('3', 'done'), task('4', 'canceled'), task('5', 'in_progress')],
            links
        );
        expect(choices).toEqual([
            { connectionId: 'c1', id: '1', title: 'Task 1', status: 'todo' },
            { connectionId: 'c1', id: '5', title: 'Task 5', status: 'in_progress' }
        ]);
    });
});
