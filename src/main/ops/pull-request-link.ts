import { parsePullRequestLink } from '@shared/pr-groups';
import { CliError } from '../cli/cli-server';

/** The repository and the number of a pull request value: its web address, or "owner/name#number". */
export function pullRequestLink(value: string): NonNullable<ReturnType<typeof parsePullRequestLink>> {
    const parsed = parsePullRequestLink(value.trim());
    if (!parsed) throw new CliError('badRequest', `"${value}" is not a pull request. Give its web address, or "owner/name#number".`);
    return parsed;
}
