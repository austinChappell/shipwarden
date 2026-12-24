import { describe, expect, it, vi } from 'vitest';
import type { TerminalSession } from '@shared/terminal';
import { PhonePrompts, type PhonePromptsOptions } from './phone-prompts';

const CWD = 'sw-ssh://b1/home/me/api';
const session: TerminalSession = { id: 'r1', title: 'Claude', cwd: CWD, worktreePath: CWD, isAgent: true, exited: false };
const PASTE = '\x1b[200~Fix the login page\x1b[201~';

function setup(timeouts: PhonePromptsOptions['timeouts'] = {}) {
    const state = { found: { ...session } as TerminalSession | undefined, connected: true, screen: '> ' as string | undefined };
    const writes: string[] = [];
    const onFailed = vi.fn();
    const onWrite = vi.fn();
    const prompts = new PhonePrompts({
        session: async () => state.found,
        checkInput: () => {
            if (!state.connected) throw new Error('The host "Build server" is connecting.');
        },
        screenText: async () => state.screen,
        write: (_id, data) => {
            writes.push(data);
            onWrite(data);
        },
        onChanged: () => undefined,
        onFailed,
        timeouts: { poll: 2, submit: 1, settle: 10, giveUp: 5000, ...timeouts }
    });
    return { state, writes, onFailed, onWrite, prompts, note: () => prompts.annotate(session).agentMessage };
}

describe('PhonePrompts', () => {
    it('keeps the prompt while the agent asks a question and the app takes the host', async () => {
        const { state, writes, onFailed, prompts, note } = setup();
        state.screen = 'Do you trust this folder?';
        const sent = prompts.send(session, 'Fix the login page');
        await vi.waitFor(() => expect(note()).toContain('The agent is asking a question.'));
        // The app opens. The helper has no connection, and the output does not load.
        state.connected = false;
        state.screen = undefined;
        await vi.waitFor(() => expect(note()).toContain('is connecting'));
        // The host is connected before its output and its sessions are here.
        state.connected = true;
        await vi.waitFor(() => expect(note()).toContain('does not load'));
        expect(writes).toEqual([]);
        state.screen = '> ';
        await sent;
        expect(writes).toEqual([PASTE, '\r']);
        expect(note()).toBeUndefined();
        expect(onFailed).not.toHaveBeenCalled();
    });

    it('sends only Enter when the agent got the text before the link dropped', async () => {
        const { state, writes, onWrite, prompts, note } = setup();
        onWrite.mockImplementationOnce(() => (state.connected = false));
        const sent = prompts.send(session, 'Fix the login page');
        await vi.waitFor(() => expect(note()).toContain('is connecting'));
        state.screen = '> Fix the login page';
        state.connected = true;
        await sent;
        expect(writes).toEqual([PASTE, '\r']);
    });

    it('sends the text again when the host did not get it', async () => {
        const { state, writes, onWrite, prompts, note } = setup();
        onWrite.mockImplementationOnce(() => (state.connected = false));
        const sent = prompts.send(session, 'Fix the login page');
        await vi.waitFor(() => expect(note()).toContain('is connecting'));
        state.connected = true;
        await sent;
        expect(writes).toEqual([PASTE, PASTE, '\r']);
    });

    it('waits while the screen of an agent that starts slowly is empty', async () => {
        const { state, writes, prompts, note } = setup();
        state.screen = '\n  \n';
        const sent = prompts.send(session, 'Fix the login page');
        await vi.waitFor(() => expect(note()).toContain('The agent is starting.'));
        state.screen = 'Do you trust this folder?';
        await vi.waitFor(() => expect(note()).toContain('The agent is asking a question.'));
        expect(writes).toEqual([]);
        state.screen = '> ';
        await sent;
        expect(writes).toEqual([PASTE, '\r']);
    });

    it.each([
        ['has the text', '> Fix the login page', [PASTE, '\r']],
        ['does not have the text', '> ', [PASTE, PASTE, '\r']]
    ])('does not answer a dialog that opens after the paste, when the agent then %s', async (_name, screen, expected) => {
        const { state, writes, onWrite, prompts, note } = setup();
        onWrite.mockImplementationOnce(() => (state.screen = 'Do you trust this folder?'));
        const sent = prompts.send(session, 'Fix the login page');
        await vi.waitFor(() => expect(note()).toContain('The agent is asking a question.'));
        expect(writes).toEqual([PASTE]);
        state.screen = screen;
        await sent;
        expect(writes).toEqual(expected);
    });

    it('sends a prompt that contains the text of a dialog', async () => {
        const { state, writes, onWrite, prompts, note } = setup();
        const prompt = 'Change the "Press Enter to confirm" hint in the login dialog';
        onWrite.mockImplementationOnce(() => (state.screen = `> ${prompt}`));
        await prompts.send(session, prompt);
        expect(writes).toEqual([`\x1b[200~${prompt}\x1b[201~`, '\r']);
        expect(note()).toBeUndefined();
    });

    it('sends only Enter after a drop of the link, also when the prompt contains the text of a dialog', async () => {
        const { state, writes, onWrite, prompts, note } = setup();
        const prompt = 'Change the "Press Enter to confirm" hint in the login dialog';
        onWrite.mockImplementationOnce(() => (state.connected = false));
        const sent = prompts.send(session, prompt);
        await vi.waitFor(() => expect(note()).toContain('is connecting'));
        state.screen = `> ${prompt}`;
        state.connected = true;
        await sent;
        expect(writes).toEqual([`\x1b[200~${prompt}\x1b[201~`, '\r']);
    });

    it('tells the user when the agent ended, closed, or did not become ready', async () => {
        const ended = setup();
        ended.state.found = { ...session, exited: true };
        await ended.prompts.send(session, 'x');
        expect(ended.onFailed).toHaveBeenCalledExactlyOnceWith(session, 'The agent did not get your prompt. The agent ended. Send the prompt again.');

        const closed = setup();
        closed.state.found = undefined;
        await closed.prompts.send(session, 'x');
        expect(closed.onFailed.mock.calls[0][1]).toContain('The agent closed.');

        const asks = setup({ giveUp: 10 });
        asks.state.screen = 'Do you trust this folder?';
        await asks.prompts.send(session, 'x');
        expect(asks.note()).toContain('did not get your prompt');
        expect(asks.writes).toEqual([]);
        // The next input of the user, or the work of the agent, removes the note.
        expect(asks.prompts.annotate({ ...session, agentState: 'working' }).agentMessage).toBeUndefined();
        expect(asks.note()).toBeUndefined();
        ended.prompts.inputSent('r1');
        expect(ended.note()).toBeUndefined();
    });
});
