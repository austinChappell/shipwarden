import { useCallback, useMemo, useState } from 'react';
import { ChevronLeft, ClipboardList, GitPullRequest, Plus } from 'lucide-react';
import { PLAN_STATUS_LABELS, newPlan, planCounts, planGroups, type Plan } from '@shared/plans';
import type { ViewRoute } from '@shared/nav-history';
import type { Project } from '@shared/projects';
import { EmptyState } from '../components/EmptyState';
import { Button, Card, Chip, PageHeader } from '../components/ui';
import { formatAgo, pluralize } from '@shared/format';
import type { RepoColor } from '@shared/settings';
import { ItemChatButton, ItemChatPanel } from '../chat/ItemChatPanel';
import { usePromptDraft } from '../chat/use-prompt-draft';
import { canPromptStep } from './plan-actions';
import { PLAN_PROMPT_ID, PLAN_STATUS_TONES, PlanPage } from './PlanPage';
import { createPlan, usePlans } from './plan-queries';
import { NewPlanFromPullRequestsDialog } from './NewPlanFromPullRequestsDialog';
import { useRemoteHostOf } from '../hosts/host-queries';

interface Props {
    /** The active project. "New plan" makes the plan in it. */
    project: Project;
    /** All projects, in the order of the sidebar. The list shows the plans of each project. */
    projects: readonly Project[];
    repoLabel(repo: string): string;
    /** The color of a repository from its settings, as in the sidebar. */
    repoColor(repo: string): RepoColor | undefined;
    /** The page of the view is the ID of the open plan. */
    route: ViewRoute;
    onRoute(route: ViewRoute): void;
    onOpenWorktree(path: string, sessionId?: string): void;
    /** Opens the page of a PR group in the Review view. */
    onOpenGroup(id: string): void;
}

/**
 * The Plans view: the plans of all projects, and one plan. A plan starts as an idea. An agent reads all repositories
 * of the project of the plan and proposes steps. The user edits the steps and executes the plan.
 */
export function PlansView({ project, projects, repoLabel, repoColor, route, onRoute, onOpenWorktree, onOpenGroup }: Props) {
    const { plans: allPlans, loaded } = usePlans();
    const groups = useMemo(() => planGroups(allPlans, projects, project.id), [allPlans, projects, project.id]);
    const plans = useMemo(() => groups.flatMap(group => group.plans), [groups]);
    const open = route.page ? plans.find(plan => plan.id === route.page) : undefined;
    const openProject = open && projects.find(item => item.id === open.projectId);

    // The Mac and an SSH host can each have a clone with the same name. The plan page shows the host, so the user can
    // tell where a step runs.
    const hostOf = useRemoteHostOf();
    const planRepoLabel = useCallback(
        (repo: string) => {
            const host = hostOf(repo);
            return host ? `${repoLabel(repo)} (host ${host.name})` : repoLabel(repo);
        },
        [hostOf, repoLabel]
    );

    const putIntoPrompt = usePromptDraft(`plan:${open?.id}`, PLAN_PROMPT_ID);
    const [fromPullRequests, setFromPullRequests] = useState(false);

    const startPlan = async () => {
        const plan = newPlan(project.id, Date.now());
        // createPlan puts the plan in the cache at once, so the page can show it.
        const saving = createPlan(plan);
        onRoute({ page: plan.id });
        await saving;
    };

    if (open && openProject) {
        const subject = { kind: 'plan', id: open.id } as const;
        return (
            <div className="plans-view">
                <header className="form-page-back">
                    <Button variant="ghost" size="lg" className="view-back" icon={<ChevronLeft size={16} />} onClick={() => onRoute({})}>
                        Plans
                    </Button>
                    <div className="page-header-space" />
                    <ItemChatButton subject={subject} />
                </header>
                <div className="item-chat-layout">
                    <div className="plans-scroll">
                        <PlanPage
                            key={open.id}
                            plan={open}
                            project={openProject}
                            projects={projects}
                            repoLabel={planRepoLabel}
                            repoColor={repoColor}
                            onOpenWorktree={onOpenWorktree}
                            onClosed={() => onRoute({})}
                            onOpenPlan={id => onRoute({ page: id })}
                            onOpenGroup={onOpenGroup}
                        />
                    </div>
                    <ItemChatPanel
                        key={open.id}
                        subject={subject}
                        plan={open}
                        repos={openProject.repos.map(path => ({ name: repoLabel(path), path }))}
                        onUsePrompt={!open.coordinator && open.status !== 'draft' && open.steps.some(canPromptStep) ? putIntoPrompt : undefined}
                    />
                </div>
            </div>
        );
    }

    return (
        <div className="plans-view">
            <PageHeader
                icon={ClipboardList}
                title="Plans"
                meta={loaded && plans.length > 0 ? plansMeta(plans) : undefined}
                actions={
                    <Button
                        size="lg"
                        icon={<GitPullRequest size={14} />}
                        title={`Make a plan in ${project.name} for pull requests that exist, without a run`}
                        onClick={() => setFromPullRequests(true)}
                    >
                        From pull requests
                    </Button>
                }
                primary={
                    <Button size="lg" variant="primary" icon={<Plus size={14} />} title={`Make a plan in ${project.name}`} onClick={() => void startPlan()}>
                        New plan
                    </Button>
                }
            />
            <div className="plans-scroll">
                {loaded && plans.length === 0 ? (
                    <EmptyState
                        icon={ClipboardList}
                        title="Explore an idea"
                        actions={
                            <>
                                <Button size="lg" icon={<GitPullRequest size={14} />} onClick={() => setFromPullRequests(true)}>
                                    From pull requests
                                </Button>
                                <Button size="lg" variant="primary" icon={<Plus size={14} />} onClick={() => void startPlan()}>
                                    New plan
                                </Button>
                            </>
                        }
                    >
                        Write an idea for {project.name}. An agent reads all repositories of the project and proposes a plan in steps. You edit the steps, link
                        tasks, and then execute the plan. Each step gets its own worktree and pull request. Do you have the pull requests already? Make a plan
                        from them, without a run.
                    </EmptyState>
                ) : (
                    <div className="settings-page plans-page">
                        {groups.map(group => {
                            const headingId = `plans-group-${group.project.id}`;
                            return (
                                <section key={group.project.id} className="plans-group" aria-labelledby={headingId}>
                                    <h2 id={headingId}>
                                        <span>
                                            {group.project.name} <span className="plans-group-count">({group.plans.length})</span>
                                        </span>
                                        {group.project.id === project.id && <Chip>Current project</Chip>}
                                    </h2>
                                    <Card>
                                        {group.plans.map(plan => (
                                            <PlanRow key={plan.id} plan={plan} onOpen={() => onRoute({ page: plan.id })} />
                                        ))}
                                    </Card>
                                </section>
                            );
                        })}
                    </div>
                )}
            </div>
            {fromPullRequests && (
                <NewPlanFromPullRequestsDialog project={project} onClose={() => setFromPullRequests(false)} onCreated={id => onRoute({ page: id })} />
            )}
        </div>
    );
}

/** The meta line of the header: the number of drafts, or the number of plans when there are no drafts. */
function plansMeta(plans: readonly Plan[]): string {
    const drafts = plans.filter(plan => plan.status === 'draft').length;
    const running = plans.filter(plan => plan.status === 'running').length;
    const parts = [drafts > 0 ? pluralize(drafts, 'draft') : '', running > 0 ? `${running} running` : ''].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : pluralize(plans.length, 'plan');
}

function PlanRow({ plan, onOpen }: { plan: Plan; onOpen(): void }) {
    const counts = planCounts(plan);
    const done = plan.steps.filter(step => step.status === 'done').length;
    const opened = plan.steps.filter(step => step.pr).length;
    const parts = [
        plan.coordinator ? pluralize(counts.steps, 'worker') : pluralize(counts.steps, 'step'),
        plan.status === 'draft' ? pluralize(counts.pullRequests, 'pull request') : `${done} done`,
        opened > 0 ? `${pluralize(opened, 'pull request')} open` : '',
        `changed ${formatAgo(new Date(plan.updatedAt).toISOString())}`
    ].filter(Boolean);
    return (
        <button type="button" className="settings-row plan-row" onClick={onOpen}>
            <div className="settings-row-main">
                <div className="settings-row-text">
                    <div className="settings-row-label">
                        <Chip tone={PLAN_STATUS_TONES[plan.status]}>{PLAN_STATUS_LABELS[plan.status]}</Chip> {plan.title}
                    </div>
                    <div className="settings-row-description">{parts.join(' · ')}</div>
                </div>
            </div>
        </button>
    );
}
