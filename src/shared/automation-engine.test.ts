import { describe, expect, it } from 'vitest';
import {
    APPROVAL_DETAIL,
    appOnlyActions,
    checksVariable,
    runHostPath,
    decideRun,
    HOLD_LIMIT_MS,
    holdRun,
    LIMIT_DETAIL,
    pendingRemoteRuns,
    pullRequestHostPath,
    runHttpAction,
    scheduleEvent,
    waitForAppDetail,
    WAIT_FOR_APP_PREFIX
} from './automation-engine';
import { DEFAULT_AUTOMATION_SETTINGS, EMPTY_RUN_STATE, type Automation, type AutomationEvent, type AutomationRun } from './automations';
import type { CheckRun } from './github';
import { hostWait, type HostLink } from './host-wait';
import { BUDGET_WAIT_PREFIX } from './usage';

const NOW = new Date(2026, 10, 23, 9, 0).getTime();

const automation: Automation = {
    version: 1,
    id: 'fix-ci',
    name: 'Fix CI',
    trigger: { type: 'ci.failed' },
    actions: [{ type: 'sendToAgent', prompt: 'Fix it' }],
    limits: { approval: 'auto', maxRunsPerTarget: 2, maxRunning: 2 },
    status: 'on',
    binding: {}
};

const event: AutomationEvent = { trigger: 'ci.failed', key: 'ci:/repo#7@abc', target: 'pr:/repo#7', label: '#7 Fix login', at: NOW, worktreePath: '/wt' };

const inputs = { settings: DEFAULT_AUTOMATION_SETTINGS, usage: [], now: NOW, id: () => 'run-1' };

function past(status: AutomationRun['status'], key: string, detail?: string): AutomationRun {
    return {
        id: key,
        automationId: 'fix-ci',
        automationName: 'Fix CI',
        status,
        event: { ...event, key },
        createdAt: NOW - 1000,
        updatedAt: NOW - 1000,
        ...(detail ? { detail } : {})
    };
}

describe('decideRun', () => {
    it('starts a run, or a pending run when the automation asks for approval', () => {
        expect(decideRun(automation, event, EMPTY_RUN_STATE, inputs)).toMatchObject({ id: 'run-1', status: 'running', worktreePath: '/wt' });
        const ask = { ...automation, limits: { ...automation.limits, approval: 'ask' as const } };
        expect(decideRun(ask, event, EMPTY_RUN_STATE, inputs)).toMatchObject({ status: 'pending', detail: APPROVAL_DETAIL });
    });

    it('records nothing for a fired event, a pause, or conditions that do not agree', () => {
        expect(decideRun(automation, event, { ...EMPTY_RUN_STATE, fired: { 'fix-ci|ci:/repo#7@abc': 1 } }, inputs)).toBeUndefined();
        expect(decideRun(automation, event, EMPTY_RUN_STATE, { ...inputs, settings: { ...inputs.settings, paused: true } })).toBeUndefined();
        const branch = { ...automation, conditions: { when: { var: 'branch', op: 'equals' as const, value: 'main' } } };
        expect(decideRun(branch, event, EMPTY_RUN_STATE, inputs)).toBeUndefined();
    });

    it('records the limit of runs one time for each target', () => {
        const runs = [past('done', 'a'), past('done', 'b')];
        expect(decideRun(automation, event, { ...EMPTY_RUN_STATE, runs }, inputs)).toMatchObject({ status: 'skipped', detail: LIMIT_DETAIL });
        expect(decideRun(automation, event, { ...EMPTY_RUN_STATE, runs: [...runs, past('skipped', 'c', LIMIT_DETAIL)] }, inputs)).toBeUndefined();
    });

    it('records a dry run with the actions', () => {
        expect(decideRun({ ...automation, status: 'dry-run' }, event, EMPTY_RUN_STATE, inputs)).toMatchObject({
            status: 'dry-run',
            detail: 'A dry run. The automation would: send to the agent.'
        });
    });
});

describe('scheduleEvent', () => {
    it('makes one key for each schedule time', () => {
        const slot = new Date(2026, 10, 23, 9, 0);
        expect(scheduleEvent({ id: 'nightly', binding: { repos: ['/repo'] } }, slot)).toEqual({
            trigger: 'schedule',
            key: `schedule:nightly:${slot.toISOString()}`,
            target: 'schedule:nightly',
            label: '2026-11-23 09:00',
            at: slot.getTime(),
            time: '09:00',
            repoPath: '/repo',
            worktreePath: '/repo'
        });
    });
});

describe('appOnlyActions', () => {
    it('lists the actions that the helper cannot run, also inside an "If" action', () => {
        expect(appOnlyActions(automation)).toEqual([]);
        expect(
            appOnlyActions({
                actions: [
                    {
                        type: 'if',
                        condition: { var: 'branch', op: 'equals', value: 'x' },
                        // biome-ignore lint/suspicious/noThenProperty: "then" is a list of actions, not a function, so the object is not a promise.
                        then: [{ type: 'moveTask', status: 'Done' }]
                    }
                ]
            })
        ).toEqual(['Move the task']);
        expect(waitForAppDetail(['Move the task']).startsWith(WAIT_FOR_APP_PREFIX)).toBe(true);
    });
});

describe('checksVariable', () => {
    it('lists the failed checks with the log of each Actions job', async () => {
        const checks = [
            { id: 1, name: 'build', conclusion: 'failure', isActions: true, url: 'https://ci/1' },
            { id: 2, name: 'lint', conclusion: 'success', isActions: true, url: 'https://ci/2' },
            { id: 3, name: 'deploy', conclusion: 'timed_out', isActions: false, url: 'https://ci/3' }
        ] as CheckRun[];
        expect(await checksVariable(checks, async check => `/logs/${check.id}.log`)).toEqual({
            text: '- "build": the full log is in /logs/1.log\n- "deploy": the details are at https://ci/3'
        });
        expect((await checksVariable([], async () => undefined)).text).toContain('found no failed checks');
    });

    it('gives the end of the log only to an agent on a host, and no path of this Mac', async () => {
        const checks = [{ id: 1, name: 'build', conclusion: 'failure', isActions: true, url: 'https://ci/1' }] as CheckRun[];
        const saveLog = async () => '/logs/1.log';
        const { text, agentText } = await checksVariable(checks, saveLog, async () => 'Error: no such module');
        expect(agentText).toContain('Error: no such module');
        expect(agentText).not.toContain('/logs/1.log');
        expect(text).toBe('- "build": the details are at https://ci/1');
        expect((await checksVariable(checks, saveLog, async () => undefined)).agentText).toContain('https://ci/1');
    });
});

describe('runHttpAction', () => {
    it('masks the secrets in the history and gives the answer as variables', async () => {
        const values: Record<string, string | undefined> = { 'http.status': '500' };
        const line = await runHttpAction(
            { binding: { secrets: { KEY: 'hidden' } } },
            { type: 'http', method: 'POST', url: 'https://example.com/{{secret.KEY}}', body: '{"a":1}' },
            values,
            async request => {
                expect(request).toEqual({
                    method: 'POST',
                    url: 'https://example.com/hidden',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{"a":1}'
                });
                return { status: 200, statusText: 'OK', body: '{"ok":true}', truncated: false };
            }
        );
        expect(line).not.toContain('hidden');
        expect(values['http.status']).toBe('200');
    });

    it('throws for an answer that is not 2xx', async () => {
        await expect(
            runHttpAction({ binding: {} }, { type: 'http', method: 'GET', url: 'https://example.com' }, {}, async () => ({
                status: 404,
                statusText: 'Not Found',
                body: '',
                truncated: false
            }))
        ).rejects.toThrow('GET https://example.com: 404 Not Found');
    });
});

describe('pendingRemoteRuns', () => {
    it('gives the pending runs in the form of the phone API', () => {
        const runs = [{ ...past('pending', 'a'), worktreePath: '/wt' }, past('done', 'b')];
        expect(pendingRemoteRuns({ runs })).toEqual([
            { id: 'a', automationName: 'Fix CI', label: '#7 Fix login', trigger: 'ci.failed', worktreePath: '/wt', createdAt: NOW - 1000 }
        ]);
    });
});

describe('runHostPath', () => {
    const event = { trigger: 'schedule', key: 'k', target: 't', label: 'l', at: 1 } as const;
    const remote = 'sw-ssh://build-1/home/me/src/api';

    it('gives the path of the run only when an action needs the host', () => {
        const binding = { repos: [remote] };
        expect(runHostPath({ actions: [{ type: 'startAgent', prompt: 'x' }], binding }, event)).toBe(remote);
        expect(runHostPath({ actions: [{ type: 'notify', title: 'x' }], binding }, event)).toBeUndefined();
        expect(runHostPath({ actions: [{ type: 'notify', title: '{{checks}}' }], binding }, { ...event, worktreePath: `${remote}-wt` })).toBe(`${remote}-wt`);
    });
});

describe('pullRequestHostPath', () => {
    const worktreePath = 'sw-ssh://build-1/home/me/wt/fix';
    const pr = { number: 7, title: 'Fix login', url: 'https://github.com/o/r/pull/7' } as AutomationEvent['pr'];
    const send = (prompt: string) => ({ actions: [{ type: 'sendToAgent' as const, prompt }] });

    it('gives the path when an agent on the host gets data of the pull request', () => {
        for (const name of ['pr.title', 'comment.body', 'checks']) {
            expect(pullRequestHostPath(send(`{{${name}}}`), { ...event, pr, worktreePath })).toBe(worktreePath);
        }
        expect(pullRequestHostPath({ actions: [{ type: 'notify', title: '{{pr.summary}}' }] }, { ...event, pr, worktreePath })).toBe(worktreePath);
    });

    it('gives nothing for this Mac, for a prompt without the data, and for a notification', () => {
        expect(pullRequestHostPath(send('{{pr.title}}'), { ...event, pr })).toBeUndefined();
        expect(pullRequestHostPath(send('{{pr.title}}'), { ...event, worktreePath })).toBeUndefined();
        expect(pullRequestHostPath(send('Fix it'), { ...event, pr, worktreePath })).toBeUndefined();
        expect(pullRequestHostPath({ actions: [{ type: 'notify', title: '{{pr.title}}' }] }, { ...event, pr, worktreePath })).toBeUndefined();
    });
});

describe('holdRun', () => {
    const LATER = NOW + HOLD_LIMIT_MS + 1;
    const held = { status: 'held' as const, detail: 'Waiting for the agent.', heldSince: NOW };

    it('keeps the start of the wait, also when the reason changes, and fails after the limit', () => {
        expect(holdRun({ status: 'running' }, 'Waiting for the host.', true, NOW)).toEqual({
            status: 'held',
            detail: 'Waiting for the host.',
            heldSince: NOW
        });
        expect(holdRun(held, 'Waiting for the host.', true, NOW + 1000)).toMatchObject({ status: 'held', heldSince: NOW });
        expect(holdRun(held, 'Waiting for the host.', true, LATER)).toEqual({
            status: 'failed',
            detail: 'The run waited for its host for more than 12 hours.'
        });
        expect(holdRun(held, 'Waiting for the agent.', false, LATER)).toMatchObject({ status: 'failed', detail: 'The run waited for more than 12 hours.' });
    });

    it('does not count a wait for the app or for the usage budget', () => {
        for (const detail of [`${BUDGET_WAIT_PREFIX} until 09:00.`, waitForAppDetail(['"Ask an agent"'])]) {
            expect(holdRun({ ...held, detail }, 'Waiting for the host.', true, LATER)).toMatchObject({ status: 'held', heldSince: LATER });
        }
        expect(holdRun(held, `${BUDGET_WAIT_PREFIX} until 09:00.`, false, LATER)).toMatchObject({ status: 'held' });
    });

    it('does not count a wait on a host that ends only when the user acts, and starts the time after it', async () => {
        const repo = 'sw-ssh://build-1/home/me/src/api';
        const link: HostLink = {
            config: { id: 'build-1', alias: 'build-1', displayName: 'Build 1', settings: { agentForwarding: false, appTools: true } },
            connection: 'offline'
        };
        const offline = hostWait(repo, [link], 'run') ?? '';
        expect(holdRun({ ...held, detail: offline }, offline, true, LATER)).toMatchObject({ status: 'failed' });
        for (const reason of [{ notPermitted: true }, { appWithoutWindow: true }]) {
            const detail = hostWait(repo, [{ ...link, ...reason }], 'run') ?? '';
            expect(holdRun({ ...held, detail }, detail, true, LATER)).toMatchObject({ status: 'held', detail });
            // The app opened, and the host is connecting now.
            expect(holdRun({ ...held, detail }, offline, true, LATER)).toEqual({ status: 'held', detail: offline, heldSince: LATER });
        }
    });

    it('starts the time now for a held run of an older version', () => {
        expect(holdRun({ status: 'held', detail: 'Waiting for the host.' }, 'Waiting for the host.', true, LATER)).toMatchObject({ heldSince: LATER });
    });
});
