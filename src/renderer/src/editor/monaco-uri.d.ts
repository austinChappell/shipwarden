/** The URI class of Monaco without the editor. The tests use it, because the full editor needs a browser. */
declare module 'monaco-editor/base/common/uri.js' {
    import { Uri } from 'monaco-editor';
    export { Uri as URI };
}
