# Plans

A plan turns an idea into steps, and then runs the steps with agents. A plan belongs to a project. The agent reads all
repositories of the project. Open the Plans view in the sidebar.

## Explore an idea

1. Select "New plan" and write the idea.
2. Select "Explore with an agent". The agent of the first repository runs in print mode. It reads all repositories of
   the project and does not change files. This can take a few minutes. You can leave the page while it works.
3. The agent proposes a title, a summary, and a list of steps. Each step has one repository.

To change the proposal, write feedback under "Revise". The agent keeps the steps that need no change. "Explore again"
replaces all steps.

Claude Code gets `--add-dir` for the other repositories, and Gemini CLI gets `--include-directories`. The read-only
sandbox of Codex can read all folders. opencode gets no option.

## Edit the steps

You can change each step before the plan runs:

- The title, the instructions (Markdown), and the repository.
- The task: no task, a new task, or an existing task. A new task goes into the collection that you select in
  "Settings". ShipWarden makes the new tasks when the plan starts.
- "Open a pull request". Turn it off for an experiment, for example a proof of concept. The branch then stays on this
  Mac.
- The order (the arrows), "Skip" (the eye), and "Remove". "Remove" asks first when the step has a title or
  instructions. A toast then offers "Undo".

`shipwarden plan step task <plan> <step> <task>` links a task from a terminal. `--new` makes a new task at the start of the
plan, and `--clear` removes the task. `shipwarden plan task target <plan>` sets the collection for new tasks. The MCP
tools are `plan_step_task` and `plan_task_target`.

The settings of the plan:

- The task manager and the collection for new tasks. You also pick existing tasks from this collection.
- The agent mode of the step agents. A mode without questions, for example `auto`, lets the plan run without you.
- Draft pull requests.
- "Stack the steps". It is on by default. See [Stacked pull requests](#stacked-pull-requests).
- A PR group for the pull requests. It is on by default.
- "Stop each agent when its step is done". It is on by default. ShipWarden stops the agent of a step and closes its
  tab when the step is done. Turn it off to keep the agents running.
- "Agents watch the CI of their pull requests". This setting shows when the agents keep running and a step opens a pull
  request. It is off by default. When ShipWarden opens the pull request of a step, the agent of the step watches the CI
  checks. The agent fixes a failed check, commits, and pushes. The step shows "Watching the checks" while the agent works.

## Chat about a plan

Select "Chat" at the top of a plan to talk with an agent about it. The panel opens at the right of the page. You can use it
for a draft, and for a plan that runs or ran.

- Ask a question. The agent answers and changes nothing. It reads the repositories of the project, and the worktrees of
  the steps.
- Ask for a change, for example "Merge steps 1 and 2". The agent shows the "Proposed changes". The plan changes only when
  you select "Apply to the plan". A toast then offers "Undo".

To change the proposal, reply to the agent before you apply it. When the plan changes after the answer, the proposal
cannot apply anymore. Ask for the change again.

In a draft, a proposal can change all steps and decisions. A changed step needs a new review. In a plan that runs or is
paused, a proposal changes only the steps after the last step that started. The steps of a done plan and of a
coordinator run cannot change, but you can ask questions about them.

When the plan has done steps with a worktree, "Use as a prompt" puts an answer into "Prompt the agents". You can change
the text before you send it.

You can leave the page while the agent works. A notification tells you when the agent answers. "Clear" removes the
messages. The chat also goes away when ShipWarden quits.

`shipwarden chat send`, `chat get`, `chat apply`, `chat stop`, and `chat clear` do the same from a terminal. The MCP tools
are `chat_send`, `chat_get`, `chat_apply`, `chat_stop`, and `chat_clear`.

"Ask the agent to revise" under the steps of a draft changes the draft at once, without a proposal.

## Execute the plan

"Execute plan" runs the steps one after the other. For each step, ShipWarden:

1. Makes a worktree on a new branch. The branch uses the branch template in Settings › Worktrees, as for a task that
   you start. A step without a task uses the step title as the task title, and `<plan>-<number>` as the task key.
   Without a template, the branch is `plan/<plan>-<id>/<number>-<step>`. When the plan or the repository has the
   branch already, the branch gets `-2`, `-3`, and so on. With "Stack the steps", a step starts from the branch of the
   last done step in the same repository. The first step in a repository starts from the default branch.
2. Links the task to the worktree, and moves the task to the start status of its task manager.
3. Gives the plan, the step, and the earlier pull requests to a new agent. The agent commits its work. It does not push.
4. Waits for the agent to end its turn. A new commit finishes the step. ShipWarden pushes the branch and opens the pull
   request. With "Stack the steps", the pull request targets the branch of the last step in the same repository with a
   pull request, else the default branch. This is the same for GitHub, Azure Repos, and GitLab.
5. Stops the agent of the step, or gives it the CI checks to watch, as the settings of the plan tell. "Mark done" does
   not stop the agent.

A pull request of a step in another repository shows as its web address in the body. The body lists the merge order of
all pull requests of the plan. The plan page shows the merge order too.

When the repository has a pull request template, the body uses it. The task link goes into the place of the template
for the task: a label such as "Ticket:" or "Jira:", else a heading such as "Issue" or "Task". The step description goes
into the first section with a heading such as "Summary", "What changed", or "Solution". The merge order goes at the
end. Without a place for the task, the task link goes before the step description.

The first pull request of the plan makes a PR group with the title of the plan. Each new pull request of the plan goes
into the same group. "PR group" under the merge order opens the group. To make no group, turn off "Put the pull
requests in a PR group" in the settings of the plan. When you delete the group, this setting goes off. See [PR groups](pr-groups.md).

A step that ends its turn without a new commit stops and shows "Stopped". The step shows "Needs you" only while its
agent waits for your answer or your permission. Answer the agent in its tab. When the agent ends its next
turn, ShipWarden checks the step again. You can also select:

- "Continue": check the worktree for a new commit now.
- "Send the prompt again": send the step to the agent again.
- "Mark done": go to the next step without a pull request.
- "Skip": go to the next step. The worktree stays.

"Pause" stops the plan after the current step. "Resume" continues it.

A notification tells you when a step stops or fails and when the plan is done. Settings › Notifications › Automations turns
these notifications on and off.

## Stacked pull requests

"Stack the steps" is on by default. Each step in a repository builds on the step before it in the same repository:

- Step 1 starts from the default branch, and its pull request targets the default branch.
- Step 2 starts from the branch of step 1, and its pull request targets that branch. Step 3 targets step 2, and so on.
- A step starts only after the step before it is done and pushed its branch. Until then, it shows "Waiting for step N
  to push its branch."

Turn the setting off to start each step from the default branch. Then each pull request targets the default branch.

When a pull request of the stack merges, ShipWarden moves the next step onto the new base:

1. It runs `git rebase --onto <new base> <old base>` in the worktree of the next step. The old base is the commit of
   the branch below when the step started, or the head of the merged pull request when the step has later commits of
   it. Thus only the commits of the step move. This works for a regular merge and for a squash merge.
2. It changes the base of the pull request of the step to the base of the merged pull request, for example `main`.
3. It does not push. The step shows "Push". Select it, and confirm the push with `--force-with-lease`.

When the rebase stops on a conflict, the Changes tab of the worktree shows "Rebase in progress". ShipWarden sends the
conflict to the agent of the worktree. The agent resolves each conflict, continues the rebase, runs the tests, and
pushes with `--force-with-lease`. The step shows "Resolving the rebase conflict" while the agent works. When the usage
budget stops new agents, resolve the conflict yourself in the Changes tab. When the rebase cannot start, for example
because the worktree has uncommitted changes, the step shows "Rebase". Select it to try again.

ShipWarden sees a merge in the pull request data that it loads already: the merged pull requests of the plan page, the
sweep of "Remove merged worktrees", and the pull request pages. It sends no extra requests. A merge that you start on
the plan page shows at once.

When a lower pull request merges before the next step pushes its branch, ShipWarden rebases the branch before the
first push, so the new pull request contains only the commits of the step.

The PR group of the plan shows the pull requests in the order of the stack. Each open pull request shows where it
merges, for example "Stacks on #41" or "Into main", next to its state.

The PR group also has "Rebase stack" and "Merge stack". With "Rebase stack", the agent of each branch rebases it onto
its parent and pushes it with `--force-with-lease`. "Merge stack" merges the ready pull requests from the bottom up. See
[Stack actions](pr-groups.md#stack-actions).

## Remove a step

"Remove the step…" in the "More" menu of a step removes it from a plan that runs or ran. ShipWarden asks first. The pull
request of the step also goes from the PR group of the plan, so the plan and the group keep the same pull requests. The
pull request, the branch, and the worktree stay. A toast then offers "Undo", and ⌘Z also undoes it. The step and its
pull request come back at their old places.

A step that did not start can always go. A step that started can go only when the plan does not run and the step is not
active. Pause the plan first, and skip an active step or mark it as done. × on a pull request in the PR group of the
plan does the same, from the other side.

The order goes both ways too: drag a step to move its pull request in the PR group, and drag a pull request in the
group to move its step.

`shipwarden plan step move <plan> <step> --to <n>` and the MCP tool `plan_step_move` change the order from a terminal.

`shipwarden plan step remove <plan> <step>` and the MCP tool `plan_step_remove` do the same. They ask at each call for a
step that started.

## Make a plan from pull requests

Do you have the pull requests already? Make a plan from them. The plan does not run, and no agent starts. Each pull
request becomes a done step, in the order of the list. The plan starts as done, as a plan that ran all its steps. You
can then merge the steps in order, prompt their agents, and add more pull requests. The PR group of the plan gets the
pull requests too. The project of the plan must have the repository of each pull request. When a worktree has the head
branch, the step gets that worktree.

You can make the plan in two places:

- The Plans view: select "From pull requests". Write a title, paste the links (one on each line), and select "Create
  plan".
- A pull request in the Review view: open the menu of the main button and select "Add to a plan…". Select "New plan",
  then select "Create plan".

`shipwarden plan create <title> --pull-requests <pr> --pull-requests <pr>` and the MCP tool `plan_create` with
`pullRequests` do the same.

## Add a pull request

You can add a pull request to a plan that ran. The pull request becomes a done step at the end of the plan, and the PR
group of the plan gets it too. The project of the plan must have the repository of the pull request. When a worktree has
the head branch, the step gets that worktree, so that its agent can get prompts.

You can add a pull request in two places:

- The plan page: paste the link of the pull request in the "Add a pull request" card.
- A pull request in the Review view: open the menu of the main button and select "Add to a plan…". Select the plan, then
  select "Add". The plan page opens.

`shipwarden plan pr add <plan> <pr>` and the MCP tool `plan_pr_add` do the same.

To assign a pull request to a step that exists, select "Link a pull request…" in the "More" menu of the step. The step
becomes done. `shipwarden plan step pr link <plan> <step> <pr>` and the MCP tool `plan_step_pr_link` do the same.

## Prompt the agents

"Prompt the agents" on the plan page sends one prompt to the agents of more than one step. Use it for a change that
touches all the pull requests, for example a rename in the API and in the client.

1. Select the steps. "All" selects each step. Only a done step with a worktree can get the prompt.
2. Write the prompt.
3. Keep "Commit and push" on to update the pull requests. Turn it off to keep the changes on this Mac.
4. Select "Send". Or press ⌘ Enter.

The agent in the worktree of each step gets the prompt. Without an agent, a new agent starts. Each agent also gets the
list of the pull requests of the plan, and it changes only its own worktree. The step shows "Working on your request"
while its agent works. Each step shows "Sent" or the problem.

## History

A plan that ran stays in the list. Its page shows the steps, the branches, the tasks, the pull requests, and the merge
order. "Duplicate as a new draft" makes a new draft with the same steps and tasks.

"Review the pull requests together" in the "More" menu opens the PR group of the plan. A plan that has no group yet
gets one at this time. An agent then reviews all pull requests in one run. See [PR groups](pr-groups.md).

The page of a plan with a PR group shows the "Review" card. "Review with agent" in the card starts the group review from
the plan page. The card shows the summary of the saved review. The comments of each pull request show inline, under the
row of its step. Select the comments in the rows, then send them to the agents from the card. You can also clear the
review from the card. See
[The review card](pr-groups.md#the-review-card).

The plans are in `plans.json` in the app data folder. Deleting a project deletes its plans. Deleting a plan does not
remove its worktrees, branches, pull requests, or tasks.

## Coordinator runs

An agent can start worker agents with the MCP tool `start_worker`. ShipWarden keeps these workers as a plan of the
project, with the title "Workers of <worktree>". Each worker is a step. The main process changes the run, and the plan
runner of the page does not run it. The page of the run shows each worker with its status, branch, pull request, task,
and report. "Open coordinator" opens the agent that started the workers. The branch of a worker uses the branch
template in Settings › Worktrees. The task key comes from the task of the coordinator worktree. Without that task, the
key is the short ID of the worker. See
[Coordinator and workers](mcp-server.md#coordinator-and-workers).

