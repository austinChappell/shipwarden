import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckRun } from '@shared/github';

const github = {
    checkHostRepo: vi.fn(async (_root: string) => undefined),
    jobLog: vi.fn(async () => 'the log'),
    saveJobLog: vi.fn(async () => '/logs/1.log')
};
vi.stubGlobal('window', { shipwarden: { github } });
const { failedCheckLine, failedJobPrompt } = await import('./check-prompts');

const REMOTE = 'sw-ssh://build-1/home/me/wt/fix';
const check = { id: 1, name: 'test', isActions: true, url: 'https://ci/1' } as CheckRun;

beforeEach(() => {
    vi.clearAllMocks();
    github.checkHostRepo.mockResolvedValue(undefined);
});

describe('the prompts with failed checks', () => {
    it('gives no data to an agent on a host when the remote is a different repository', async () => {
        github.checkHostRepo.mockRejectedValue(new Error('The "origin" remote is org/private.'));
        await expect(failedJobPrompt(REMOTE, check, true)).rejects.toThrow('org/private');
        await expect(failedCheckLine(REMOTE, check, true)).rejects.toThrow('org/private');
        await expect(failedCheckLine(REMOTE, { ...check, isActions: false }, true)).rejects.toThrow('org/private');
        expect(github.jobLog).not.toHaveBeenCalled();
    });

    it('gives the log after the check of the remote', async () => {
        expect(await failedJobPrompt(REMOTE, check, true)).toContain('the log');
        expect(await failedCheckLine(REMOTE, check, true)).toContain('the log');
        expect(github.checkHostRepo.mock.calls).toEqual([[REMOTE], [REMOTE]]);
    });

    it('makes no check for an agent on this Mac, and for a repository of the Review view', async () => {
        expect(await failedCheckLine('/wt/fix', check, false)).toContain('/logs/1.log');
        expect(await failedJobPrompt({ owner: 'o', name: 'api' }, check, true)).toContain('the log');
        expect(github.checkHostRepo).not.toHaveBeenCalled();
    });
});
