import { describe, expect, it } from 'vitest';
import { fakeClient } from './fake-client';
import { EDIT_HISTORY_LIMIT, fetchEditHistory, mapEditHistory, type GraphQlContentEdit } from './content-edits';

const ann = { login: 'ann', avatarUrl: 'a.png' };

function edit(id: string, editedAt: string, diff: string | null, deletedAt: string | null = null): GraphQlContentEdit {
    return { id, editedAt, diff, deletedAt, editor: ann };
}

describe('mapEditHistory', () => {
    it('sorts the versions, the newest first, and marks the creation', () => {
        const history = mapEditHistory({
            node: {
                includesCreatedEdit: true,
                userContentEdits: {
                    totalCount: 3,
                    nodes: [
                        edit('b', '2026-12-02T00:00:00Z', 'Two'),
                        edit('c', '2026-12-03T00:00:00Z', 'Three :tada:'),
                        edit('a', '2026-12-01T00:00:00Z', 'One')
                    ]
                }
            }
        });
        expect(history.count).toBe(2);
        expect(history.edits.map(item => [item.id, item.created])).toEqual([
            ['c', false],
            ['b', false],
            ['a', true]
        ]);
        expect(history.edits[0].body).toBe('Three 🎉');
    });

    it('does not mark the creation when the list does not have all the versions', () => {
        const history = mapEditHistory({
            node: {
                includesCreatedEdit: true,
                userContentEdits: { totalCount: 80, nodes: [edit('b', '2026-12-02T00:00:00Z', 'Two'), edit('a', '2026-12-01T00:00:00Z', 'One')] }
            }
        });
        expect(history.count).toBe(79);
        expect(history.edits.some(item => item.created)).toBe(false);
    });

    it('gives no text for a deleted version', () => {
        const history = mapEditHistory({
            node: {
                includesCreatedEdit: false,
                userContentEdits: { totalCount: 1, nodes: [edit('a', '2026-12-01T00:00:00Z', 'Secret', '2026-12-02T00:00:00Z')] }
            }
        });
        expect(history).toEqual({ count: 1, edits: [{ id: 'a', editedAt: '2026-12-01T00:00:00Z', editor: ann, body: null, created: false }] });
    });

    it('gives an empty history for an item without edits', () => {
        expect(mapEditHistory({ node: null })).toEqual({ count: 0, edits: [] });
        expect(mapEditHistory({ node: {} })).toEqual({ count: 0, edits: [] });
    });
});

describe('fetchEditHistory', () => {
    it('asks GitHub for the versions of the node', async () => {
        const { client, calls } = fakeClient(() => ({ node: { includesCreatedEdit: false, userContentEdits: { totalCount: 0, nodes: [] } } }));
        await expect(fetchEditHistory(client, 'IC_1')).resolves.toEqual({ count: 0, edits: [] });
        expect(calls[0].body).toEqual({ id: 'IC_1', limit: EDIT_HISTORY_LIMIT });
    });
});
