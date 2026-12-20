import type { TerminalSession } from '@shared/terminal';

/**
 * Adds the sessions of `added` that are not in `list`, at the end. The sessions of `list` do not change, because the
 * page already shows them and the events of the main process keep them current.
 * Returns `list` when it has all the sessions, so React does not render again.
 */
export function addMissingSessions(list: TerminalSession[], added: readonly TerminalSession[]): TerminalSession[] {
    const known = new Set(list.map(session => session.id));
    const missing = added.filter(session => !known.has(session.id));
    return missing.length === 0 ? list : [...list, ...missing];
}
