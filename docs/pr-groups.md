# PR groups

A PR group is a saved list of pull requests that an agent reviews together. Use a group when one change spans more
than one pull request, for example an API change and the client change that uses it. The pull requests can be in
different repositories, and on GitHub or Azure Repos.

## Make a group

You can make a group in three places:

- The Review view: select "New group" in the "PR groups" section.
- A pull request in the Review view: open the menu of the main button and select "Add to a PR group…". "Add to a plan…"
  adds the pull request to a plan and to the PR group of the plan. See [Plans](plans.md#add-a-pull-request).
- A plan makes its group when it opens its first pull request. The group gets the title of the plan, and the merge
  order as its note. Each new pull request of the plan goes into the same group. ShipWarden updates the merge order in
  the note, but only when you did not change the note. "Review the pull requests together" in the "More" menu of the
  plan also opens the group, and turns the group on again for the next pull requests. Turn off "Put the pull requests
  in a PR group" in the settings of the plan to make no group. When you delete the group of a plan, new pull requests
  of the plan do not make a new group.

On the page of the group:

- A group from a plan shows the plan under "Details". Select it to open the plan.
- Paste the link of a pull request, or write `owner/name#12`, and select "Add".
- Write a note for the agent, for example the merge order, or how the pull requests depend on each other.
- The agent gets the pull requests in the order of the list. It runs in the copy of the first pull request. Drag a row
  to move a pull request up or down. In the group of a plan, the steps of the plan get the same order.
- × on a row removes the pull request from the group. ShipWarden asks first. In the group of a plan, the step of the
  pull request also goes from the plan, so the plan and the group keep the same pull requests. The pull request and its
  branch stay. A step that is active, or a step of a plan that runs, cannot go. Pause the plan first.
  `shipwarden group pr remove <group> <pr>` and the MCP tool `group_pr_remove` do the same.

From a terminal, `shipwarden group list`, `group get`, `group create`, `group update`, `group remove`, `group pr add`, and
`group pr move` do the same as the page. `group create --plan <plan>` makes the group of a plan. The MCP tools have the
same names, for example `group_create`.

"Clear review", "Remove" on a comment, and × on a pull request show a toast with "Undo". See [Undo](#undo).

## Chat about the group

Select "Chat" at the top of the group to ask an agent about its pull requests. The agent reads the note, the descriptions,
the diffs, the last review, and a local copy of each pull request. It does not change files and posts nothing.

To give work to the agents, select "Use as a prompt" under an answer. The text goes into "Prompt the agents". You can
change it before you send it. To change the plan of the group, use the chat on the page of the plan. See
[Chat about a plan](plans.md#chat-about-a-plan).

"Clear" removes the messages. The chat also goes away when ShipWarden quits. `shipwarden chat send --group <group>` and
the MCP tool `chat_send` do the same from a terminal.

## Review the group

"Review with agent" reads all pull requests of the group in one run. The agent does not change files and posts nothing.
For each pull request, ShipWarden:

1. Loads the pull request and its changed files again.
2. Makes a local copy at the head commit. This is the same copy that the code view of the Review view uses. A
   repository without a clone in a project gets a clone in `~/.shipwarden/review`.

Then the agent runs in print mode in the copy of the first pull request. It can read the other copies. Claude Code gets
`--add-dir` for the other copies, and Gemini CLI gets `--include-directories`. The read-only sandbox of Codex can read
all folders. opencode gets no option. The agent of the first repository applies, else the default agent.

The prompt has the note, and the description and the diff of each pull request. All diffs share one limit. Each pull
request gets an equal part of the rest of the limit, so a large pull request does not push out the others. The agent
looks most at the problems between the pull requests: contracts that do not match, a missing change on one side, and a
merge order that breaks something.

The review can take a few minutes. You can leave the page while it works.

## Review swarm

A group review can use the specialist reviewers and the check rounds of [agent reviews](agent-reviews.md#review-swarm).
Each reviewer reads all pull requests of the group in a separate agent run, with its own copies of the pull requests.
A reviewer does not see the work of the other reviewers, so the review of one reviewer does not change the review of
another. Each check round is also a separate agent run. It reads only the joined review and the code.

"Review with agent" uses the default reviewers and check rounds. When all repositories of the group have the same
defaults in their repository settings, these defaults apply. Else, the global defaults apply. "Choose reviewers…" in
the menu of the button selects the reviewers and the rounds for one review.

Each comment shows its reviewer after the file and the line, for example "src/api.ts:12 · Security".

## The result

- The line comments for each pull request become pending comments on that pull request. Accept or remove each comment,
  then submit the review of each pull request as yourself. The pending comments stay until ShipWarden quits.
- The summary for each pull request goes into the review text of that pull request.
- ShipWarden saves the review in the group: the summary of the group, the summary of each pull request, and all
  comments. The "Review" card on the page of the group and on the page of its plan shows it. The review stays when you
  leave the page and when ShipWarden quits. A new review replaces it.
- A pull request with new commits since the last review shows "Changed". Select "Review with agent" again to review the
  new commits.

### The page of the group

The page of the group has these parts, from the top:

- "Agent review": the agent, the age of the review, and the summary of the group. A chip shows "No blocking problems",
  or the count of the "Must fix" comments and their pull requests. A second chip shows the count of the concerns. The
  comments of a pull request that is not in the group now also show here. "Clear review" removes the review.
- "Pull requests": a card for each repository, in the merge order. The number in the circle is the place of the pull
  request in the merge order. A merged pull request shows a check mark. The card of a repository shows the count of the
  pull requests, and the merged ones and the drafts. The stack actions show on the card of the repository of the stack.
- The field that adds a pull request.
- "Prompt the agents": sends the selected comments and your instructions to the agents.

The count of the comments in a row ("2 comments" or "No comments") opens or closes the review of the pull request: its
summary and its comments. The review starts open when a comment of the pull request did not go to an agent.

Each comment shows as a card: the category (for example "Concern"), the file and the line, the line of code, and the
text. A note that is not on a changed line shows "General".

- "Send to agent" selects the comment for "Prompt the agents". A comment that an agent got shows "Sent", and starts
  unselected the next time.
- "Edit" changes the text. Select "Save" or press ⌘↩. The comment shows "Edited". A sent comment becomes not sent,
  because the agent did not get the new text. The agent comment that waits in the review of the pull request gets the
  same text, if you did not change it there.
- "Remove" removes the comment. The agent comment that waits in the review of the pull request also goes.
- "Open in diff" opens the pull request at the file and the line of the comment.

"Prompt the agents" sends one request to the agent of each pull request in "To":

- "To" starts with the open pull requests of the selected comments. When no comment is selected, "To" has all open pull
  requests. Select × on a pull request to remove it, or "Add" to add one.
- "With" shows the count of the selected comments of these pull requests. Each agent gets only the comments of its own
  pull request.
- Write more instructions in the text field. Each agent gets them after its comments. Without comments, the
  instructions are the full request, and all agents get the same request.
- "Commit and push" tells the agents to push their changes. Select "Send to agent", or press ⌘ Enter.

The agent in the worktree of the head branch of each pull request gets the request. A pull request without a worktree
gets a new worktree. A merged or closed pull request cannot get it.

The page of a plan shows the same comments under its steps, and a "Review" card that sends the selected comments.

### Undo

A destructive action asks first. Then a toast shows "Undo" and a bar that tells the time until the toast closes. The
time stops while the pointer is on the toast. ⌘Z (Ctrl+Z) undoes the last action, also after the toast closed. A text
field, the editor, and the terminal keep ⌘Z for their own undo. These actions have an undo:

- "Clear review". The summary, the comments, and the agent comments that wait in the review of each pull request come
  back. When the group has a new review, the undo keeps the new review and does nothing.
- "Remove" on a comment. The comment comes back at its place, with its agent comment in the review of its pull request.
- × on a pull request. The pull request comes back at its place. In the group of a plan, its step comes back too.
- "Clear" in a chat. The messages come back.
- "Apply to the plan" in the chat of a plan. The old steps come back. When the plan changed again, the undo does nothing.
- "Remove the step…" on the page of a plan. See [Plans](plans.md#remove-a-step).

### The agents

After you send the comments, each agent works in the worktree of its pull request. The page of the group shows the
work of all agents, so you do not have to open each worktree. Under the row of each pull request, "Agent" shows:

- The state of the agent: "Working", "Needs input", "Done", or "Ready".
- What the agent does now, for example "Editing App.tsx", or the question that it asks.
- When the agent is done, its last message. A long message shows its first lines. Select "Show all" to read all of it.
- "Open" shows the terminal of the agent under the page. You can type to the agent there and stay on the page.

When more than one agent runs in the worktree, the row shows the agent that changed its state last. A pull request
without a worktree, or a worktree without an agent, shows no "Agent" line. The same line shows for the agents of "Prompt
the agents". `shipwarden agent list` and the MCP tool `agent_list` give the state of the agents from a terminal.

A review that an older version of ShipWarden made has no saved comments. Review the group again to see them.

`shipwarden group review get <group>`, `group review send <group>`, `group review comment edit <group> <comment> <body>`,
`group review comment remove <group> <comment>`, and `group review clear <group>` do the same from a terminal. The MCP
tools are `group_review_get`, `group_review_send`, `group_review_comment_edit`, `group_review_comment_remove`, and
`group_review_clear`. A `<group>` is the ID or
the name of the group, or the ID or the title of its plan.

## The stack of a pull request

A pull request stacks on the pull request whose head branch is its base branch. The page of a stacked pull request in
the Review view shows a "Stack" list under the summary, as GitHub does. The list shows the pull requests from the top to
the bottom of the stack. The list starts collapsed. Select "Stack" to open it. Each row shows the number, the title, the
state, and the checks. The branches (`base ← head`) are under the title. A long branch name is cut short. Hover a branch
to see the full name, and select the copy button that shows over the name to copy it. "This pull request" marks the open
page. Select a row to open that pull request. The list stays open while you move between the pull requests of the stack.

ShipWarden finds the stack from the branches, so the list also shows stacks that a plan did not make:

- Below: the pull request whose head branch is the base branch. A pull request from a fork is never below.
- Above: the open pull requests whose base branch is the head branch. When more than one pull request stacks on the same
  branch, the list follows the oldest one and tells how many other pull requests stack on it.
- The list shows at most 10 pull requests below and 10 above.
- The list stops at a long-lived branch. The default branch is long-lived. A branch that is the head of two or more
  pull requests is also long-lived, for example `dev` in a release flow. So a merge of `main` back into `dev` is not
  below a pull request to `main`.

Only GitHub has stacks. `shipwarden pr stack [number]` and the MCP tool `pr_stack` give the same list.

## Stack actions

The group of a plan has two stack actions. They show on the card of the repository of the stack, or next to "Pull
requests" when the stack is in more than one repository. They show when the plan has open pull requests with a branch.
"Stack the steps" can be off. Then each pull request rebases onto its own base, for example `main`, and the merge
follows the order of the plan. When the actions do not show, the note next to "Pull requests" tells why. The actions are not available while the plan runs. Each action shows a
dialog with the pull requests in the order of the run. Each row of the list shows the progress, and the top of the page
shows the result.

"Rebase stack" gives each branch to the agent of its worktree, the bottom first:

1. A branch without a worktree on this Mac gets a new worktree. The worktree tracks the branch on origin, and the step
   saves it. ShipWarden cannot create a worktree for a branch in a fork.
2. ShipWarden fetches origin and checks whether the branch has all commits of its parent. A branch that is up to date
   gets no agent. When it has a local commit that is not pushed, ShipWarden pushes it with `--force-with-lease`.
3. Else the agent of the step gets a rebase prompt. Without an agent, a new agent starts. The bottom branch moves onto
   its base branch, for example `main`. Each other branch moves onto the branch of its parent with
   `git rebase --onto`, so only the commits of the branch move.
4. The agent resolves each conflict, runs the build and the tests, fixes the failures that the rebase caused, and pushes
   with `--force-with-lease`. The row of the pull request shows the steps of the agent.
5. When the agent ends its turn, ShipWarden checks that the branch is rebased and pushed. Then the next branch starts.
6. A pull request that still targets a merged branch gets the base of the merged pull request.

The dialog of "Rebase stack" has an optional field for more instructions. Each agent gets them at the end of its rebase
prompt. For example, write "Keep the version of main in package.json" or "Run only the unit tests". Cmd+Enter starts the
rebase.

The rebase stops at the first problem:

- The agent ended its turn, but the rebase is still in progress, the branch is not rebased, or the branch is not pushed.
  For example, a test failed, or the agent asked a question. Read the tab of the agent. Then select "Rebase stack"
  again. The branches below it are rebased and pushed. The branches above it do not change.
- ShipWarden cannot create the worktree of a branch, for example a branch in a fork.
- An agent is working in the worktree. Nothing changes in that worktree.
- The usage budget stops new agents.

"Merge stack" merges the pull requests from the bottom up. It uses the review provider of each repository, and the
merge method of the repository, as the merge button does. For each pull request, ShipWarden:

1. Loads the pull request again.
2. When the pull request below it merged, changes its base to the base of the merged pull request. The host can do this
   already when it deletes the merged branch.
3. Merges it when it is ready. It does not wait for checks.

The merge stops at the first pull request that is not ready, for example with checks that run or fail, a missing
approval, a conflict, or a draft. It also stops above a squash merge or a rebase merge. The branch above still has the
old commits of the merged branch. Select "Rebase stack", wait for the checks, then select "Merge stack" again. A
repository that needs the GitHub merge queue cannot use "Merge stack". Merge each pull request from its page.

## Prompt the agents

"Prompt the agents" on the page of the group sends one request to the agents of more than one pull request. Use it for
a change that touches all the pull requests, for example a fix that the group review found.

1. Select the pull requests in "To". Without selected comments, "To" has each open pull request.
2. Select the comments to send in the rows, if any.
3. Write the prompt.
4. Keep "Commit and push" on to update the pull requests. Turn it off to keep the changes on this Mac.
5. Select "Send to agent". Or press ⌘ Enter.

For each selected pull request, ShipWarden finds the worktree of its head branch in a project. Without one, ShipWarden
makes a worktree that tracks the branch on "origin", and runs the setup script of the repository. A branch in a fork
cannot get a worktree. The agent in the worktree gets the prompt. Without an agent, a new agent starts. Each agent also
gets the list of the pull requests of the group, and it changes only its own worktree. A line under the card shows how
many agents got the request, and the problem of each pull request that did not get it.

`shipwarden group prompt <group> <prompt>` and the MCP tool `group_prompt` send a prompt from a terminal.
`--pull-requests` selects the pull requests. `group review send --prompt <text>` sends comments with more instructions.

The groups are in `pr-groups.json` in the app data folder. Deleting a group does not change the pull requests or the
pending comments.
