import { describe, expect, it } from 'vitest';
import { currentRollup, fetchCurrentRollups, type GraphQlRollupContext } from './current-checks';
import { fakeClient } from './fake-client';

const job = (runId: number, state: string, change: { event?: string; workflow?: number; suite?: string } = {}): GraphQlRollupContext => ({
    __typename: 'CheckRun',
    status: state === 'IN_PROGRESS' || state === 'QUEUED' ? state : 'COMPLETED',
    conclusion: state === 'IN_PROGRESS' || state === 'QUEUED' ? null : state,
    checkSuite: {
        status: change.suite ?? 'COMPLETED',
        workflowRun: { databaseId: runId, event: change.event ?? 'pull_request', workflow: { databaseId: change.workflow ?? 7 } }
    }
});

describe('currentRollup', () => {
    it('removes the checks of a run that a completed newer run replaces', () => {
        expect(currentRollup([job(1, 'FAILURE'), job(1, 'SKIPPED'), job(2, 'SUCCESS'), job(2, 'SUCCESS')])).toEqual({
            state: 'SUCCESS',
            counts: [{ state: 'SUCCESS', count: 2 }]
        });
    });

    it('counts the checks of the replaced run as queued while the newer run is active', () => {
        const rollup = currentRollup([job(1, 'FAILURE'), job(2, 'IN_PROGRESS', { suite: 'IN_PROGRESS' })]);
        expect(rollup).toEqual({
            state: 'PENDING',
            counts: [
                { state: 'QUEUED', count: 1 },
                { state: 'IN_PROGRESS', count: 1 }
            ]
        });
    });

    it('keeps a failure of the newer run', () => {
        expect(currentRollup([job(1, 'SUCCESS'), job(2, 'FAILURE')])?.state).toBe('FAILURE');
    });

    it('keeps the runs of other workflows, other events, and commit statuses', () => {
        const rollup = currentRollup([
            job(1, 'FAILURE'),
            job(2, 'SUCCESS'),
            job(3, 'FAILURE', { workflow: 8 }),
            job(4, 'SUCCESS', { event: 'push' }),
            { __typename: 'StatusContext', state: 'SUCCESS' }
        ]);
        expect(rollup).toEqual({
            state: 'FAILURE',
            counts: [
                { state: 'SUCCESS', count: 3 },
                { state: 'FAILURE', count: 1 }
            ]
        });
    });

    it('returns undefined when no run is replaced', () => {
        expect(currentRollup([job(1, 'FAILURE'), job(2, 'SUCCESS', { workflow: 8 }), null])).toBeUndefined();
    });
});

describe('fetchCurrentRollups', () => {
    const pullRequest = (id: string, hasNextPage = false) => ({
        id,
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage }, nodes: [job(1, 'FAILURE'), job(2, 'SUCCESS')] } } } }] }
    });

    it('asks for 20 pull requests in each request', async () => {
        const ids = Array.from({ length: 25 }, (_, index) => `PR${index}`);
        const { client, calls } = fakeClient(call => ({ nodes: (call.body as { ids: string[] }).ids.map(id => pullRequest(id)) }));
        const result = await fetchCurrentRollups(client, ids);
        expect(calls.map(call => (call.body as { ids: string[] }).ids.length)).toEqual([20, 5]);
        expect(result.size).toBe(25);
        expect(result.get('PR0')?.state).toBe('SUCCESS');
    });

    it('keeps the state of GitHub when a pull request has more checks than one page', async () => {
        const { client } = fakeClient(() => ({ nodes: [pullRequest('PR1', true)] }));
        expect((await fetchCurrentRollups(client, ['PR1'])).size).toBe(0);
    });

    it('keeps the state of GitHub when the request fails', async () => {
        const { client } = fakeClient(() => {
            throw new Error('502');
        });
        expect((await fetchCurrentRollups(client, ['PR1'])).size).toBe(0);
    });

    it('sends no request without pull requests', async () => {
        const { client, calls } = fakeClient();
        await fetchCurrentRollups(client, []);
        expect(calls).toHaveLength(0);
    });
});
