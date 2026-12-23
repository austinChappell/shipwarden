import { describe, expect, it } from 'vitest';
import { parseKnownRemotes } from './known-remotes';

describe('parseKnownRemotes', () => {
    it('reads the remotes and a repository without a remote', () => {
        const text = JSON.stringify({
            'sw-ssh://b1/a': { owner: 'o', name: 'api' },
            'sw-ssh://b1/c': null,
            'sw-ssh://b1/g': { owner: 'o', name: 'g', host: 'gitlab' }
        });
        expect(parseKnownRemotes(text)).toEqual({
            'sw-ssh://b1/a': { owner: 'o', name: 'api' },
            'sw-ssh://b1/c': null,
            'sw-ssh://b1/g': { owner: 'o', name: 'g', host: 'gitlab' }
        });
    });

    it('ignores a value that is not valid', () => {
        expect(parseKnownRemotes(null)).toEqual({});
        expect(parseKnownRemotes('not json')).toEqual({});
        expect(parseKnownRemotes('[]')).toEqual({});
        expect(parseKnownRemotes(JSON.stringify({ a: { owner: 1 }, b: 'x' }))).toEqual({});
    });
});
