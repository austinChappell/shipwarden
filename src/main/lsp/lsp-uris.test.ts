import { describe, expect, it } from 'vitest';
import { toAppMessage, toHostMessage } from './lsp-uris';

describe('the URIs of the messages of a language server on a host', () => {
    it('changes the URIs in the fields and in the keys, in both directions', () => {
        const app = {
            id: 1,
            result: {
                changes: { 'sw-ssh:/h1/home/me/a%20b.py': [{ newText: 'x' }] },
                documentChanges: [{ textDocument: { uri: 'sw-ssh:/h1/home/me/%40c.py', version: null } }],
                location: { targetUri: 'sw-ssh:/h1/usr/lib/d.py' }
            }
        };
        const host = {
            id: 1,
            result: {
                changes: { 'file:///home/me/a%20b.py': [{ newText: 'x' }] },
                documentChanges: [{ textDocument: { uri: 'file:///home/me/%40c.py', version: null } }],
                location: { targetUri: 'file:///usr/lib/d.py' }
            }
        };
        expect(toHostMessage(app, 'h1')).toEqual(host);
        expect(toAppMessage(host, 'h1')).toEqual(app);
    });

    it('gives the same URI for each encoding of a server', () => {
        expect(toAppMessage({ uri: 'file:///home/@me/(a).py' }, 'h1')).toEqual({ uri: 'sw-ssh:/h1/home/%40me/%28a%29.py' });
        expect(toHostMessage({ uri: 'sw-ssh://h1/home/me/a.py' }, 'h1')).toEqual({ uri: 'file:///home/me/a.py' });
    });

    it('does not change the text, the data of the server, and the URIs of other hosts or schemes', () => {
        const fromApp = { textDocument: { uri: 'sw-ssh:/other/a.py', text: 'sw-ssh:/h1/a' }, rootUri: 'file:///home/me', processId: null };
        expect(toHostMessage(fromApp, 'h1')).toEqual(fromApp);
        const fromServer = {
            newText: 'file:///a',
            data: { uri: 'file:///a' },
            command: { command: 'x', arguments: [{ uri: 'file:///a' }] },
            codeDescription: { href: 'https://example.com' }
        };
        expect(toAppMessage(fromServer, 'h1')).toEqual(fromServer);
    });
});
