import { describe, expect, it } from 'vitest';
import { LoadQueue } from './load-queue';

const settle = () => new Promise(resolve => setTimeout(resolve));

describe('LoadQueue', () => {
    it('limits the loads that run, and replaces a waiting load of the same key', async () => {
        const queue = new LoadQueue(2);
        const started: string[] = [];
        const ends: (() => void)[] = [];
        const add = (key: string, name: string) =>
            queue.add(key, () => {
                started.push(name);
                return new Promise<void>(resolve => ends.push(resolve));
            });
        add('a', 'a1');
        add('b', 'b1');
        add('c', 'c1');
        add('a', 'a2');
        add('c', 'c2');
        add('c', 'c3');
        expect(started).toEqual(['a1', 'b1']);
        ends.splice(0).forEach(end => end());
        await settle();
        expect(started).toEqual(['a1', 'b1', 'c3', 'a2']);
        add('d', 'd1');
        queue.clear();
        ends.splice(0).forEach(end => end());
        await settle();
        expect(started).toHaveLength(4);
    });
});
