import { describe, expect, it } from 'vitest';
import type { TerminalSession } from '@shared/terminal';
import { addMissingSessions } from './merge-sessions';

function session(id: string, title = id): TerminalSession {
    return { id, title, cwd: '/w', worktreePath: '/w', isAgent: false, pid: 1, exited: false } as TerminalSession;
}

describe('addMissingSessions', () => {
    it('adds the sessions that the list does not have, at the end', () => {
        const list = [session('a')];
        expect(addMissingSessions(list, [session('a', 'new title'), session('b')]).map(item => [item.id, item.title])).toEqual([
            ['a', 'a'],
            ['b', 'b']
        ]);
    });

    it('returns the same list when it has all the sessions', () => {
        const list = [session('a'), session('b')];
        expect(addMissingSessions(list, [session('b')])).toBe(list);
        expect(addMissingSessions(list, [])).toBe(list);
    });
});
