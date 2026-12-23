// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
(window as unknown as { shipwarden: unknown }).shipwarden = { files: {} };
vi.stubGlobal(
    'ResizeObserver',
    class {
        observe() {}
        disconnect() {}
    }
);
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ImageView, MediaPlayerView, PdfView } = await import('./MediaView');

const LATER = 'The file loads when the host connects.';

describe('the media views of a file on an SSH host', () => {
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;
    const onLoaded = vi.fn();
    const props = (offline: boolean) => ({ root: 'sw-ssh://box/srv/app', path: 'a', version: 0, offline, onError: vi.fn() });
    const fail = (selector: string) => act(async () => void container.querySelector(selector)?.dispatchEvent(new Event('error')));

    beforeEach(() => {
        vi.clearAllMocks();
        container = document.body.appendChild(document.createElement('div'));
        root = createRoot(container);
    });
    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    it('does not tell that an image is damaged while the host is offline, and loads it after the connect', async () => {
        const render = (offline: boolean) =>
            act(async () => root.render(createElement(ImageView, { ...props(offline), info: { kind: 'image', size: 1 }, onLoaded })));
        await render(true);
        await fail('img');
        expect(container.textContent).toContain(LATER);
        expect(container.textContent).not.toContain('damaged');
        expect(onLoaded).toHaveBeenLastCalledWith(false);
        await render(false);
        expect(container.querySelector('img')).not.toBeNull();
        await fail('img');
        expect(container.textContent).toContain('damaged');
    });

    it('does the same for a video and a PDF file', async () => {
        await act(async () => root.render(createElement(MediaPlayerView, { ...props(true), info: { kind: 'video', size: 1 } })));
        await fail('video');
        expect(container.textContent).toContain(LATER);
        const pdf = (offline: boolean) => act(async () => root.render(createElement(PdfView, { ...props(offline), info: { kind: 'pdf', size: 1 } })));
        await pdf(true);
        expect([container.querySelector('iframe'), container.textContent?.includes(LATER)]).toEqual([null, true]);
        await pdf(false);
        expect(container.querySelector('iframe')).not.toBeNull();
        // An open file stays when the host goes offline.
        await pdf(true);
        expect(container.querySelector('iframe')).not.toBeNull();
    });
});
