import type { MergeQueueEntry, RepoRef } from '@shared/github';
import { MERGE_QUEUE_LIMIT, type MergeQueue } from '@shared/merge-queue';
import type { GitHubClient } from './github-client';

/** The merge queue of a branch. GitHub gives null for a branch without a merge queue. */
export const MERGE_QUEUE_QUERY = `query($owner: String!, $name: String!, $branch: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $branch) {
      url
      entries(first: $limit) {
        totalCount
        nodes {
          position state enqueuedAt estimatedTimeToMerge
          pullRequest { number title url author { login } }
        }
      }
    }
  }
}`;

interface GraphQlQueueEntry {
    position: number;
    state: MergeQueueEntry['state'];
    enqueuedAt: string | null;
    estimatedTimeToMerge: number | null;
    pullRequest: { number: number; title: string; url: string; author: { login: string } | null } | null;
}

/** Returns the merge queue of a branch, the next to merge first. Returns null when the branch has no merge queue. */
export async function fetchMergeQueue(client: GitHubClient, repo: RepoRef, branch: string): Promise<MergeQueue | null> {
    const data = await client.graphql<{
        repository: { mergeQueue: { url: string | null; entries: { totalCount: number; nodes: GraphQlQueueEntry[] } } | null } | null;
    }>(MERGE_QUEUE_QUERY, { owner: repo.owner, name: repo.name, branch, limit: MERGE_QUEUE_LIMIT });
    const queue = data.repository?.mergeQueue;
    if (!queue) return null;
    const items = queue.entries.nodes
        .filter((node): node is GraphQlQueueEntry & { pullRequest: NonNullable<GraphQlQueueEntry['pullRequest']> } => !!node.pullRequest)
        .map(node => ({
            position: node.position,
            state: node.state,
            number: node.pullRequest.number,
            title: node.pullRequest.title,
            url: node.pullRequest.url,
            author: node.pullRequest.author?.login ?? null,
            enqueuedAt: node.enqueuedAt ?? null,
            estimatedSeconds: node.estimatedTimeToMerge ?? null
        }))
        .sort((a, b) => a.position - b.position);
    return { branch, url: queue.url ?? null, items, total: queue.entries.totalCount };
}
