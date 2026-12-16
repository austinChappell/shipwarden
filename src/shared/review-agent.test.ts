import { describe, expect, it } from 'vitest';
import { reviewAgent } from './review-agent';
import { normalizeSettings } from './settings';

const settings = normalizeSettings({
    agents: [
        { id: 'claude', name: 'Claude Code', command: 'claude' },
        { id: 'codex', name: 'Codex', command: 'codex' }
    ],
    defaultAgentId: 'claude',
    repos: { '/r/codex': { agentId: 'codex' } }
});
const pick = (repo: string | undefined, request: { agentId?: string; model?: string }) => {
    const { agent, model } = reviewAgent(settings, repo, request);
    return [agent.id, model];
};

describe('reviewAgent', () => {
    it('uses the agent and the model of the reviewer', () => {
        expect(pick(undefined, { agentId: 'codex', model: 'gpt-6' })).toEqual(['codex', 'gpt-6']);
    });

    it('uses the model with the agent of the repository only when its program is the program of the default agent', () => {
        expect(pick('/r/other', { model: 'opus' })).toEqual(['claude', 'opus']);
        expect(pick('/r/codex', { model: 'opus' })).toEqual(['codex', undefined]);
    });

    it('drops the model of an agent that the user removed', () => {
        expect(pick(undefined, { agentId: 'gone', model: 'gpt-6' })).toEqual(['claude', undefined]);
    });
});
