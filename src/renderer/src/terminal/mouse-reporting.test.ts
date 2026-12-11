import { describe, expect, it } from 'vitest';
import {
    encodeMouse,
    MOUSE_MODE,
    type MouseModes,
    type MouseReport,
    MouseReporter,
    mouseModes,
    type PointerInput,
    positionOnGrid,
    type WheelInput
} from './mouse-reporting';

const SGR: MouseModes = { events: 'normal', format: 'sgr' };

function report(fields: Partial<MouseReport>): MouseReport {
    return { action: 'press', button: 'left', col: 5, row: 3, x: 41, y: 37, shift: false, alt: false, ctrl: false, ...fields };
}

describe('mouseModes', () => {
    it('gives no events and the X10 format when no mode is on', () => {
        expect(mouseModes(() => false)).toEqual({ events: 'none', format: 'x10' });
    });

    it('gives the most complete mode when more than one mode is on', () => {
        const on = new Set<number>([MOUSE_MODE.normal, MOUSE_MODE.button, MOUSE_MODE.any, MOUSE_MODE.utf8, MOUSE_MODE.sgr]);
        expect(mouseModes(mode => on.has(mode))).toEqual({ events: 'any', format: 'sgr' });
    });

    it('gives the X10 event mode', () => {
        expect(mouseModes(mode => mode === MOUSE_MODE.x10).events).toBe('x10');
    });
});

describe('encodeMouse', () => {
    it('encodes a press and a release in the SGR format', () => {
        expect(encodeMouse(report({}), SGR)).toBe('\x1b[<0;5;3M');
        expect(encodeMouse(report({ action: 'release', button: 'right' }), SGR)).toBe('\x1b[<2;5;3m');
    });

    it('adds the modifier keys', () => {
        expect(encodeMouse(report({ button: 'middle', shift: true, alt: true, ctrl: true }), SGR)).toBe('\x1b[<29;5;3M');
    });

    it('encodes the wheel', () => {
        expect(encodeMouse(report({ button: 'wheelUp' }), SGR)).toBe('\x1b[<64;5;3M');
        expect(encodeMouse(report({ button: 'wheelDown' }), SGR)).toBe('\x1b[<65;5;3M');
    });

    it('sends the motion only in the modes that ask for it', () => {
        const drag = report({ action: 'motion' });
        const hover = report({ action: 'motion', button: undefined });
        expect(encodeMouse(drag, SGR)).toBeUndefined();
        expect(encodeMouse(drag, { events: 'button', format: 'sgr' })).toBe('\x1b[<32;5;3M');
        expect(encodeMouse(hover, { events: 'button', format: 'sgr' })).toBeUndefined();
        expect(encodeMouse(hover, { events: 'any', format: 'sgr' })).toBe('\x1b[<35;5;3M');
    });

    it('sends only the presses of the buttons in the X10 mode, without the modifier keys', () => {
        const modes: MouseModes = { events: 'x10', format: 'sgr' };
        expect(encodeMouse(report({ ctrl: true }), modes)).toBe('\x1b[<0;5;3M');
        expect(encodeMouse(report({ action: 'release' }), modes)).toBeUndefined();
        expect(encodeMouse(report({ button: 'wheelUp' }), modes)).toBeUndefined();
    });

    it('sends nothing when no mode is on', () => {
        expect(encodeMouse(report({}), { events: 'none', format: 'sgr' })).toBeUndefined();
    });

    it('encodes the pixels in the SGR-Pixels format', () => {
        expect(encodeMouse(report({}), { events: 'normal', format: 'sgrPixels' })).toBe('\x1b[<0;41;37M');
    });

    it('encodes the urxvt format, with the release code 3', () => {
        const modes: MouseModes = { events: 'normal', format: 'urxvt' };
        expect(encodeMouse(report({}), modes)).toBe('\x1b[32;5;3M');
        expect(encodeMouse(report({ action: 'release' }), modes)).toBe('\x1b[35;5;3M');
    });

    it('encodes the X10 format as characters, with the release code 3', () => {
        const modes: MouseModes = { events: 'normal', format: 'x10' };
        expect(encodeMouse(report({}), modes)).toBe('\x1b[M %#');
        expect(encodeMouse(report({ action: 'release' }), modes)).toBe('\x1b[M#%#');
    });

    it('does not send a position that the X10 format cannot give as one byte of UTF-8', () => {
        const modes: MouseModes = { events: 'normal', format: 'x10' };
        expect(encodeMouse(report({ col: 95 }), modes)).toBe('\x1b[M \x7f#');
        expect(encodeMouse(report({ col: 96 }), modes)).toBeUndefined();
    });

    it('gives a large position in the UTF-8 format', () => {
        const modes: MouseModes = { events: 'normal', format: 'utf8' };
        expect(encodeMouse(report({ col: 300 }), modes)).toBe(`\x1b[M ${String.fromCharCode(332)}#`);
        expect(encodeMouse(report({ col: 0x7ff - 31 }), modes)).toBeUndefined();
    });
});

describe('positionOnGrid', () => {
    const grid = { left: 100, top: 50, width: 800, height: 480, cols: 80, rows: 24 };

    it('gives the cell from 1 and the pixels from 0', () => {
        expect(positionOnGrid(grid, 100, 50)).toEqual({ col: 1, row: 1, x: 0, y: 0 });
        expect(positionOnGrid(grid, 145, 91)).toEqual({ col: 5, row: 3, x: 45, y: 41 });
    });

    it('gives the nearest cell for a pointer outside the grid', () => {
        expect(positionOnGrid(grid, 0, 0)).toEqual({ col: 1, row: 1, x: 0, y: 0 });
        expect(positionOnGrid(grid, 2000, 2000)).toEqual({ col: 80, row: 24, x: 799, y: 479 });
    });
});

/** A terminal of 80 x 24 cells of 10 x 20 pixels at the top left corner of the page. */
class FakeTerminal {
    readonly modes = new Set<number>([MOUSE_MODE.alternateScroll]);
    readonly sent: string[] = [];
    alternateScreen = true;
    scrolledBack = false;
    hasSize = true;

    constructor(...modes: number[]) {
        modes.forEach(mode => this.modes.add(mode));
    }

    readonly reporter = new MouseReporter({
        getMode: mode => this.modes.has(mode),
        isAlternateScreen: () => this.alternateScreen,
        isScrolledBack: () => this.scrolledBack,
        grid: () => (this.hasSize ? { left: 0, top: 0, width: 800, height: 480, cols: 80, rows: 24 } : undefined),
        send: data => this.sent.push(data)
    });
}

/** Returns a pointer event over the cell (col, row), from 1. */
function pointer(col: number, row: number, fields: Partial<PointerInput> = {}): PointerInput {
    return {
        pointerType: 'mouse',
        clientX: (col - 1) * 10 + 5,
        clientY: (row - 1) * 20 + 5,
        buttons: 0,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        ...fields
    };
}

function wheel(deltaY: number, fields: Partial<WheelInput> = {}): WheelInput {
    return { ...pointer(1, 1), deltaX: 0, deltaY, deltaMode: 0, ...fields };
}

describe('MouseReporter', () => {
    it('sends a click to a program that uses the mouse', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        expect(terminal.reporter.press(pointer(3, 2, { buttons: 1 }))).toBe(true);
        expect(terminal.reporter.ownsPress).toBe(true);
        expect(terminal.reporter.release(pointer(3, 2))).toBe(true);
        expect(terminal.sent).toEqual(['\x1b[<0;3;2M', '\x1b[<0;3;2m']);
    });

    it('keeps the click in the terminal when no program uses the mouse', () => {
        const terminal = new FakeTerminal();
        expect(terminal.reporter.press(pointer(3, 2, { buttons: 1 }))).toBe(false);
        expect(terminal.reporter.ownsPress).toBe(false);
        expect(terminal.reporter.release(pointer(3, 2))).toBe(false);
        expect(terminal.sent).toEqual([]);
    });

    it('keeps a press with Shift or ⌘ in the terminal, for the selection and the links', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        expect(terminal.reporter.press(pointer(3, 2, { buttons: 1, shiftKey: true }))).toBe(false);
        expect(terminal.reporter.move(pointer(9, 2, { buttons: 1 }))).toBe(false);
        expect(terminal.reporter.release(pointer(9, 2))).toBe(false);
        expect(terminal.reporter.press(pointer(3, 2, { buttons: 1, metaKey: true }))).toBe(false);
        expect(terminal.sent).toEqual([]);
    });

    it('tells when a press goes to the program', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        expect(terminal.reporter.takesPress({ shiftKey: false, metaKey: false })).toBe(true);
        expect(terminal.reporter.takesPress({ shiftKey: true, metaKey: false })).toBe(false);
        expect(terminal.reporter.takesPress({ shiftKey: false, metaKey: true })).toBe(false);
        terminal.scrolledBack = true;
        expect(terminal.reporter.takesPress({ shiftKey: false, metaKey: false })).toBe(false);
        expect(new FakeTerminal().reporter.takesPress({ shiftKey: false, metaKey: false })).toBe(false);
    });

    it('keeps the mouse in the terminal while the user reads the scrollback', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        terminal.scrolledBack = true;
        expect(terminal.reporter.press(pointer(3, 2, { buttons: 1 }))).toBe(false);
        expect(terminal.reporter.wheel(wheel(-40))).toBe(false);
        expect(terminal.sent).toEqual([]);
    });

    it('does nothing before the terminal has a size', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        terminal.hasSize = false;
        expect(terminal.reporter.press(pointer(3, 2, { buttons: 1 }))).toBe(false);
        expect(terminal.reporter.wheel(wheel(-40))).toBe(false);
    });

    it('keeps a pen or a touch in the terminal, and forgets the last mouse press', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.any, MOUSE_MODE.sgr);
        terminal.reporter.press(pointer(3, 2, { buttons: 1 }));
        terminal.reporter.release(pointer(3, 2));
        expect(terminal.reporter.ownsPress).toBe(true);
        expect(terminal.reporter.press(pointer(4, 2, { buttons: 1, pointerType: 'pen' }))).toBe(false);
        expect(terminal.reporter.ownsPress).toBe(false);
        expect(terminal.reporter.move(pointer(5, 2, { pointerType: 'touch' }))).toBe(false);
        expect(terminal.sent).toEqual(['\x1b[<0;3;2M', '\x1b[<0;3;2m']);
    });

    it('ignores the back and the forward buttons', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.any, MOUSE_MODE.sgr);
        expect(terminal.reporter.press(pointer(3, 2, { buttons: 8 }))).toBe(false);
        expect(terminal.sent).toEqual([]);
    });

    it('sends a drag once for each cell in the button events mode', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.button, MOUSE_MODE.sgr);
        terminal.reporter.press(pointer(1, 1, { buttons: 1 }));
        expect(terminal.reporter.move(pointer(1, 1, { buttons: 1, clientX: 8 }))).toBe(true);
        terminal.reporter.move(pointer(2, 1, { buttons: 1 }));
        terminal.reporter.move(pointer(2, 2, { buttons: 1 }));
        terminal.reporter.release(pointer(2, 2));
        expect(terminal.sent).toEqual(['\x1b[<0;1;1M', '\x1b[<32;2;1M', '\x1b[<32;2;2M', '\x1b[<0;2;2m']);
    });

    it('sends a drag outside the terminal at the nearest cell', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.button, MOUSE_MODE.sgr);
        terminal.reporter.press(pointer(80, 24, { buttons: 1 }));
        terminal.reporter.move({ ...pointer(1, 1, { buttons: 1 }), clientX: 5000, clientY: -100 });
        expect(terminal.sent).toEqual(['\x1b[<0;80;24M', '\x1b[<32;80;1M']);
    });

    it('sends the motion without a button only in the any events mode, and lets ghostty-web show the links', () => {
        const button = new FakeTerminal(MOUSE_MODE.button, MOUSE_MODE.sgr);
        expect(button.reporter.move(pointer(4, 4))).toBe(false);
        expect(button.sent).toEqual([]);
        const any = new FakeTerminal(MOUSE_MODE.any, MOUSE_MODE.sgr);
        expect(any.reporter.move(pointer(4, 4))).toBe(false);
        any.reporter.move(pointer(4, 4));
        expect(any.sent).toEqual(['\x1b[<35;4;4M']);
    });

    it('sends a second button that the user presses during a drag', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        terminal.reporter.press(pointer(1, 1, { buttons: 1 }));
        terminal.reporter.move(pointer(1, 1, { buttons: 1 | 2 }));
        terminal.reporter.move(pointer(1, 1, { buttons: 2 }));
        terminal.reporter.release(pointer(1, 1));
        expect(terminal.sent).toEqual(['\x1b[<0;1;1M', '\x1b[<2;1;1M', '\x1b[<0;1;1m', '\x1b[<2;1;1m']);
        expect(terminal.reporter.dragging).toBe(false);
    });

    it('releases the buttons when the press stops without a pointerup', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        terminal.reporter.press(pointer(6, 7, { buttons: 4, ctrlKey: true }));
        terminal.reporter.cancel();
        terminal.reporter.cancel();
        expect(terminal.sent).toEqual(['\x1b[<17;6;7M', '\x1b[<1;6;7m']);
        expect(terminal.reporter.dragging).toBe(false);
    });

    it('sends one wheel report for each event that scrolls a full row', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        // A cell is 20 pixels high.
        expect(terminal.reporter.wheel(wheel(-12))).toBe(true);
        expect(terminal.sent).toEqual([]);
        terminal.reporter.wheel(wheel(-12));
        terminal.reporter.wheel(wheel(-100));
        terminal.reporter.wheel(wheel(3, { deltaMode: 1 }));
        expect(terminal.sent).toEqual(['\x1b[<64;1;1M', '\x1b[<64;1;1M', '\x1b[<65;1;1M']);
    });

    it('starts again when the wheel changes its direction', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        terminal.reporter.wheel(wheel(-15));
        terminal.reporter.wheel(wheel(15));
        expect(terminal.sent).toEqual([]);
    });

    it('takes horizontal wheel steps but does not send them', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.normal, MOUSE_MODE.sgr);
        expect(terminal.reporter.wheel(wheel(5, { deltaX: 80 }))).toBe(true);
        expect(terminal.sent).toEqual([]);
    });

    it('takes the wheel without a report in the X10 mode, so ghostty-web does not send arrow keys', () => {
        const terminal = new FakeTerminal(MOUSE_MODE.x10);
        expect(terminal.reporter.wheel(wheel(-100))).toBe(true);
        expect(terminal.sent).toEqual([]);
    });

    it('lets ghostty-web handle the wheel when no program uses the mouse', () => {
        const terminal = new FakeTerminal();
        expect(terminal.reporter.wheel(wheel(-100))).toBe(false);
        terminal.alternateScreen = false;
        terminal.modes.delete(MOUSE_MODE.alternateScroll);
        expect(terminal.reporter.wheel(wheel(-100))).toBe(false);
    });

    it('stops the arrow keys of the wheel when the program turns off the alternate scroll mode', () => {
        const terminal = new FakeTerminal();
        terminal.modes.delete(MOUSE_MODE.alternateScroll);
        expect(terminal.reporter.wheel(wheel(-100))).toBe(true);
        expect(terminal.sent).toEqual([]);
    });
});
