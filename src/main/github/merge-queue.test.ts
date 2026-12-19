import { describe, expect, it } from 'vitest';
import { aheadOf, mergeQueueText } from '@shared/merge-queue';
import { fakeClient } from './fake-client';
import { fetchMergeQueue } from './merge-queue';

const repo = { owner: 'acme', name: 'api' };

const entry = (position: number, number: number, extra: Record<string, unknown> = {}) => ({
    position,
    state: 'QUEUED',
    enqueuedAt: '2026-12-18T10:00:00Z',
    estimatedTimeToMerge: null,
    pullRequest: { number, title: `PR ${number}`, url: `https://github.com/acme/api/pull/${number}`, author: { login: 'ann' } },
    ...extra
});

describe('fetchMergeQueue', () => {
    it('returns the entries in the order of the queue', async () => {
        const { client, calls } = fakeClient(() => ({
            repository: {
                mergeQueue: {
                    url: 'https://github.com/acme/api/queue/main',
                    entries: {
                        totalCount: 3,
                        nodes: [entry(2, 8, { estimatedTimeToMerge: 600 }), entry(1, 5, { state: 'AWAITING_CHECKS' }), entry(3, 9, { pullRequest: null })]
                    }
                }
            }
        }));
        const queue = await fetchMergeQueue(client, repo, 'main');
        expect(calls[0].body).toMatchObject({ owner: 'acme', name: 'api', branch: 'main' });
        expect(queue).toMatchObject({ branch: 'main', total: 3, url: 'https://github.com/acme/api/queue/main' });
        expect(queue?.items.map(item => item.number)).toEqual([5, 8]);
        expect(queue?.items[1]).toMatchObject({ author: 'ann', estimatedSeconds: 600 });
    });

    it('returns null for a branch without a merge queue', async () => {
        const { client } = fakeClient(() => ({ repository: { mergeQueue: null } }));
        expect(await fetchMergeQueue(client, repo, 'dev')).toBeNull();
    });
});

describe('mergeQueueText', () => {
    const queue = {
        branch: 'main',
        url: null,
        total: 4,
        items: [
            { position: 1, state: 'AWAITING_CHECKS' as const, number: 5, title: 'First', url: '', author: 'ann', enqueuedAt: null, estimatedSeconds: 300 },
            { position: 2, state: 'QUEUED' as const, number: 8, title: 'Second', url: '', author: null, enqueuedAt: null, estimatedSeconds: null }
        ]
    };

    it('tells how many pull requests are in front, and marks the current one', () => {
        expect(aheadOf(queue, 8)?.map(item => item.number)).toEqual([5]);
        expect(mergeQueueText(queue, 8).split('\n')).toEqual([
            '1 pull request in front of #8 in the merge queue of main.',
            '  1. #5  First  [running checks, about 5 minutes]  ann',
            '→ 2. #8  Second  [queued]',
            '  … and 2 more.'
        ]);
    });

    it('tells when the pull request is next or not in the queue', () => {
        expect(mergeQueueText(queue, 5).split('\n')[0]).toBe('#5 is the next to merge into main.');
        expect(mergeQueueText(queue, 7).split('\n')[0]).toBe('#7 is not in the merge queue of main. 4 pull requests in the queue.');
        expect(mergeQueueText({ ...queue, items: [], total: 0 }, 7)).toBe('The merge queue of main is empty.');
    });
});
