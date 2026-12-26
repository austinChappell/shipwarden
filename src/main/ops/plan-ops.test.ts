import { describe, expect, it } from 'vitest';
import { hostWait } from '@shared/host-wait';
import { newPlan, newStep, type Plan } from '@shared/plans';
import { planText } from './plan-ops';

const REMOTE = 'sw-ssh://build-1/home/me/src/api';

function planWith(status: Plan['status'], detail: string | undefined): Plan {
    const step = { ...newStep(REMOTE), title: 'Add the API', ...(detail ? { detail } : {}) };
    return { ...newPlan('p1', 1), title: 'Plan', status, steps: [step] };
}

describe('planText', () => {
    it('tells why a pending step of a running plan waits for its host', () => {
        const wait = hostWait(REMOTE, [], 'start') as string;
        const text = planText(planWith('running', wait));
        expect(text).toContain('api (host build-1)');
        expect(text).toContain(`     ${wait}`);
    });

    it('does not show an old text of a pending step', () => {
        expect(planText(planWith('running', 'ShipWarden is making the worktree.'))).not.toContain('making the worktree');
        expect(planText(planWith('paused', hostWait(REMOTE, [], 'start')))).not.toContain('Settings › Hosts');
    });
});
