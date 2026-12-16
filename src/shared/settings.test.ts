import { describe, expect, it } from 'vitest';
import {
    agentForRepo,
    agentTitle,
    commandProgram,
    DEFAULT_AGENTS,
    DEFAULT_SETTINGS,
    missingDefaultAgents,
    normalizeCodeFolder,
    normalizeScripts,
    normalizeSettings,
    repoDisplayName,
    suggestCodeFolder,
    withScript
} from './settings';

describe('normalizeCodeFolder', () => {
    it('keeps absolute paths and paths in the home folder', () => {
        expect(normalizeCodeFolder(' /Users/me/code/ ')).toBe('/Users/me/code');
        expect(normalizeCodeFolder('~/code')).toBe('~/code');
        expect(normalizeCodeFolder('~')).toBe('~');
    });

    it('drops relative paths and other values', () => {
        expect(normalizeCodeFolder('code')).toBeUndefined();
        expect(normalizeCodeFolder('~me/code')).toBeUndefined();
        expect(normalizeCodeFolder('')).toBeUndefined();
        expect(normalizeCodeFolder(3)).toBeUndefined();
        expect(normalizeSettings({ codeFolder: 'code' }).codeFolder).toBeUndefined();
        expect(normalizeSettings({ codeFolder: '~/code' }).codeFolder).toBe('~/code');
    });
});

describe('externalEditor', () => {
    it('keeps the path of an app and drops other values', () => {
        expect(normalizeSettings({ externalEditor: '/Applications/Zed.app' }).externalEditor).toBe('/Applications/Zed.app');
        expect(normalizeSettings({ externalEditor: '/usr/bin/vim' }).externalEditor).toBeUndefined();
        expect(normalizeSettings({ externalEditor: 3 }).externalEditor).toBeUndefined();
        expect(normalizeSettings({}).externalEditor).toBeUndefined();
    });
});

describe('suggestCodeFolder', () => {
    it('returns the folder with the most repositories', () => {
        expect(suggestCodeFolder(['/Users/me/code/a', '/Users/me/work/b', '/Users/me/code/c'])).toBe('/Users/me/code');
    });

    it('ignores the worktree folders of ShipWarden', () => {
        expect(suggestCodeFolder(['/Users/me/.shipwarden/worktrees/a/main', '/Users/me/src/b'])).toBe('/Users/me/src');
    });

    it('returns undefined without repositories', () => {
        expect(suggestCodeFolder([])).toBeUndefined();
    });
});

describe('normalizeSettings', () => {
    it('shows agent tabs as a chat by default', () => {
        expect(normalizeSettings({}).experimentalAgentChat).toBe(false);
        expect(normalizeSettings({ agentChat: true }).experimentalAgentChat).toBe(false);
        expect(normalizeSettings({ experimentalAgentChat: true }).experimentalAgentChat).toBe(true);
    });

    it('turns on the preview tabs by default', () => {
        expect(normalizeSettings({}).previewTabs).toBe(true);
        expect(normalizeSettings({ previewTabs: 'yes' }).previewTabs).toBe(true);
        expect(normalizeSettings({ previewTabs: false }).previewTabs).toBe(false);
    });

    it('keeps the onboarding state and leaves a missing state missing', () => {
        expect(normalizeSettings({}).onboarding).toBeUndefined();
        expect(normalizeSettings({ onboarding: 'done' }).onboarding).toBeUndefined();
        expect(normalizeSettings({ onboarding: { welcome: 'skipped', tourSeen: 1 } }).onboarding).toEqual({ welcome: 'skipped', tourSeen: 1 });
        // A wrong welcome value must not show the welcome page to a current user.
        expect(normalizeSettings({ onboarding: { welcome: 'yes' } }).onboarding).toEqual({ welcome: 'done' });
    });

    it('gives a new installation the default agents', () => {
        expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
        expect(DEFAULT_SETTINGS.agents.map(agent => agent.name)).toEqual(['Claude Code', 'Codex', 'Gemini CLI', 'opencode']);
    });

    it('turns the single agent command of older settings into the default agent', () => {
        expect(normalizeSettings({ agentCommand: 'codex' })).toMatchObject({ agents: DEFAULT_AGENTS, defaultAgentId: 'codex' });
        const custom = normalizeSettings({ agentCommand: '  claude --model opus ' });
        expect(custom.agents.at(-1)).toEqual({ id: 'custom', name: 'claude', command: 'claude --model opus' });
        expect(custom.defaultAgentId).toBe('custom');
        // A command with a new line is not a command that a person types.
        expect(normalizeSettings({ agentCommand: 'claude\nrm -rf ~' }).defaultAgentId).toBe('claude');
    });

    it('keeps a valid agent list and removes bad agents', () => {
        const settings = normalizeSettings({
            agents: [
                { id: 'a', name: ' Aider ', command: 'aider --yes' },
                { id: 'a', name: 'Duplicate', command: 'x' },
                { id: 'b', name: 'No command', command: '' },
                { id: 'c', command: '/opt/bin/goose run' }
            ],
            defaultAgentId: 'gone'
        });
        expect(settings.agents).toEqual([
            { id: 'a', name: 'Aider', command: 'aider --yes' },
            { id: 'c', name: 'goose', command: '/opt/bin/goose run' }
        ]);
        expect(settings.defaultAgentId).toBe('a');
    });

    it('keeps the valid settings of each repository', () => {
        const settings = normalizeSettings({
            agents: [{ id: 'claude', name: 'Claude Code', command: 'claude' }],
            repos: {
                '/r/api': { name: ' API service ', agentId: 'claude', color: 'teal' },
                '/r/web': { agentId: 'removed-agent', color: 'neon' },
                relative: { name: 'x' }
            }
        });
        expect(settings.repos).toEqual({ '/r/api': { name: 'API service', agentId: 'claude', color: 'teal' } });
    });
});

describe('review owners', () => {
    it('keeps "all", a list of owners, or no choice', () => {
        expect(normalizeSettings({ reviewOwners: 'all' }).reviewOwners).toBe('all');
        expect(normalizeSettings({ reviewOwners: ['acme', 'acme', 7, ''] }).reviewOwners).toEqual(['acme']);
        expect(normalizeSettings({ reviewOwners: 'some' }).reviewOwners).toBeUndefined();
        expect(normalizeSettings({}).reviewOwners).toBeUndefined();
    });
});

describe('dashboard hidden authors', () => {
    it('keeps a list of names without empty items and duplicates', () => {
        expect(normalizeSettings({ dashboardHiddenAuthors: [' bot ', 'bot', '', 3] }).dashboardHiddenAuthors).toEqual(['bot']);
        expect(normalizeSettings({}).dashboardHiddenAuthors).toBeUndefined();
    });
});

describe('dashboard hidden rules', () => {
    it('keeps valid rules and removes bad ones', () => {
        const settings = normalizeSettings({
            dashboardHiddenRules: [
                { id: 'a', author: ' bot ', match: 'startsWith', text: 'Linked to' },
                { id: 'a', match: 'contains', text: 'duplicate id' },
                { id: 'b', match: 'glob', text: 'x' },
                { id: 'c', match: 'contains', text: '  ' },
                { id: 'd', author: '', match: 'regex', text: '^Deploy' }
            ]
        });
        expect(settings.dashboardHiddenRules).toEqual([
            { id: 'a', author: 'bot', match: 'startsWith', text: 'Linked to' },
            { id: 'd', match: 'regex', text: '^Deploy' }
        ]);
    });
});

describe('network settings', () => {
    it('keeps a trimmed file path and the keychain choice', () => {
        expect(normalizeSettings({ network: { caCertsFile: ' /certs/ca.pem ', useSystemCertificates: true } }).network).toEqual({
            caCertsFile: '/certs/ca.pem',
            useSystemCertificates: true
        });
        expect(normalizeSettings({ network: { caCertsFile: '  ', useSystemCertificates: 'yes' } }).network).toEqual({ useSystemCertificates: false });
        expect(normalizeSettings({}).network).toEqual({ useSystemCertificates: false });
    });
});

describe('repository scripts', () => {
    it('keeps scripts with an ID, a name and a command, in their order', () => {
        expect(
            normalizeScripts([
                { id: 'a', name: ' Test ', command: 'npm test\n' },
                { id: 'a', name: 'Duplicate', command: 'x' },
                { id: 'b', name: '', command: 'x' },
                { id: 'c', name: 'Empty', command: '  ' },
                { id: 'd', name: 'Two lines', command: 'npm ci\nnpm run build', notify: false },
                { id: 'e', name: 'On', command: 'x', notify: true }
            ])
        ).toEqual([
            { id: 'a', name: 'Test', command: 'npm test' },
            { id: 'd', name: 'Two lines', command: 'npm ci\nnpm run build', notify: false },
            { id: 'e', name: 'On', command: 'x' }
        ]);
        expect(normalizeSettings({ repos: { '/r/api': { scripts: [{ id: 'a', name: 'Lint', command: 'npm run lint' }] } } }).repos['/r/api'].scripts).toEqual([
            { id: 'a', name: 'Lint', command: 'npm run lint' }
        ]);
    });
});

describe('withScript', () => {
    it('adds a new script at the end, and replaces a script with the same ID', () => {
        const one = { id: 'a', name: 'Test', command: 'npm test' };
        const two = { id: 'b', name: 'Lint', command: 'npm run lint' };
        expect(withScript([one], two)).toEqual([one, two]);
        expect(withScript([one, two], { ...one, notify: false })).toEqual([{ ...one, notify: false }, two]);
    });
});

describe('repository helpers', () => {
    const settings = normalizeSettings({
        agents: [
            { id: 'claude', name: 'Claude Code', command: 'claude' },
            { id: 'codex', name: 'Codex', command: 'codex' }
        ],
        defaultAgentId: 'claude',
        repos: { '/r/api': { name: 'API', agentId: 'codex' } }
    });

    it('selects the agent of a repository, else the default agent', () => {
        expect(agentForRepo(settings, '/r/api').id).toBe('codex');
        expect(agentForRepo(settings, '/r/web').id).toBe('claude');
        expect(agentForRepo(settings, undefined).id).toBe('claude');
    });

    it('uses the name from the settings, else the folder name', () => {
        expect(repoDisplayName(settings, '/r/api')).toBe('API');
        expect(repoDisplayName(settings, '/Users/me/dev/web/')).toBe('web');
    });
});

describe('agentTitle', () => {
    it('uses the program name without its folder', () => {
        expect(commandProgram('claude --model opus')).toBe('claude');
        expect(agentTitle('claude --model opus')).toBe('claude');
        expect(agentTitle('/opt/homebrew/bin/codex --full-auto')).toBe('codex');
        expect(agentTitle('  ')).toBe('agent');
    });
});

describe('missingDefaultAgents', () => {
    it('offers the default agents that the list does not have', () => {
        const agents = [
            { id: 'claude', name: 'Claude Code', command: 'claude' },
            { id: 'agent-x', name: 'Codex fast', command: '/opt/bin/codex --full-auto' }
        ];
        expect(missingDefaultAgents(agents)).toEqual([
            { id: 'gemini', name: 'Gemini CLI', command: 'gemini' },
            { id: 'opencode', name: 'opencode', command: 'opencode' }
        ]);
        expect(missingDefaultAgents(DEFAULT_AGENTS)).toEqual([]);
        // An agent of the user with the same program counts as present.
        expect(
            missingDefaultAgents([
                ...agents,
                { id: 'g', name: 'Gemini', command: 'gemini --yolo' },
                { id: 'o', name: 'OC', command: '~/.opencode/bin/opencode' }
            ])
        ).toEqual([]);
    });
});

describe('worktree sort and hidden worktrees', () => {
    it('moves the sort of older versions into the worktree settings', () => {
        expect(normalizeSettings({ worktreeSort: { by: 'name', direction: 'desc' } }).worktrees.sort).toEqual({ by: 'name', direction: 'desc' });
        expect(
            normalizeSettings({ worktreeSort: { by: 'name', direction: 'desc' }, worktrees: { sort: { by: 'updated', direction: 'asc' } } }).worktrees.sort
        ).toEqual({ by: 'updated', direction: 'asc' });
        expect(normalizeSettings({}).worktrees.sort).toEqual({ by: 'created', direction: 'asc' });
        expect('worktreeSort' in normalizeSettings({ worktreeSort: { by: 'name', direction: 'asc' } })).toBe(false);
    });

    it('keeps the hidden worktrees with an absolute path', () => {
        expect(
            normalizeSettings({ hiddenWorktrees: { '/w/a': {}, '/w/b': { until: 5 }, rel: {}, '/w/c': 'x', '/w/d': { until: 'soon' } } }).hiddenWorktrees
        ).toEqual({ '/w/a': {}, '/w/b': { until: 5 }, '/w/d': {} });
        expect(normalizeSettings({ hiddenWorktrees: {} }).hiddenWorktrees).toBeUndefined();
    });
});
