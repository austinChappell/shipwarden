import { withEmoji, type EditHistory, type GitHubUser } from '@shared/github';
import type { GitHubClient } from './github-client';

/** The largest number of versions that the history loads. GitHub shows the same number. */
export const EDIT_HISTORY_LIMIT = 50;

/**
 * Gets the versions of the text of a comment, a review, or a pull request. `diff` is the full text of the version,
 * not a diff. GitHub gives the versions with the newest first.
 */
export const EDIT_HISTORY_QUERY = `
query($id: ID!, $limit: Int!) {
  node(id: $id) {
    ... on Comment {
      includesCreatedEdit
      userContentEdits(first: $limit) {
        totalCount
        nodes { id editedAt diff deletedAt editor { login avatarUrl } }
      }
    }
  }
}`;

export interface GraphQlContentEdit {
    id: string;
    editedAt: string;
    diff: string | null;
    deletedAt: string | null;
    editor: GitHubUser | null;
}

export interface GraphQlEditHistory {
    node: {
        includesCreatedEdit?: boolean;
        userContentEdits?: { totalCount: number; nodes: (GraphQlContentEdit | null)[] } | null;
    } | null;
}

/**
 * Changes the GraphQL history to the shared type, the newest version first. The oldest version is the creation only
 * when GitHub says so and when the list has all the versions.
 */
export function mapEditHistory(data: GraphQlEditHistory): EditHistory {
    const connection = data.node?.userContentEdits;
    if (!connection) return { count: 0, edits: [] };
    const nodes = connection.nodes.filter((node): node is GraphQlContentEdit => !!node).sort((a, b) => b.editedAt.localeCompare(a.editedAt));
    const complete = nodes.length === connection.totalCount;
    // The total has the version of the creation when GitHub keeps it.
    const withCreation = !!data.node?.includesCreatedEdit;
    const edits = nodes.map((node, index) => ({
        id: node.id,
        editedAt: node.editedAt,
        editor: node.editor,
        body: node.deletedAt || node.diff === null ? null : withEmoji(node.diff),
        created: withCreation && complete && index === nodes.length - 1
    }));
    return { count: Math.max(0, connection.totalCount - (withCreation ? 1 : 0)), edits };
}

/** Returns the edit history of a comment, a review, or a pull request. `subjectId` is its GraphQL node ID. */
export async function fetchEditHistory(client: GitHubClient, subjectId: string): Promise<EditHistory> {
    const data = await client.graphql<GraphQlEditHistory>(EDIT_HISTORY_QUERY, { id: subjectId, limit: EDIT_HISTORY_LIMIT });
    return mapEditHistory(data);
}
