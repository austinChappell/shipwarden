import { describe, expect, it } from 'vitest';
import { addTranscriptLines, type ChatItem, promptText, type ChatToolItem, workingText } from './agent-chat';

const line = (entry: Record<string, unknown>) => JSON.stringify({ timestamp: '2026-11-12T10:00:00.000Z', ...entry });

describe('promptText', () => {
    it('keeps the text of the user', () => {
        expect(promptText('  Fix the bug  ')).toBe('Fix the bug');
    });

    it('shows a slash command with its arguments', () => {
        expect(promptText('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>12</command-args>')).toBe(
            '/review 12'
        );
        expect(promptText('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>')).toBe('/clear');
    });

    it('removes the tags that Claude Code puts around pasted text', () => {
        expect(promptText('\n\n<pasted_content id="a7ec">\nWork on this task.\n</pasted_content id="a7ec">\n')).toBe('Work on this task.');
        expect(promptText('Read this:\n<pasted_content id="cd8b">\nThe log\n</pasted_content id="cd8b">')).toBe('Read this:\n\nThe log');
    });

    it('removes the backslash that Claude Code adds to a pasted-content tag that the user typed', () => {
        expect(promptText('I see this: <\\pasted_content id="cd8b">')).toBe('I see this: <pasted_content id="cd8b">');
        expect(promptText('<pasted_content id="a1">\nI see <\\pasted_content> and <\\/pasted_content>\n</pasted_content id="a1">')).toBe(
            'I see <pasted_content> and </pasted_content>'
        );
    });

    it('hides the messages that Claude Code adds', () => {
        expect(promptText('<local-command-stdout>done</local-command-stdout>')).toBeUndefined();
        expect(promptText('<system-reminder>x</system-reminder>')).toBeUndefined();
        expect(promptText('   ')).toBeUndefined();
    });

    it('shows a shell command with its "!" mark', () => {
        expect(promptText('<bash-input>git status</bash-input>')).toBe('! git status');
        expect(promptText('<bash-input>  </bash-input>')).toBeUndefined();
        expect(promptText('<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>')).toBeUndefined();
    });
});

describe('addTranscriptLines', () => {
    it('shows a prompt that the user sent while the agent worked', () => {
        const queued = line({
            type: 'attachment',
            uuid: 'q1',
            attachment: { type: 'queued_command', prompt: 'And another', commandMode: 'prompt', origin: { kind: 'human' } }
        });
        const other = line({ type: 'attachment', uuid: 'q2', attachment: { type: 'edited_text_file', filename: 'a.ts' } });
        const sidechain = line({ type: 'attachment', uuid: 'q3', isSidechain: true, attachment: { type: 'queued_command', prompt: 'Hidden' } });
        const items = addTranscriptLines([], [queued, other, sidechain]);
        expect(items).toEqual([{ kind: 'user', id: 'q1', text: 'And another', at: Date.parse('2026-11-12T10:00:00.000Z') }]);
    });

    it('makes user, agent, and tool items, and sets the tool result', () => {
        const items = addTranscriptLines(
            [],
            [
                line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Run the tests' } }),
                line({
                    type: 'assistant',
                    uuid: 'a1',
                    message: { content: [{ type: 'thinking', thinking: 'hm' }] }
                }),
                line({
                    type: 'assistant',
                    uuid: 'a2',
                    message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }] }
                }),
                line({
                    type: 'user',
                    uuid: 'u2',
                    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '3 passed' }] }] }
                }),
                line({ type: 'assistant', uuid: 'a3', message: { content: [{ type: 'text', text: 'All **3** tests pass.' }] } })
            ]
        );
        expect(items.map(item => item.kind)).toEqual(['user', 'tool', 'agent']);
        expect(items[0]).toMatchObject({ text: 'Run the tests', at: Date.parse('2026-11-12T10:00:00.000Z') });
        expect(items[1]).toMatchObject({ summary: 'Run the tests', detail: 'npm test', status: 'ok', result: '3 passed' });
        expect(items[2]).toMatchObject({ text: 'All **3** tests pass.' });
    });

    it('updates a tool call of an earlier read, and does not change the old list', () => {
        const first = addTranscriptLines(
            [],
            [line({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x/App.tsx' } }] } })]
        );
        const second = addTranscriptLines(first, [
            line({ type: 'user', uuid: 'u1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'No such file' }] } })
        ]);
        expect((first[0] as ChatToolItem).status).toBe('running');
        expect(second[0]).toMatchObject({ summary: 'Reading App.tsx', status: 'error', result: 'No such file' });
    });

    it('ignores meta, sidechain, other entry types, bad JSON, and lines that it already has', () => {
        const prompt = line({ type: 'user', uuid: 'u1', message: { content: 'Hello' } });
        const items = addTranscriptLines(
            [],
            [
                prompt,
                prompt,
                'not json "message"',
                line({ type: 'user', uuid: 'u2', isMeta: true, message: { content: 'Caveat' } }),
                line({ type: 'assistant', uuid: 'a1', isSidechain: true, message: { content: [{ type: 'text', text: 'sub' }] } }),
                line({ type: 'attachment', uuid: 'x', message: { content: 'x' } }),
                line({ type: 'user', uuid: 'u3', message: { content: '<local-command-stdout></local-command-stdout>' } })
            ]
        );
        expect(items).toEqual([{ kind: 'user', id: 'u1', text: 'Hello', at: Date.parse('2026-11-12T10:00:00.000Z') }]);
    });

    it('keeps the images of a prompt as data URLs, and removes the image marks from the text', () => {
        const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
        const bad = { type: 'image', source: { type: 'base64', media_type: 'text/html', data: 'PGI+' } };
        const items = addTranscriptLines(
            [],
            [
                line({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '[Image #1]\n\nLook at this' }, image] } }),
                line({ type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: '[Image #2]' }, image] } }),
                line({ type: 'user', uuid: 'u3', message: { content: [{ type: 'text', text: 'Bad' }, bad] } })
            ]
        );
        expect(items[0]).toMatchObject({ kind: 'user', text: 'Look at this', images: ['data:image/png;base64,iVBORw0KGgo='] });
        expect(items[1]).toMatchObject({ kind: 'user', text: '', images: ['data:image/png;base64,iVBORw0KGgo='] });
        expect(items[2]).toMatchObject({ text: 'Bad' });
        expect(items[2]).not.toHaveProperty('images');
    });
});

describe('workingText', () => {
    const user: ChatItem = { kind: 'user', id: 'u1', text: 'Fix it' };
    const tool = (summary: string): ChatItem => ({ kind: 'tool', id: summary, name: 'Bash', summary, status: 'ok' });

    it('shows the message of the agent when no tool row has its text', () => {
        expect(workingText([user], 'Reading your prompt')).toBe('Reading your prompt');
        expect(workingText([user, tool('Run the tests')], 'Read the log')).toBe('Read the log');
    });

    it('shows "Working" when a tool row of the current turn has the same text', () => {
        expect(workingText([user, tool('Run the tests'), tool('Read the log')], 'Run the tests')).toBe('Working');
    });

    it('ignores the tool rows of an earlier turn', () => {
        expect(workingText([tool('Run the tests'), user], 'Run the tests')).toBe('Run the tests');
    });

    it('shows "Working" without a message', () => {
        expect(workingText([], undefined)).toBe('Working');
    });
});
