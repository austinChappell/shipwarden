# Agent reviews

An agent review puts comments and a summary into your review of a pull request. Nothing goes to the code host. You
accept, edit, or remove each comment, and then you submit the review as yourself.

Start a review with **Run agent review** on the Overview tab of a pull request, or in the actions menu of the page.

## See the running reviews

A review continues when you leave the page of the pull request. These places show it while it runs:

- **Agents**: the "PR reviews" list shows each running review with its progress and its time. Select a row to open the
  pull request or the PR group.
- **Sidebar**: the worktree of the pull request shows an amber review icon. It also shows "Reviewing PR" when its own
  agent has no state to show. A collapsed repository shows the icon too, and the **Review** item shows an amber dot.
- **Right panel**: the pull request tab of the worktree shows an amber dot. Its tooltip gives the progress.

## Strictness

The strictness sets how many comments the agents write:

- **Relaxed**: only bugs and security problems.
- **Balanced**: bugs, security problems, missing tests, and code that is hard to maintain.
- **Strict**: a full review, also names, small risks, edge cases, and style.

Set the default in Settings › Code review › Agent reviews. A repository can have its own default in its repository
settings. The arrow of the review button selects a different level for one review.

## Review swarm

More than one agent can review a pull request:

1. **Specialist reviewers** each look at one area. They run at the same time. ShipWarden gives six reviewers:
   Security, Architecture, Patterns, Product, Tests, and Performance.
2. **Check rounds** check the review. An agent reads the review of the agents before it and the diff. It removes wrong
   comments and duplicates, joins comments about the same problem, corrects comments, and adds the problems that the
   review missed. Each round checks the result of the round before it. You can set from 0 to 3 rounds.

Without reviewers, one agent does a general review. A check round also works on a general review: it is a review of the
review.

Each comment shows its reviewer, for example "agent draft · Security". A comment that a check round added shows
"Checker".

Each reviewer and each round is a separate agent run. A reviewer does not see the work of the other reviewers, so the
reviews stay independent. Only a check round reads the review of the agents before it. Four reviewers and two rounds
are six agent runs.

### Settings

Settings › Code review › Review swarm:

- **Reviewers**: the list of the reviewers. The selected reviewers run when you start a review without a choice.
  Edit a reviewer to change its name, the text of what it looks for, and its agent. For example, give the Security
  reviewer Codex and the other reviewers Claude Code. **Add reviewer** adds your own reviewer, for example
  "Accessibility".
- **Check rounds**: the number of rounds of a review without a choice.
- **Checker agent**: the agent that does the check rounds.

"Repository agent" is the agent of the repository in its repository settings, else the default agent.

### Settings of a repository

A repository can have its own default reviewers and check rounds: Settings › the repository › Review swarm. "Global"
uses the global setting. "Custom" selects the reviewers of the repository. Custom with no reviewer selected gives one
general review. The reviewers themselves are global.

A PR group uses the defaults of its repositories when all of them have the same defaults. Else, it uses the global
defaults.

### Choose the reviewers for one review

Select **Choose reviewers…** in the menu of the review button or in the actions menu of the page. Select the reviewers,
the check rounds, and the strictness, then select **Run review**.

When a reviewer fails, the others continue, and the status line names the failed runs. When a check round fails, the
review of the round before it stays.

## CLI and MCP

```sh
shipwarden review reviewers --repo acme/api
shipwarden review run 42 --reviewers security --reviewers tests --rounds 1 --wait
shipwarden review get 42
shipwarden group review run "Login plan" --reviewers security --reviewers architecture --wait
```

The MCP tools are `review_run`, `review_get`, `review_reviewers`, and `group_review_run`. See [cli.md](cli.md) and
[mcp-server.md](mcp-server.md).

A PR group review can also use the swarm. See [pr-groups.md](pr-groups.md#review-swarm).
