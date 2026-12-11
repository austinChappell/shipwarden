import type { Terminal } from 'ghostty-web';

/**
 * Sends the mouse events to the program in the terminal when the program asks for them (mouse tracking).
 *
 * A program such as lazygit or opencode turns on a mouse mode (for example ESC [ ? 1000 h) and a format (for example
 * ESC [ ? 1006 h). The terminal then sends each click, drag and wheel step to the program as an escape sequence.
 * ghostty-web 0.4 keeps these modes, but it sends no mouse events. A click selects text, and on the alternate screen
 * the wheel sends the up and down arrow keys. Thus this module sends the mouse events, as Ghostty and xterm do.
 *
 * While a program uses the mouse:
 * - A click, a drag and the wheel go to the program. The terminal does not select text and does not open links.
 * - A press with Shift or ⌘ stays in the terminal: Shift-drag selects text, and ⌘-click opens a link. Ghostty and xterm
 *   also use Shift for this. Terminals do not send ⌘ to a program.
 * - When the user scrolled up into the scrollback, the mouse selects text and the wheel scrolls, as before. The
 *   program knows only the screen, not the scrollback.
 */

/** The DEC private modes of the mouse, from the xterm control sequences. */
export const MOUSE_MODE = {
    /** X10: only the button presses. */
    x10: 9,
    /** Normal: the button presses, the button releases and the wheel. */
    normal: 1000,
    /** Button events: also the motion while a button is down. */
    button: 1002,
    /** Any events: also the motion without a button. */
    any: 1003,
    utf8: 1005,
    sgr: 1006,
    /** Alternate scroll: on the alternate screen, the wheel sends the arrow keys when no mouse mode is on. */
    alternateScroll: 1007,
    urxvt: 1015,
    sgrPixels: 1016
} as const;

/** The mouse events that the program asks for. */
export type MouseEvents = 'none' | 'x10' | 'normal' | 'button' | 'any';

/** The format of the mouse reports. 'x10' is the default format. */
export type MouseFormat = 'x10' | 'utf8' | 'sgr' | 'urxvt' | 'sgrPixels';

export interface MouseModes {
    events: MouseEvents;
    format: MouseFormat;
}

/** The event modes, from the most complete mode. */
const EVENT_MODES: readonly [MouseEvents, number][] = [
    ['any', MOUSE_MODE.any],
    ['button', MOUSE_MODE.button],
    ['normal', MOUSE_MODE.normal],
    ['x10', MOUSE_MODE.x10]
];

/** The formats, from the most complete format. */
const FORMAT_MODES: readonly [MouseFormat, number][] = [
    ['sgrPixels', MOUSE_MODE.sgrPixels],
    ['sgr', MOUSE_MODE.sgr],
    ['urxvt', MOUSE_MODE.urxvt],
    ['utf8', MOUSE_MODE.utf8]
];

/**
 * Returns the mouse modes from the DEC private modes of the terminal.
 * The WASM engine of ghostty-web 0.4 keeps each mode as a separate flag, so more than one mode can be on. A terminal
 * uses only the mode that the program set last, but the engine does not tell which mode that is. Thus the most
 * complete mode wins. Programs turn on only one event mode and one format, so this order does not change their reports.
 */
export function mouseModes(getMode: (mode: number) => boolean): MouseModes {
    return {
        events: EVENT_MODES.find(([, mode]) => getMode(mode))?.[0] ?? 'none',
        format: FORMAT_MODES.find(([, mode]) => getMode(mode))?.[0] ?? 'x10'
    };
}

export type MouseButton = 'left' | 'middle' | 'right' | 'wheelUp' | 'wheelDown';

/** The position of the pointer on the grid. */
export interface MousePosition {
    /** The cell, from 1. */
    col: number;
    row: number;
    /** The pixels from the top left corner of the grid, from 0, as in Ghostty. Only the SGR-Pixels format uses them. */
    x: number;
    y: number;
}

export interface MouseReport extends MousePosition {
    action: 'press' | 'release' | 'motion';
    /** The button. A motion without a pressed button has no button. */
    button?: MouseButton;
    shift: boolean;
    alt: boolean;
    ctrl: boolean;
}

const BUTTON_CODES: Record<MouseButton, number> = { left: 0, middle: 1, right: 2, wheelUp: 64, wheelDown: 65 };
/** The code of a release in a format that does not tell the button, and of a motion without a button. */
const NO_BUTTON = 3;
const MOTION = 32;
const SHIFT = 4;
const ALT = 8;
const CTRL = 16;

/**
 * The largest position in the X10 format. This format sends a position as one character (32 + position).
 * ShipWarden sends text to the PTY as UTF-8, so a character above 127 becomes two bytes, and the program then reads a
 * wrong position. Thus the limit is 95, not the 223 of xterm. Programs that use a wide screen use the SGR format.
 */
const X10_MAX = 127 - 32;
/** The largest position in the UTF-8 format: a character of two UTF-8 bytes (up to 0x7ff), less 32. */
const UTF8_MAX = 0x7ff - 32;

function isWheel(button: MouseButton | undefined): boolean {
    return button === 'wheelUp' || button === 'wheelDown';
}

/** Returns true when the program asks for this kind of report. */
export function wantsReport(report: Pick<MouseReport, 'action' | 'button'>, events: MouseEvents): boolean {
    switch (events) {
        case 'none':
            return false;
        case 'x10':
            return report.action === 'press' && !isWheel(report.button);
        case 'normal':
            return report.action !== 'motion';
        case 'button':
            return report.action !== 'motion' || report.button !== undefined;
        case 'any':
            return true;
    }
}

/**
 * Returns the escape sequence of a mouse report.
 * Returns undefined when the program does not ask for this kind of report, or when the format cannot give the position.
 */
export function encodeMouse(report: MouseReport, modes: MouseModes): string | undefined {
    if (!wantsReport(report, modes.events)) {
        return undefined;
    }
    const sgr = modes.format === 'sgr' || modes.format === 'sgrPixels';
    const release = report.action === 'release';
    let code = report.button === undefined || (release && !sgr) ? NO_BUTTON : BUTTON_CODES[report.button];
    if (report.action === 'motion') {
        code += MOTION;
    }
    // The X10 mode sends no modifier keys.
    if (modes.events !== 'x10') {
        code += (report.shift ? SHIFT : 0) + (report.alt ? ALT : 0) + (report.ctrl ? CTRL : 0);
    }
    switch (modes.format) {
        case 'sgr':
            return `\x1b[<${code};${report.col};${report.row}${release ? 'm' : 'M'}`;
        case 'sgrPixels':
            return `\x1b[<${code};${report.x};${report.y}${release ? 'm' : 'M'}`;
        case 'urxvt':
            return `\x1b[${code + 32};${report.col};${report.row}M`;
        case 'utf8':
            return legacyReport(code, report, UTF8_MAX);
        case 'x10':
            return legacyReport(code, report, X10_MAX);
    }
}

/** Returns the report in the X10 or the UTF-8 format: ESC [ M and one character each for the code, the column and the row. */
function legacyReport(code: number, position: MousePosition, max: number): string | undefined {
    if (position.col > max || position.row > max) {
        return undefined;
    }
    return '\x1b[M' + String.fromCharCode(32 + code, 32 + position.col, 32 + position.row);
}

/** The modifier keys of an event. */
export interface ModifierKeys {
    shiftKey: boolean;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
}

/** The fields of a mouse event that MouseReporter reads. */
export interface MouseInput extends ModifierKeys {
    clientX: number;
    clientY: number;
    /** The buttons that are down, as in PointerEvent.buttons: 1 is the left, 2 the right and 4 the middle button. */
    buttons: number;
}

/** The fields of a pointer event that MouseReporter reads. */
export interface PointerInput extends MouseInput {
    /** "mouse", "pen" or "touch". Only the mouse goes to the program. */
    pointerType: string;
}

/** The fields of a wheel event that MouseReporter reads. */
export interface WheelInput extends MouseInput {
    deltaX: number;
    deltaY: number;
    /** 0 for pixels, 1 for lines and 2 for pages, as in WheelEvent.deltaMode. */
    deltaMode: number;
}

/** The place and the size of the cell grid on the page, in pixels. */
export interface Grid {
    left: number;
    top: number;
    width: number;
    height: number;
    cols: number;
    rows: number;
}

/** The part of the terminal that MouseReporter uses. */
export interface MouseTarget {
    /** Returns true when the DEC private mode is on. */
    getMode(mode: number): boolean;
    /** Returns true when the terminal shows the alternate screen. */
    isAlternateScreen(): boolean;
    /** Returns true when the user scrolled up into the scrollback. */
    isScrolledBack(): boolean;
    /** Returns the grid, or undefined when the terminal has no size. */
    grid(): Grid | undefined;
    /** Sends the data to the program. */
    send(data: string): void;
}

/** The buttons of PointerEvent.buttons, in the order that a motion report uses to select its button. */
const BUTTON_BITS: readonly [number, MouseButton][] = [
    [1, 'left'],
    [4, 'middle'],
    [2, 'right']
];
/** The left, the right and the middle button. The back and the forward buttons do not go to the program. */
const REPORTED_BUTTONS = 1 | 2 | 4;

const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

/** Returns the position of the pointer on the grid. A pointer outside the grid gets the nearest cell. */
export function positionOnGrid(grid: Grid, clientX: number, clientY: number): MousePosition {
    const x = Math.min(Math.max(clientX - grid.left, 0), grid.width - 1);
    const y = Math.min(Math.max(clientY - grid.top, 0), grid.height - 1);
    return {
        col: Math.floor((x / grid.width) * grid.cols) + 1,
        row: Math.floor((y / grid.height) * grid.rows) + 1,
        x: Math.floor(x),
        y: Math.floor(y)
    };
}

/** Returns the rows of a wheel step. A negative value scrolls up. */
function wheelRows(event: WheelInput, grid: Grid): number {
    switch (event.deltaMode) {
        case DOM_DELTA_LINE:
            return event.deltaY;
        case DOM_DELTA_PAGE:
            return event.deltaY * grid.rows;
        default:
            return event.deltaY / (grid.height / grid.rows);
    }
}

/**
 * Turns the pointer and the wheel events of a terminal into mouse reports for its program.
 * press, move and release return true when the event went to the program. wheel returns true when the caller must
 * stop the event, so that ghostty-web does not also scroll or send arrow keys.
 */
export class MouseReporter {
    /** The buttons that are down in a press that went to the program. 0 when no such press continues. */
    private down = 0;
    /** The position of the last report. A motion goes to the program only when this position changes. */
    private last: MousePosition | undefined;
    /** The rows of wheel scroll that did not go to the program yet. A trackpad sends many small steps. */
    private pendingRows = 0;
    private lastPressReported = false;

    constructor(private readonly target: MouseTarget) {}

    /** True when the last press went to the program. The terminal then ignores the mouse events and clicks of this press. */
    get ownsPress(): boolean {
        return this.lastPressReported;
    }

    /** True while a press that went to the program continues. */
    get dragging(): boolean {
        return this.down !== 0;
    }

    /**
     * Returns true when a press with these modifier keys goes to the program: the program uses the mouse, and the user
     * does not hold Shift or ⌘. The terminal then shows the arrow cursor in place of the text cursor, as Ghostty does.
     */
    takesPress(keys: Pick<ModifierKeys, 'shiftKey' | 'metaKey'>): boolean {
        return !keys.shiftKey && !keys.metaKey && this.usesMouse();
    }

    /** Handles a pointerdown event. A pointerdown comes only for the first button. The next buttons come as a move. */
    press(event: PointerInput): boolean {
        const grid = this.target.grid();
        const reportedButton = event.pointerType === 'mouse' && (event.buttons & REPORTED_BUTTONS) !== 0;
        this.lastPressReported = !!grid && reportedButton && this.takesPress(event);
        if (!grid || !this.lastPressReported) {
            return false;
        }
        this.update(grid, event);
        return true;
    }

    /** Handles a pointermove event. It can also press or release a second button. */
    move(event: PointerInput): boolean {
        const grid = this.target.grid();
        if (!grid || event.pointerType !== 'mouse') {
            return false;
        }
        if (this.dragging) {
            this.update(grid, event);
            return true;
        }
        // A motion without a button goes to a program in the "any events" mode. The event continues to ghostty-web,
        // so that a link under the pointer still shows.
        if ((event.buttons & REPORTED_BUTTONS) === 0 && this.usesMouse()) {
            this.motion(grid, event, undefined);
        }
        return false;
    }

    /** Handles a pointerup event. */
    release(event: PointerInput): boolean {
        const grid = this.target.grid();
        if (!this.dragging || !grid || event.pointerType !== 'mouse') {
            return false;
        }
        this.update(grid, event);
        return true;
    }

    /**
     * Releases the buttons of a press that went to the program, at the last position. Use it when the press stops
     * without a pointerup, for example when the browser cancels the pointer. Otherwise the program keeps a pressed button.
     */
    cancel(): void {
        if (this.dragging && this.last) {
            const modes = this.modes();
            for (const [bit, button] of BUTTON_BITS) {
                if (this.down & bit) {
                    this.send({ ...this.last, action: 'release', button, shift: false, alt: false, ctrl: false }, modes);
                }
            }
        }
        this.down = 0;
    }

    /** Handles a wheel event. */
    wheel(event: WheelInput): boolean {
        const grid = this.target.grid();
        if (!grid) {
            return false;
        }
        if (!this.usesMouse()) {
            // ghostty-web 0.4 sends the arrow keys for the wheel on each alternate screen. Terminals do this only in the
            // alternate scroll mode. This mode is on by default, but a program can turn it off.
            return this.target.isAlternateScreen() && !this.target.getMode(MOUSE_MODE.alternateScroll);
        }
        // The program gets only vertical steps. A trackpad also sends small horizontal steps while the user scrolls.
        if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) {
            return true;
        }
        const rows = wheelRows(event, grid);
        if (Math.sign(rows) !== Math.sign(this.pendingRows)) {
            this.pendingRows = 0;
        }
        this.pendingRows += rows;
        if (Math.abs(this.pendingRows) < 1) {
            return true;
        }
        // One report for each wheel event, as in xterm.js. The program selects how far one step scrolls. Keep the part
        // of a row for the next event.
        this.pendingRows %= 1;
        this.send(this.report(grid, event, 'press', rows < 0 ? 'wheelUp' : 'wheelDown'), this.modes());
        return true;
    }

    /** Returns true when the program asks for mouse events and the view shows the screen of the program. */
    private usesMouse(): boolean {
        return this.modes().events !== 'none' && !this.target.isScrolledBack();
    }

    private modes(): MouseModes {
        return mouseModes(mode => this.target.getMode(mode));
    }

    /** Sends the presses and the releases of the buttons that changed, or a motion when no button changed. */
    private update(grid: Grid, event: MouseInput): void {
        const buttons = event.buttons & REPORTED_BUTTONS;
        const changed = this.down ^ buttons;
        if (changed === 0) {
            this.motion(grid, event, BUTTON_BITS.find(([bit]) => buttons & bit)?.[1]);
            return;
        }
        const modes = this.modes();
        for (const [bit, button] of BUTTON_BITS) {
            if (changed & bit) {
                this.send(this.report(grid, event, buttons & bit ? 'press' : 'release', button), modes);
            }
        }
        this.down = buttons;
    }

    /** Sends a motion when the position changed. */
    private motion(grid: Grid, event: MouseInput, button: MouseButton | undefined): void {
        const modes = this.modes();
        const report = this.report(grid, event, 'motion', button);
        const last = this.last;
        const pixels = modes.format === 'sgrPixels';
        if (last && last.col === report.col && last.row === report.row && (!pixels || (last.x === report.x && last.y === report.y))) {
            return;
        }
        this.send(report, modes);
    }

    private report(grid: Grid, event: MouseInput, action: MouseReport['action'], button: MouseButton | undefined): MouseReport {
        const position = positionOnGrid(grid, event.clientX, event.clientY);
        return { ...position, action, button, shift: event.shiftKey, alt: event.altKey, ctrl: event.ctrlKey };
    }

    private send(report: MouseReport, modes: MouseModes): void {
        this.last = { col: report.col, row: report.row, x: report.x, y: report.y };
        const data = encodeMouse(report, modes);
        if (data) {
            this.target.send(data);
        }
    }
}

/**
 * The class of the host while a press goes to the program. The CSS then shows the arrow cursor, and the canvas does
 * not get the mouse events (pointer-events: none). The events then go to the host and continue through the page.
 */
export const MOUSE_OWNED_CLASS = 'terminal-mouse-reporting';

/**
 * Sends the mouse events of the terminal to its program when the program asks for them. See the top of this file.
 *
 * ghostty-web 0.4 selects text, opens links and shows its context menu from listeners on the canvas, and opens links
 * from a click listener on the host. While a press goes to the program, the host has MOUSE_OWNED_CLASS, so the
 * canvas does not get the events. Thus this function does not stop the events, and other listeners of the page still
 * get them: for example, a click in the terminal still closes a menu and selects the pane of a split.
 * Only the click stops at the host, because the link listener of ghostty-web is on the host.
 *
 * Call this function before terminal.open(host). Its listeners on the host must run before the listeners of
 * ghostty-web, and the capture listeners of an element run in the order of their registration.
 */
export function addMouseReporting(terminal: Terminal, host: HTMLElement, send: (data: string) => void): { dispose(): void } {
    const reporter = new MouseReporter({
        getMode: mode => terminal.getMode(mode),
        isAlternateScreen: () => terminal.buffer.active.type === 'alternate',
        isScrolledBack: () => terminal.getViewportY() >= 1,
        grid: () => {
            // ghostty-web makes the canvas exactly as large as the cells: the cell width multiplied by the columns.
            const rect = host.querySelector('canvas')?.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0 || terminal.cols <= 0 || terminal.rows <= 0) {
                return undefined;
            }
            return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, cols: terminal.cols, rows: terminal.rows };
        },
        send
    });
    const abort = new AbortController();
    const options = { capture: true, signal: abort.signal };
    const listen = <K extends keyof HTMLElementEventMap>(type: K, listener: (event: HTMLElementEventMap[K]) => void) =>
        host.addEventListener(type, listener, options);

    // A terminal without a canvas is not open yet, and its modes are not available.
    const updateClass = (keys: Pick<ModifierKeys, 'shiftKey' | 'metaKey'>) => {
        const owned = !!host.querySelector('canvas') && (reporter.dragging || reporter.takesPress(keys));
        host.classList.toggle(MOUSE_OWNED_CLASS, owned);
    };
    listen('pointerover', updateClass);
    listen('pointermove', updateClass);
    listen('keydown', updateClass);
    listen('keyup', updateClass);

    listen('pointerdown', event => {
        updateClass(event);
        if (reporter.press(event)) {
            // The program then gets the drag and the release also when the pointer leaves the terminal.
            host.setPointerCapture(event.pointerId);
            // The mousedown of this press does not give the focus, because its default action is prevented below.
            terminal.focus();
        }
    });
    listen('pointermove', event => reporter.move(event));
    listen('pointerup', event => {
        reporter.release(event);
        updateClass(event);
    });
    // The press can stop without a pointerup, for example when the pool moves the host to a different view.
    listen('pointercancel', () => reporter.cancel());
    listen('lostpointercapture', () => reporter.cancel());

    for (const type of ['mousedown', 'click', 'dblclick', 'contextmenu'] as const) {
        listen(type, event => {
            if (!reporter.ownsPress) {
                return;
            }
            // No text cursor, no text selection of the browser and no context menu. The "Copy" menu of the page
            // ignores a context menu event with a prevented default.
            event.preventDefault();
            // The canvas gets the event when the class came too late: the program turned on the mouse while the
            // pointer did not move. Then the listeners of ghostty-web on the canvas must not select text.
            if (type === 'click' || event.target !== host) {
                event.stopImmediatePropagation();
            }
        });
    }
    host.addEventListener(
        'wheel',
        event => {
            if (reporter.wheel(event)) {
                // The wheel listener of ghostty-web is on the host. It sends the arrow keys on the alternate screen.
                event.preventDefault();
                event.stopImmediatePropagation();
            }
        },
        { ...options, passive: false }
    );
    return { dispose: () => abort.abort() };
}
