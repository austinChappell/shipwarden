import { describe, expect, it } from 'vitest';
import { CommandEndWatcher, commandEndCode } from './command-end';

function watch() {
    const ends: number[] = [];
    return { ends, watcher: new CommandEndWatcher('s1', code => ends.push(code)) };
}

const mark = (code: number, id = 's1') => `\x1b]7717;${id};${code}\x07`;

describe('CommandEndWatcher', () => {
    it('reports the exit code one time', () => {
        const { ends, watcher } = watch();
        watcher.output(`ok\r\n${mark(2)}$ `);
        watcher.output(mark(0));
        watcher.exit(0);
        expect(ends).toEqual([2]);
    });

    it('finds a mark in more than one chunk, also after much output', () => {
        const { ends, watcher } = watch();
        watcher.output('x'.repeat(10_000));
        for (const char of `${mark(127)}$ `) watcher.output(char);
        expect(ends).toEqual([127]);
    });

    it('ignores the mark of another session', () => {
        const { ends, watcher } = watch();
        watcher.output(mark(0, 's2'));
        expect(ends).toEqual([]);
    });

    it('reports a shell that ends before the mark', () => {
        const { ends, watcher } = watch();
        watcher.exit(1);
        expect(ends).toEqual([1]);
    });

    it.each(['\x03', '\x1b[99;5u', '\x1b[99;5:1u'])('reports nothing after Ctrl+C (%j), for example for a dev server with exit code 0', key => {
        const { ends, watcher } = watch();
        watcher.input(key);
        watcher.output(mark(0));
        expect(ends).toEqual([]);
    });

    it('reports nothing for a process that a signal stopped, or for a closed tab', () => {
        for (const code of [129, 130, 137, 143]) {
            const { ends, watcher } = watch();
            watcher.output(mark(code));
            expect(ends).toEqual([]);
        }
        const { ends, watcher } = watch();
        watcher.cancel();
        watcher.exit(0);
        expect(ends).toEqual([]);
    });
});

describe('commandEndCode', () => {
    it('uses the status variable of the shell', () => {
        expect(commandEndCode('s1', '/bin/zsh')).toContain('"$?"');
        expect(commandEndCode('s1', '/opt/homebrew/bin/fish')).toContain('"$status"');
    });
});
