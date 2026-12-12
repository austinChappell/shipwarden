import type { GitHubClient } from './github-client';

// The CI state of a pull request without the checks of replaced workflow runs.
//
// GitHub calculates `statusCheckRollup.state` from all check runs of the head commit. When a newer run of the same
// workflow and event starts on the same commit, the jobs of the older run stay in the rollup. Thus a failed job of the
// older run gives FAILURE, also when the newer run passed. The checks view removes these jobs (see `markOldAttempts`).
// This module does the same for the lists, so that the lists and the checks view show the same state.

/** The number of pull requests in one request. */
const BATCH = 20;

/** The number of checks in one request. A pull request with more checks keeps the state of GitHub. */
const CONTEXT_LIMIT = 100;

export const CURRENT_CHECKS_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: ${CONTEXT_LIMIT}) {
                pageInfo { hasNextPage }
                nodes {
                  __typename
                  ... on CheckRun {
                    status conclusion
                    checkSuite { status workflowRun { databaseId event workflow { databaseId } } }
                  }
                  ... on StatusContext { state }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/** A check of the rollup. A check run has `status`. A commit status has `state`. */
export interface GraphQlRollupContext {
    __typename?: string;
    status?: string;
    conclusion?: string | null;
    checkSuite?: {
        status: string;
        workflowRun: { databaseId: number; event: string; workflow: { databaseId: number } } | null;
    } | null;
    state?: string;
}

interface GraphQlCurrentChecks {
    id: string;
    commits: {
        nodes: {
            commit: {
                statusCheckRollup: { contexts: { pageInfo: { hasNextPage: boolean }; nodes: (GraphQlRollupContext | null)[] } } | null;
            };
        }[];
    };
}

/** The rollup of a pull request without the checks of replaced runs. */
export interface CurrentRollup {
    state: string;
    counts: { state: string; count: number }[];
}

/** The rollup states that GitHub counts as failed. */
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED']);

/** The rollup states of a check that did not finish. */
const PENDING = new Set(['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED']);

/** True when a rollup state is a failure. Only these pull requests can have a wrong state. */
export function isFailedRollup(state: string | null | undefined): boolean {
    return state === 'FAILURE' || state === 'ERROR';
}

/** The state of one check, with the names of the counts of GitHub (`checkRunCountsByState`). */
function stateOf(context: GraphQlRollupContext): string {
    if (context.state) return context.state;
    return context.conclusion ?? context.status ?? 'PENDING';
}

/**
 * Calculates the rollup again without the checks of replaced runs. A newer run with the same workflow and the same
 * event, and a larger ID, replaces a run. While the newer run is active, a check of the older run counts as queued.
 * Returns undefined when no run is replaced. Then the state of GitHub is correct.
 */
export function currentRollup(contexts: readonly (GraphQlRollupContext | null)[]): CurrentRollup | undefined {
    const keyOf = (run: NonNullable<NonNullable<GraphQlRollupContext['checkSuite']>['workflowRun']>) => `${run.workflow.databaseId}:${run.event}`;
    const newest = new Map<string, { id: number; completed: boolean }>();
    for (const context of contexts) {
        const run = context?.checkSuite?.workflowRun;
        if (!run) continue;
        const current = newest.get(keyOf(run));
        if (!current || run.databaseId > current.id) {
            newest.set(keyOf(run), { id: run.databaseId, completed: context.checkSuite?.status === 'COMPLETED' });
        }
    }
    let replaced = false;
    const counts = new Map<string, number>();
    for (const context of contexts) {
        if (!context) continue;
        const run = context.checkSuite?.workflowRun;
        const latest = run ? newest.get(keyOf(run)) : undefined;
        let state = stateOf(context);
        if (run && latest && latest.id !== run.databaseId) {
            replaced = true;
            if (latest.completed) continue;
            state = 'QUEUED';
        }
        counts.set(state, (counts.get(state) ?? 0) + 1);
    }
    if (!replaced) return undefined;
    const states = [...counts.keys()];
    const state = states.some(item => FAILED.has(item)) ? 'FAILURE' : states.some(item => PENDING.has(item)) ? 'PENDING' : 'SUCCESS';
    return { state, counts: [...counts].map(([key, count]) => ({ state: key, count })) };
}

/**
 * Loads the checks of pull requests with a failed rollup, and returns the rollups that change, by the node ID of the
 * pull request. Give only the IDs of pull requests with a failed rollup (see `isFailedRollup`). The other states do
 * not change. When a request fails, its pull requests keep the state of GitHub.
 */
export async function fetchCurrentRollups(client: GitHubClient, ids: readonly string[]): Promise<Map<string, CurrentRollup>> {
    const result = new Map<string, CurrentRollup>();
    const batches: string[][] = [];
    for (let index = 0; index < ids.length; index += BATCH) batches.push(ids.slice(index, index + BATCH));
    await Promise.all(
        batches.map(async batch => {
            try {
                const data = await client.graphql<{ nodes: (GraphQlCurrentChecks | null)[] }>(CURRENT_CHECKS_QUERY, { ids: batch });
                for (const node of data.nodes) {
                    const contexts = node?.commits?.nodes[0]?.commit.statusCheckRollup?.contexts;
                    if (!node || !contexts || contexts.pageInfo.hasNextPage) continue;
                    const rollup = currentRollup(contexts.nodes);
                    if (rollup) result.set(node.id, rollup);
                }
            } catch {
                // The pull requests of this batch keep the state of GitHub.
            }
        })
    );
    return result;
}
