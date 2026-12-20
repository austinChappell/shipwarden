import { useRef, useState } from 'react';
import { GitPullRequest, X } from 'lucide-react';
import { MAX_PLAN_STEPS } from '@shared/plans';
import type { Project } from '@shared/projects';
import { errorText } from '../util';
import { Button, Field, IconButton, Input, TextArea } from '../components/ui';
import { useModal } from '../components/use-modal';
import { createPlanFromPullRequests } from './plan-actions';

interface Props {
    project: Project;
    onClose(): void;
    /** Opens the page of the new plan. */
    onCreated(id: string): void;
}

/** The links of the text: one link on each line. Spaces and commas also separate the links. */
export function pullRequestLinks(text: string): string[] {
    return text.split(/[\s,]+/).filter(Boolean);
}

/**
 * The dialog that creates a plan for pull requests that exist. Each pull request becomes a done step, in the order of
 * the list. The plan does not run, and no agent starts.
 */
export function NewPlanFromPullRequestsDialog({ project, onClose, onCreated }: Props) {
    const dialog = useRef<HTMLDivElement>(null);
    useModal(dialog);
    const [title, setTitle] = useState('');
    const [text, setText] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const links = pullRequestLinks(text);
    const tooMany = links.length > MAX_PLAN_STEPS;

    const submit = async () => {
        setBusy(true);
        setError(undefined);
        try {
            const plan = await createPlanFromPullRequests(project.id, title, links, project.repos);
            onCreated(plan.id);
            onClose();
        } catch (err) {
            setError(errorText(err));
            setBusy(false);
        }
    };

    return (
        <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && !busy && onClose()}>
            <div
                ref={dialog}
                className="modal add-group-dialog"
                role="dialog"
                aria-modal="true"
                aria-label="New plan from pull requests"
                onKeyDown={event => {
                    if (event.key === 'Escape' && !busy) onClose();
                }}
            >
                <header className="modal-header">
                    <GitPullRequest size={15} strokeWidth={1.8} />
                    <h2>New plan from pull requests</h2>
                    <span className="header-spacer" />
                    <IconButton icon={<X size={14} strokeWidth={1.8} />} label="Close" title="Close (Esc)" disabled={busy} onClick={onClose} />
                </header>
                <form
                    onSubmit={event => {
                        event.preventDefault();
                        if (links.length > 0 && !tooMany && !busy) void submit();
                    }}
                >
                    <div className="modal-body">
                        <p className="panel-note">
                            Each pull request becomes a done step of the plan, in the order of the list. The plan does not run, and no agent starts. Each pull
                            request must be in a repository of {project.name}.
                        </p>
                        <Field label="Title">
                            <Input
                                value={title}
                                disabled={busy}
                                placeholder="The title of the plan"
                                autoFocus
                                onChange={event => setTitle(event.target.value)}
                            />
                        </Field>
                        <Field
                            label="Pull requests"
                            hint={tooMany ? `A plan can have at most ${MAX_PLAN_STEPS} steps.` : 'Paste one link on each line, or write owner/name#12.'}
                        >
                            <TextArea
                                value={text}
                                rows={5}
                                disabled={busy}
                                placeholder={'https://github.com/owner/name/pull/12\nowner/name#13'}
                                aria-label="Pull request links"
                                onChange={event => {
                                    setText(event.target.value);
                                    setError(undefined);
                                }}
                            />
                        </Field>
                        {error && (
                            <div className="form-error" role="alert">
                                {error}
                            </div>
                        )}
                    </div>
                    <footer className="modal-footer">
                        <Button type="button" onClick={onClose} disabled={busy}>
                            Cancel
                        </Button>
                        <Button type="submit" variant="primary" disabled={busy || links.length === 0 || tooMany}>
                            {busy ? 'Creating…' : 'Create plan'}
                        </Button>
                    </footer>
                </form>
            </div>
        </div>
    );
}
