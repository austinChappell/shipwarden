import { DEFAULT_REVIEW_STRICTNESS, isReviewStrictness, type ReviewerLevel, type ReviewStrictness } from './review-strictness';
import { checkPrompt, extractJson, readReview, reviewPrompt, type ParsedReview, type ReviewPromptInput } from './agent-review';

/**
 * A review swarm: more than one agent reviews a pull request.
 *
 * 1. Specialist reviewers look at one area each, for example security or architecture. They run at the same time.
 * 2. Check rounds: an agent reads the review of the agents before it and writes a better review. It removes wrong
 *    comments and duplicates, and adds the problems that the review missed. Each round checks the result of the round
 *    before it.
 *
 * Without reviewers, one agent does a general review. Without rounds, the comments of all reviewers go into the review.
 */

/** A specialist reviewer of an agent review. */
export interface Reviewer {
    /** A short ID, for the CLI and the settings, for example "security". */
    id: string;
    /** The name in the UI and on the comments, for example "Security". */
    name: string;
    /** What the reviewer looks for. The review prompt contains it. */
    focus: string;
    /** The ID of the agent that does the review. Without it, the agent of the repository. */
    agentId?: string;
    /** The model of the agent, for example "opus". Without it, the agent uses its own setting. See `reviewAgent`. */
    model?: string;
    /** The default strictness of the reviewer. Without it, the default of the repository or the global default. */
    strictness?: ReviewStrictness;
}

export interface ReviewSwarmSettings {
    /** All reviewers: the built-in reviewers and the reviewers of the user. */
    reviewers: Reviewer[];
    /** The IDs of the reviewers of a review without a selection. Empty: one agent does a general review. */
    defaultReviewers: string[];
    /** The number of check rounds of a review without a selection. 0: no check. */
    rounds: number;
    /** The ID of the agent that checks the review. Without it, the agent of the repository. */
    checkerAgentId?: string;
    /** The model of the agent that checks the review. Without it, the agent uses its own setting. */
    checkerModel?: string;
    /**
     * The IDs of the built-in reviewers that these settings got. A built-in reviewer of a newer version is not in the
     * list, so ShipWarden adds it one time. A reviewer that the user removed is in the list, so it stays removed.
     */
    knownBuiltIns: string[];
}

/** The most check rounds of one review. Each round costs one more agent run. */
export const MAX_REVIEW_ROUNDS = 3;

/** The most reviewers of one review. Each reviewer costs one agent run. */
export const MAX_REVIEWERS = 12;

/** The maximum length of the focus text of a reviewer. */
export const MAX_REVIEWER_FOCUS = 2_000;

/** The reviewers that ShipWarden gives. The user can change them, remove them, and add more. */
export const BUILT_IN_REVIEWERS: readonly Reviewer[] = [
    {
        id: 'security',
        name: 'Security',
        focus: 'Security. Find injection, unsafe input, secrets in the code, missing checks of access, unsafe defaults, and data that goes to the wrong place.'
    },
    {
        id: 'architecture',
        name: 'Architecture',
        focus: 'Architecture. Find code in the wrong module or layer, wrong dependencies between modules, duplicated logic, and designs that make the next change difficult.'
    },
    {
        id: 'patterns',
        name: 'Patterns',
        focus: 'The patterns and conventions of the repository. Read code near the changes and the docs of the repository. Find code that does not follow them, for example names, error handling, state, and tests.'
    },
    {
        id: 'product',
        name: 'Product',
        focus: 'The product and the user. Find changes that do not do what the description of the pull request says, wrong behavior for the user, missing states (empty, loading, and error), and unclear text in the UI.'
    },
    {
        id: 'tests',
        name: 'Tests',
        focus: 'Tests. Find changed behavior without a test, tests that do not check the change, edge cases without a test, and tests that can fail at random.'
    },
    {
        id: 'performance',
        name: 'Performance',
        focus: 'Performance. Find slow loops, repeated work, too many network calls or renders, large memory use, and work that blocks the user.'
    },
    {
        id: 'compliance',
        name: 'Compliance',
        focus: 'Compliance. Find personal or sensitive data that the code collects, logs, keeps, or sends without a need, missing consent, missing deletion or retention rules, missing audit records, and dependencies with a license that does not fit. Read the policies in the repository, and find changes that break them. Name the rule or the policy of each problem. Do not guess which laws apply.'
    },
    {
        id: 'adversarial',
        name: 'Adversarial',
        focus: 'An adversarial review of the full change. Assume that the change has a defect, and try to prove it. Attack the assumptions of the author: unexpected input, a wrong order of events, two actions at the same time, a failure in the middle of the work, old data, and bad use on purpose. Give the exact steps or the input that cause each failure. Do not write about a failure that you cannot explain from the code.'
    }
];

/** The built-in reviewers of the versions that did not save `knownBuiltIns`. */
const FIRST_BUILT_INS: readonly string[] = ['security', 'architecture', 'patterns', 'product', 'tests', 'performance'];

export const DEFAULT_REVIEW_SWARM: ReviewSwarmSettings = {
    reviewers: BUILT_IN_REVIEWERS.map(reviewer => ({ ...reviewer })),
    defaultReviewers: [],
    rounds: 0,
    knownBuiltIns: BUILT_IN_REVIEWERS.map(reviewer => reviewer.id)
};

/** Returns a reviewer ID from a name: lowercase words with "-". */
export function reviewerId(name: string): string {
    return (
        name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || 'reviewer'
    );
}

/** Returns a whole number of rounds from 0 to `MAX_REVIEW_ROUNDS`, or undefined when the value is not a number. */
export function normalizeRounds(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    return Math.min(MAX_REVIEW_ROUNDS, Math.max(0, Math.round(value)));
}

function normalizeReviewer(value: unknown): Reviewer | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const raw = value as Record<string, unknown>;
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
    const focus = typeof raw.focus === 'string' ? raw.focus.trim().slice(0, MAX_REVIEWER_FOCUS) : '';
    if (!name || !focus) return undefined;
    const id = typeof raw.id === 'string' && raw.id.trim() ? reviewerId(raw.id) : reviewerId(name);
    const agentId = typeof raw.agentId === 'string' && raw.agentId.trim() ? raw.agentId.trim() : undefined;
    const model = normalizeModel(raw.model);
    return {
        id,
        name,
        focus,
        ...(agentId ? { agentId } : {}),
        ...(model ? { model } : {}),
        ...(isReviewStrictness(raw.strictness) ? { strictness: raw.strictness } : {})
    };
}

function normalizeModel(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Returns valid swarm settings from a saved value. A missing value gives the built-in reviewers. */
export function normalizeReviewSwarm(value: unknown): ReviewSwarmSettings {
    if (!value || typeof value !== 'object') return { ...DEFAULT_REVIEW_SWARM, reviewers: DEFAULT_REVIEW_SWARM.reviewers.map(item => ({ ...item })) };
    const raw = value as Record<string, unknown>;
    const reviewers: Reviewer[] = [];
    for (const item of Array.isArray(raw.reviewers) ? raw.reviewers : []) {
        const reviewer = normalizeReviewer(item);
        if (reviewer && !reviewers.some(other => other.id === reviewer.id)) reviewers.push(reviewer);
    }
    const known = Array.isArray(raw.knownBuiltIns) ? raw.knownBuiltIns : FIRST_BUILT_INS;
    for (const builtIn of BUILT_IN_REVIEWERS) {
        if (!known.includes(builtIn.id) && !reviewers.some(other => other.id === builtIn.id)) reviewers.push({ ...builtIn });
    }
    const ids = new Set(reviewers.map(reviewer => reviewer.id));
    const defaults = Array.isArray(raw.defaultReviewers) ? raw.defaultReviewers.filter((id): id is string => typeof id === 'string' && ids.has(id)) : [];
    const checkerAgentId = typeof raw.checkerAgentId === 'string' && raw.checkerAgentId.trim() ? raw.checkerAgentId.trim() : undefined;
    const checkerModel = normalizeModel(raw.checkerModel);
    return {
        reviewers: Array.isArray(raw.reviewers) ? reviewers : DEFAULT_REVIEW_SWARM.reviewers.map(item => ({ ...item })),
        defaultReviewers: [...new Set(defaults)].slice(0, MAX_REVIEWERS),
        rounds: normalizeRounds(raw.rounds) ?? 0,
        ...(checkerAgentId ? { checkerAgentId } : {}),
        ...(checkerModel ? { checkerModel } : {}),
        knownBuiltIns: [...DEFAULT_REVIEW_SWARM.knownBuiltIns]
    };
}

/**
 * The swarm defaults of one repository. A missing value uses the global value. The reviewers themselves are global.
 */
export interface RepoReviewSwarm {
    /** The IDs of the reviewers of a review without a selection. An empty list: one general review. */
    defaultReviewers?: string[];
    /** The number of check rounds of a review without a selection. */
    rounds?: number;
}

/** Returns valid repository swarm defaults, or undefined when the value has none. */
export function normalizeRepoReviewSwarm(value: unknown): RepoReviewSwarm | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const raw = value as Record<string, unknown>;
    const result: RepoReviewSwarm = {};
    if (Array.isArray(raw.defaultReviewers)) {
        const ids = raw.defaultReviewers.filter((id): id is string => typeof id === 'string' && !!id.trim()).map(id => reviewerId(id));
        result.defaultReviewers = [...new Set(ids)].slice(0, MAX_REVIEWERS);
    }
    const rounds = normalizeRounds(raw.rounds);
    if (rounds !== undefined) result.rounds = rounds;
    return Object.keys(result).length > 0 ? result : undefined;
}

/** Returns the swarm settings of a repository: the global settings with the defaults of the repository. */
export function withRepoSwarm(global: ReviewSwarmSettings, repo: RepoReviewSwarm | undefined): ReviewSwarmSettings {
    if (!repo) return global;
    const ids = new Set(global.reviewers.map(reviewer => reviewer.id));
    return {
        ...global,
        ...(repo.defaultReviewers ? { defaultReviewers: repo.defaultReviewers.filter(id => ids.has(id)) } : {}),
        ...(repo.rounds !== undefined ? { rounds: repo.rounds } : {})
    };
}

/**
 * Returns the swarm settings of a review of more than one repository, for example a PR group. When the repositories
 * have the same defaults, they apply. Else, the global defaults apply.
 */
export function sharedRepoSwarm(global: ReviewSwarmSettings, repos: readonly (RepoReviewSwarm | undefined)[]): ReviewSwarmSettings {
    const each = repos.map(repo => withRepoSwarm(global, repo));
    const key = (item: ReviewSwarmSettings) => JSON.stringify([[...item.defaultReviewers].sort(), item.rounds]);
    const keys = new Set(each.map(key));
    return keys.size === 1 ? each[0] : global;
}

/** The reviewers and the check rounds of one review. */
export interface SwarmPlan {
    /** Empty: one agent does a general review. */
    reviewers: Reviewer[];
    rounds: number;
    /** The ID of the agent that checks the review. Without it, the agent of the repository. */
    checkerAgentId?: string;
    /** The model of the agent that checks the review. */
    checkerModel?: string;
}

/** The choice of the user for one review. A missing value uses the settings. */
export interface SwarmChoice {
    /** The IDs of the reviewers. An empty list: one agent does a general review. */
    reviewers?: readonly string[];
    rounds?: number;
    /** The strictness of all agents of the review. It replaces the default strictness of each reviewer. */
    strictness?: ReviewStrictness;
}

/**
 * Returns the plan of a review from the settings and the choice of the user. An unknown reviewer ID gives an error
 * with the list of the valid IDs.
 */
export function swarmPlan(settings: ReviewSwarmSettings, choice: SwarmChoice = {}): SwarmPlan {
    const ids = choice.reviewers ?? settings.defaultReviewers;
    const unknown = ids.filter(id => !settings.reviewers.some(reviewer => reviewer.id === id));
    if (unknown.length > 0) {
        const valid = settings.reviewers.map(reviewer => reviewer.id).join(', ') || 'none';
        throw new Error(`No reviewer has the ID ${unknown.map(id => `"${id}"`).join(', ')}. The reviewers are: ${valid}.`);
    }
    const unique = [...new Set(ids)];
    if (unique.length > MAX_REVIEWERS) throw new Error(`A review can have ${MAX_REVIEWERS} reviewers at most.`);
    const reviewers = unique.map(id => {
        const reviewer = settings.reviewers.find(item => item.id === id) as Reviewer;
        return choice.strictness ? { ...reviewer, strictness: choice.strictness } : reviewer;
    });
    const rounds = choice.rounds === undefined ? settings.rounds : normalizeRounds(choice.rounds);
    if (rounds === undefined) throw new Error(`The number of check rounds must be a number from 0 to ${MAX_REVIEW_ROUNDS}.`);
    return {
        reviewers,
        rounds,
        ...(settings.checkerAgentId ? { checkerAgentId: settings.checkerAgentId } : {}),
        ...(settings.checkerModel ? { checkerModel: settings.checkerModel } : {})
    };
}

/**
 * Returns the reviewers of a plan whose strictness is not `level`, the strictness of the review. The check prompt names
 * them. Without this, a relaxed check removes the small problems that a strict reviewer must write about.
 */
export function ownReviewerLevels(plan: SwarmPlan, level: ReviewStrictness = DEFAULT_REVIEW_STRICTNESS): ReviewerLevel[] {
    return plan.reviewers.flatMap(({ name, strictness }) => (strictness && strictness !== level ? [{ name, strictness }] : []));
}

/** Returns a short text of a plan for a person, for example "Security and Tests, then 2 check rounds". */
export function swarmPlanText(plan: SwarmPlan): string {
    const names = plan.reviewers.map(reviewer => reviewer.name);
    const who =
        names.length === 0
            ? 'One general review'
            : names.length === 1
              ? names[0]
              : `${names.slice(0, -1).join(', ')}${names.length > 2 ? ',' : ''} and ${names.at(-1)}`;
    if (plan.rounds === 0) return who;
    return `${who}, then ${plan.rounds === 1 ? '1 check round' : `${plan.rounds} check rounds`}`;
}

/** One agent run of a swarm. `key` is unique in the swarm, for example "reviewer:security" or "check:1". */
export interface SwarmAskRequest {
    key: string;
    prompt: string;
    /** The ID of the agent. Without it, the agent of the repository. */
    agentId?: string;
    /** The model of the agent. Without it, the agent uses its own setting. */
    model?: string;
}

export type SwarmAsk = (request: SwarmAskRequest) => Promise<{ agent: string; answer: string }>;

/** The state of one agent run of a swarm. */
export type SwarmStepState = 'waiting' | 'running' | 'done' | 'failed';

/** One agent run of a swarm in the progress list. */
export interface SwarmStep {
    /** The key of the run, as in `SwarmAskRequest`. */
    key: string;
    /** The name for the user, for example "Security" or "Check round 1". */
    name: string;
    state: SwarmStepState;
    /** The error of a failed run. */
    error?: string;
}

/** The text of each step state for the user. */
export const SWARM_STEP_TEXT: Record<SwarmStepState, string> = { waiting: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed' };

/** Returns all steps of a plan before the review starts: the reviewers, then the check rounds. */
export function swarmSteps(plan: SwarmPlan): SwarmStep[] {
    const reviewers = plan.reviewers.length
        ? plan.reviewers.map(reviewer => ({ key: `reviewer:${reviewer.id}`, name: reviewer.name }))
        : [{ key: 'review', name: 'General review' }];
    const rounds = Array.from({ length: plan.rounds }, (_, index) => ({
        key: `check:${index + 1}`,
        name: plan.rounds > 1 ? `Check round ${index + 1}` : 'Check round'
    }));
    return [...reviewers, ...rounds].map(step => ({ ...step, state: 'waiting' }));
}

/** The progress of a swarm, for the status line and the progress list. */
export interface SwarmProgress {
    stage: 'review' | 'check';
    /** The text for the user, for example "2 of 4 reviewers are done". */
    text: string;
    /** All steps of the swarm, also the steps that did not start. */
    steps: SwarmStep[];
}

export interface SwarmResult<R = ParsedReview> {
    review: R;
    /** The names of the agents that answered, without duplicates. */
    agents: string[];
    /** The number of reviewers that gave a review. 0 for a general review. */
    reviewers: number;
    /** The number of check rounds that finished. */
    rounds: number;
    /** The runs that failed, for example "Security: the agent stopped". The result does not contain them. */
    failed: string[];
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Joins the reviews of the reviewers into one review: the summary of each reviewer under its name, then all comments.
 * The comments keep their reviewer.
 */
export function joinReviews(reviews: readonly { name: string; review: ParsedReview }[]): ParsedReview {
    if (reviews.length === 1) return reviews[0].review;
    return {
        summary: reviews
            .filter(item => item.review.summary.trim())
            .map(item => `**${item.name}:** ${item.review.summary.trim()}`)
            .join('\n\n'),
        comments: reviews.flatMap(item => item.review.comments),
        unplaced: reviews.flatMap(item => item.review.unplaced),
        ...(reviews.some(item => item.review.unreadable) ? { unreadable: true as const } : {})
    };
}

/**
 * The parts of a swarm that depend on the kind of review: one pull request, or a group of pull requests. `R` is the
 * parsed review.
 */
export interface SwarmShape<R> {
    /** The prompt of a general review, or of a specialist review with `reviewer`. */
    reviewPrompt(reviewer?: Reviewer): string;
    /** The prompt of a check round of `review`. */
    checkPrompt(review: R, round: { round: number; rounds: number }): string;
    /** Reads a JSON object of an agent. `reviewer` is the name of the specialist that wrote it. */
    read(data: object, reviewer?: string): R;
    /** The review of a general review whose answer is not JSON: all of the answer is the summary. */
    fallback(answer: string): R;
    /** Joins the reviews of two or more reviewers. */
    join(reviews: { name: string; review: R }[]): R;
}

/** Returns the JSON object of an answer. Throws an error when the answer has no JSON object. */
function answerObject(answer: string): object {
    const data = extractJson(answer);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('The answer is not JSON.');
    return data;
}

/**
 * Runs a review swarm and returns one review. Each reviewer and each check round is a separate agent run with its own
 * prompt, so no agent sees the work of another agent, except the review that a check round checks.
 * A failed reviewer does not stop the others. When all reviewers fail, the function throws. A failed check round keeps
 * the review of the round before it, and the next rounds do not run.
 */
export async function runSwarm<R>(
    shape: SwarmShape<R>,
    plan: SwarmPlan,
    ask: SwarmAsk,
    onProgress?: (progress: SwarmProgress) => void
): Promise<SwarmResult<R>> {
    const agents = new Set<string>();
    const failed: string[] = [];
    let steps = swarmSteps(plan);
    const setStep = (key: string, state: SwarmStepState, error?: string) => {
        steps = steps.map(step => (step.key === key ? { ...step, state, ...(error ? { error } : {}) } : step));
    };
    let review: R;
    if (plan.reviewers.length === 0) {
        setStep('review', 'running');
        onProgress?.({ stage: 'review', text: 'Agent review in progress', steps });
        const result = await ask({ key: 'review', prompt: shape.reviewPrompt() });
        agents.add(result.agent);
        const data = extractJson(result.answer);
        review = data && typeof data === 'object' && !Array.isArray(data) ? shape.read(data) : shape.fallback(result.answer);
        setStep('review', 'done');
    } else {
        const total = plan.reviewers.length;
        let done = 0;
        const progress = () => onProgress?.({ stage: 'review', text: `${done} of ${total} reviewers are done`, steps });
        for (const reviewer of plan.reviewers) setStep(`reviewer:${reviewer.id}`, 'running');
        progress();
        const results = await Promise.all(
            plan.reviewers.map(async reviewer => {
                const key = `reviewer:${reviewer.id}`;
                try {
                    const result = await ask({
                        key,
                        prompt: shape.reviewPrompt(reviewer),
                        ...(reviewer.agentId ? { agentId: reviewer.agentId } : {}),
                        ...(reviewer.model ? { model: reviewer.model } : {})
                    });
                    agents.add(result.agent);
                    const item = { name: reviewer.name, review: shape.read(answerObject(result.answer), reviewer.name) };
                    setStep(key, 'done');
                    return item;
                } catch (error) {
                    setStep(key, 'failed', errorText(error));
                    failed.push(`${reviewer.name}: ${errorText(error)}`);
                    return undefined;
                } finally {
                    done += 1;
                    progress();
                }
            })
        );
        const good = results.filter((item): item is { name: string; review: R } => !!item);
        if (good.length === 0) throw new Error(`All reviewers failed. ${failed.join(' ')}`);
        review = good.length === 1 ? good[0].review : shape.join(good);
    }
    let rounds = 0;
    for (let round = 1; round <= plan.rounds; round += 1) {
        const key = `check:${round}`;
        setStep(key, 'running');
        onProgress?.({ stage: 'check', text: plan.rounds > 1 ? `Check round ${round} of ${plan.rounds} is running` : 'Check round is running', steps });
        try {
            const result = await ask({
                key,
                prompt: shape.checkPrompt(review, { round, rounds: plan.rounds }),
                ...(plan.checkerAgentId ? { agentId: plan.checkerAgentId } : {}),
                ...(plan.checkerModel ? { model: plan.checkerModel } : {})
            });
            review = shape.read(answerObject(result.answer));
            agents.add(result.agent);
            rounds = round;
            setStep(key, 'done');
        } catch (error) {
            failed.push(`Check round ${round}: ${errorText(error)}`);
            break;
        }
    }
    return { review, agents: [...agents], reviewers: plan.reviewers.length, rounds, failed };
}

/** Runs a review swarm on one pull request. See `runSwarm`. */
export function runReviewSwarm(input: ReviewPromptInput, plan: SwarmPlan, ask: SwarmAsk, onProgress?: (progress: SwarmProgress) => void): Promise<SwarmResult> {
    const reviewerLevels = ownReviewerLevels(plan, input.strictness);
    const shape: SwarmShape<ParsedReview> = {
        reviewPrompt: reviewer => reviewPrompt(reviewer ? { ...input, reviewer, strictness: reviewer.strictness ?? input.strictness } : input),
        checkPrompt: (review, round) => checkPrompt({ ...input, reviewerLevels }, review, round),
        read: (data, reviewer) => readReview(data, input.files, reviewer),
        fallback: answer => ({ summary: answer.trim(), comments: [], unplaced: [], unreadable: true }),
        join: joinReviews
    };
    return runSwarm(shape, plan, ask, onProgress);
}
