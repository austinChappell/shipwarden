import { useEffect, useRef, useSyncExternalStore } from 'react';
import { CircleAlert, CircleCheck, Undo2 } from 'lucide-react';
import { CornerNotice } from './CornerNotice';
import { Button } from './ui';

/** The time that a toast stays on the screen, in milliseconds. */
const TOAST_MS = 2500;

/** A button in a toast, for example "Undo". A click runs it and closes the toast. */
export interface ToastAction {
    label: string;
    /** The tooltip of the button, for example the key that does the same. */
    title?: string;
    run(): void;
}

export interface ToastOptions {
    /** The button of the toast. A toast with a button shows a bar that tells the time until it closes. */
    action?: ToastAction;
    /** The time on the screen, in milliseconds. The default is 2.5 seconds. */
    duration?: number;
    /** True for a problem. The icon is red. */
    error?: boolean;
}

interface Toast extends ToastOptions {
    id: number;
    title: string;
    detail?: string;
}

let current: Toast | undefined;
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
    for (const listener of listeners) listener();
}

/** Shows a short message in the bottom-right corner. A new toast replaces the toast on the screen. */
export function showToast(title: string, detail?: string, options: ToastOptions = {}): void {
    current = { id: nextId++, title, detail, ...options };
    emit();
}

function close(id: number) {
    if (current?.id !== id) return;
    current = undefined;
    emit();
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/**
 * Shows the toast of `showToast`. It closes after a few seconds. While the pointer is on a toast with a button, the
 * time stops, so the user can read it and click the button. Put one host in the page.
 */
export function ToastHost() {
    const toast = useSyncExternalStore(subscribe, () => current);
    const timer = useRef<{ id: number; left: number; started: number; handle?: ReturnType<typeof setTimeout> }>(undefined);

    useEffect(() => {
        if (!toast) return;
        const state = { id: toast.id, left: toast.duration ?? TOAST_MS, started: Date.now(), handle: undefined as ReturnType<typeof setTimeout> | undefined };
        state.handle = setTimeout(() => close(toast.id), state.left);
        timer.current = state;
        return () => clearTimeout(state.handle);
    }, [toast]);

    if (!toast) return null;
    const pause = () => {
        const state = timer.current;
        if (!toast.action || state?.id !== toast.id || state.handle === undefined) return;
        clearTimeout(state.handle);
        state.handle = undefined;
        state.left = Math.max(0, state.left - (Date.now() - state.started));
    };
    const resume = () => {
        const state = timer.current;
        if (!toast.action || state?.id !== toast.id || state.handle !== undefined) return;
        state.started = Date.now();
        state.handle = setTimeout(() => close(toast.id), state.left);
    };
    const Icon = toast.error ? CircleAlert : toast.action ? Undo2 : CircleCheck;
    return (
        <CornerNotice>
            <div
                key={toast.id}
                className={`update-notice toast${toast.error ? ' error' : ''}${toast.action ? ' with-action' : ''}`}
                role="status"
                onMouseEnter={pause}
                onMouseLeave={resume}
            >
                <Icon size={16} strokeWidth={1.8} className="update-notice-icon" />
                <div className="update-notice-text">
                    <strong>{toast.title}</strong>
                    {toast.detail && <span className="update-notice-detail toast-detail">{toast.detail}</span>}
                </div>
                {toast.action && (
                    <Button
                        size="sm"
                        title={toast.action.title}
                        onClick={() => {
                            close(toast.id);
                            toast.action?.run();
                        }}
                    >
                        {toast.action.label}
                    </Button>
                )}
                {toast.action && <span className="toast-timer" style={{ animationDuration: `${toast.duration ?? TOAST_MS}ms` }} aria-hidden="true" />}
            </div>
        </CornerNotice>
    );
}
