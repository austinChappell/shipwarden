/** The open editor of a draft plan. It keeps the newest changes of the user for a short time before it saves them. */
export interface DraftEditor {
    /** Saves the changes that are not in the file. */
    flush(): Promise<void>;
    /** Shows the saved plan in place of the draft of the editor. */
    adopt(): void;
}

const editors = new Map<string, DraftEditor>();

/** Registers the open editor of a draft. Returns a function that removes it. */
export function registerDraftEditor(planId: string, editor: DraftEditor): () => void {
    editors.set(planId, editor);
    return () => {
        if (editors.get(planId) === editor) editors.delete(planId);
    };
}

/** Saves the changes of the open editor of a plan, so the saved plan is the plan that the user sees. */
export async function flushDraftEditor(planId: string): Promise<void> {
    await editors.get(planId)?.flush();
}

/** Shows the saved plan in its open editor. Call it after a change that the editor did not make. */
export function adoptSavedPlan(planId: string): void {
    editors.get(planId)?.adopt();
}
