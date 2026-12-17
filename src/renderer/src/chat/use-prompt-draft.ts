import { useTextDraft } from '../app/text-drafts';

/**
 * Returns a function that adds a text to the draft of a "Prompt the agents" card, and shows the card. The text that the
 * user typed already stays before it. `elementId` is the ID of the card.
 */
export function usePromptDraft(draftKey: string, elementId: string): (text: string) => void {
    const [draft, setDraft] = useTextDraft(draftKey);
    return text => {
        setDraft(draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text);
        document.getElementById(elementId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
}
