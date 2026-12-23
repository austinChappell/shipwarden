import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { PageWatches } from './page-watches';

function setup() {
    const counts = new Map<string, number>();
    const change = (root: string, by: number) => counts.set(root, (counts.get(root) ?? 0) + by);
    const onError = vi.fn();
    const watches = new PageWatches(
        async root => {
            if (root === '/missing') throw new Error('not a folder');
            change(root, 1);
        },
        async root => void change(root, -1),
        onError
    );
    return { counts, onError, watches };
}

describe('PageWatches', () => {
    it('stops the watches of a page that loads again or closes, and keeps the watches of the other pages', () => {
        const { counts, watches } = setup();
        const page = new EventEmitter();
        const other = new EventEmitter();
        watches.watch(page, '/a');
        watches.watch(page, '/a');
        watches.watch(other, '/a');
        page.emit('did-navigate');
        expect(counts.get('/a')).toBe(1);
        // The new page has its own watches. An old "unwatch" does nothing.
        watches.unwatch(page, '/a');
        expect(counts.get('/a')).toBe(1);
        watches.watch(page, '/a');
        page.emit('destroyed');
        expect(counts.get('/a')).toBe(1);
        watches.unwatch(other, '/a');
        expect(counts.get('/a')).toBe(0);
    });

    it('does not stop a watch that did not start', async () => {
        const { counts, onError, watches } = setup();
        const page = new EventEmitter();
        watches.watch(page, '/missing');
        await Promise.resolve();
        await Promise.resolve();
        expect(onError).toHaveBeenCalledTimes(1);
        watches.unwatch(page, '/missing');
        page.emit('did-navigate');
        expect(counts.get('/missing')).toBeUndefined();
    });
});
