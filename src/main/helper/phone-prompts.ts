import { bracketedPaste, showsAgentDialog, showsAgentDialogAfterPaste } from '@shared/agent-text';
import { HOST_SETTLE_MS } from '@shared/host-wait';
import type { TerminalSession } from '@shared/terminal';

/** The time that a prompt waits for its agent. After it, a late prompt can be a surprise for the user. */
const GIVE_UP_MS = 30 * 60_000;
/** The time between the text and Enter. Claude Code takes text and Enter in one chunk as a paste. */
const SUBMIT_DELAY_MS = 200;
const POLL_MS = 1000;
/** The number of characters that must be on the screen to know that the agent got the paste. */
const PASTE_CHECK_CHARS = 20;

export interface PhonePromptsOptions {
    /** Finds a session on this Mac or on an SSH host, also while the app has the connections to the hosts. */
    session(id: string): Promise<TerminalSession | undefined>;
    /** Throws an error when the SSH host of the session is not connected. */
    checkInput(session: TerminalSession): void;
    /** The text of the screen of a session. Undefined when the output does not load, for example after a drop of the link. */
    screenText(session: TerminalSession): Promise<string | undefined>;
    write(id: string, data: string): void;
    /** The note of an agent changed. */
    onChanged(): void;
    /** The agent did not get the prompt, and no more tries follow. */
    onFailed(session: TerminalSession, note: string): void;
    /** Only the tests change them. */
    timeouts?: { giveUp?: number; submit?: number; poll?: number; settle?: number };
}

/** The agent cannot get the prompt anymore. */
class PromptLost extends Error {}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const squash = (text: string) => text.replace(/\s+/g, '');

/** Returns true when the screen shows the start of the prompt, or the mark of Claude Code for a long paste. */
function showsPrompt(screen: string, prompt: string): boolean {
    const text = squash(screen);
    return text.includes(squash(prompt).slice(0, PASTE_CHECK_CHARS)) || /\[Pastedtext#\d+/i.test(text);
}

/**
 * Returns why the agent cannot get input now, or undefined. An agent that starts slowly has an empty screen. Its first
 * output can be a dialog, for example the folder trust question. After the paste, the screen can show the prompt
 * (`pasted`), and a dialog text in it is not a question of the agent.
 */
function screenWait(screen: string, pasted: string | undefined): string | undefined {
    if (!screen.trim()) return 'The agent is starting.';
    const asks = pasted === undefined ? showsAgentDialog(screen) : showsAgentDialogAfterPaste(screen, pasted);
    return asks ? 'The agent is asking a question. Answer it first.' : undefined;
}

/**
 * Sends the prompts of the agents that the helper started for the phone. The phone got its answer already, so a prompt
 * must not get lost without a message.
 *
 * A prompt waits while the agent asks a question, and while the SSH host of the agent is not connected. The connections to
 * the hosts can move to the app in that time. So each try finds the session again, and the input goes through the process
 * that has the connection. The phone shows the reason of the wait as the message of the agent.
 */
export class PhonePrompts {
    private readonly notes = new Map<string, { text: string; failed: boolean }>();

    constructor(private readonly options: PhonePromptsOptions) {}

    /** Sends the prompt when the agent can get it. It never rejects. */
    async send(session: TerminalSession, prompt: string): Promise<void> {
        const { timeouts = {} } = this.options;
        const deadline = Date.now() + (timeouts.giveUp ?? GIVE_UP_MS);
        const state = { pasted: false, missingSince: undefined as number | undefined };
        for (;;) {
            let reason: string | undefined;
            let lost = false;
            try {
                reason = await this.tryOnce(session, prompt, state);
            } catch (error) {
                reason = error instanceof Error ? error.message : String(error);
                lost = error instanceof PromptLost;
            }
            if (!reason) {
                this.setNote(session.id, undefined);
                return;
            }
            if (lost || Date.now() >= deadline) {
                const text = `The agent did not get your prompt. ${reason} Send the prompt again.`;
                this.setNote(session.id, { text, failed: true });
                this.options.onFailed(session, text);
                return;
            }
            this.setNote(session.id, { text: `Your prompt is waiting. ${reason}`, failed: false });
            await delay(timeouts.poll ?? POLL_MS);
        }
    }

    /** Adds the note about the prompt to a session, as the message of its agent. */
    annotate(session: TerminalSession): TerminalSession {
        const note = this.notes.get(session.id);
        if (!note) return session;
        // The user gave the agent its work in a different way, for example on the Mac.
        if (note.failed && session.agentState === 'working') {
            this.notes.delete(session.id);
            return session;
        }
        return { ...session, agentMessage: note.text };
    }

    /** The note about the prompt of an agent, for a snapshot that the app made. */
    note(id: string): string | undefined {
        return this.notes.get(id)?.text;
    }

    /** The user sent input to the agent. A note about a prompt that failed is not necessary anymore. */
    inputSent(id: string): void {
        if (this.notes.get(id)?.failed) this.setNote(id, undefined);
    }

    /** Returns why the prompt must wait, or undefined after the agent got the prompt. */
    private async tryOnce(session: TerminalSession, prompt: string, state: { pasted: boolean; missingSince?: number }): Promise<string | undefined> {
        const { options } = this;
        const screen = await this.readyScreen(session, state);
        if (screen === undefined) return 'The output of the agent does not load.';
        const wait = screenWait(screen, state.pasted ? prompt : undefined);
        if (wait) return wait;
        // The link can drop after the paste. When the agent has the text, a second paste would add it again.
        if (!state.pasted || !showsPrompt(screen, prompt)) {
            options.write(session.id, bracketedPaste(prompt));
            state.pasted = true;
            await delay(options.timeouts?.submit ?? SUBMIT_DELAY_MS);
            // The new output shows that the link still works. The host ignores input after a drop of the link.
            const after = await this.readyScreen(session, state);
            if (after === undefined) return 'The connection to the agent stopped.';
            // A dialog can open after the paste. Enter would select its default answer.
            const waitAfter = screenWait(after, prompt);
            if (waitAfter) return waitAfter;
        }
        options.write(session.id, '\r');
        return undefined;
    }

    /** Checks that the agent runs and that its host is connected. Then returns the text of its screen. */
    private async readyScreen(session: TerminalSession, state: { missingSince?: number }): Promise<string | undefined> {
        const current = await this.options.session(session.id);
        if (current?.exited) throw new PromptLost('The agent ended.');
        try {
            this.options.checkInput(session);
        } catch (error) {
            state.missingSince = undefined;
            throw error;
        }
        if (!current) {
            // A host is connected before its sessions are in the list.
            state.missingSince ??= Date.now();
            if (Date.now() - state.missingSince >= (this.options.timeouts?.settle ?? HOST_SETTLE_MS)) throw new PromptLost('The agent closed.');
            throw new Error('The agent is not in the list of its host yet.');
        }
        state.missingSince = undefined;
        return this.options.screenText(current);
    }

    private setNote(id: string, note: { text: string; failed: boolean } | undefined): void {
        if (this.notes.get(id)?.text === note?.text) return;
        if (note) this.notes.set(id, note);
        else this.notes.delete(id);
        this.options.onChanged();
    }
}
