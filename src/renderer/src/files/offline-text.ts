import { MAX_TEXT_FILE_SIZE, type FileInfo } from '@shared/file-types';

/**
 * Returns the text of the bar above a file while its host is not connected. The size and the kind of a file can come from
 * the cache when the view does not have the content. `loaded` is true when the view has the full text or the image.
 */
export function offlineFileText(info: FileInfo | undefined, loaded: boolean): string {
    const text = info?.kind === 'text' || info?.kind === 'markdown';
    if (info && ((text && info.size > MAX_TEXT_FILE_SIZE) || !(text || info.kind === 'image'))) {
        // The players and the PDF viewer read a file in parts, so the view can have only a part of the file.
        return 'The file loads again when the host connects.';
    }
    if (!loaded) return 'The file loads when the host connects.';
    return text ? 'This tab keeps the file. ShipWarden saves it only when the host is connected.' : 'This tab keeps the image.';
}
