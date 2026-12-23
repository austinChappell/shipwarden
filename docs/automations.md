# Automations

An automation is a rule of the form "when this occurs, do that". For example: when CI fails on the pull request of a
worktree, send the failed checks to the agent of that worktree.

An automation can also be manual. Then it is a button in the view of a worktree, a pull request or a task. See
[Manual automations](#manual-automations).

Automations run while ShipWarden is open. Schedules and CI failures can also run while it is closed. See
[While ShipWarden is closed](#while-shipwarden-is-closed). Open the Automations view with ⌥⌘7.

## Files

Each automation is one JSON file in `~/.shipwarden/automations/<id>.json`. The file name is the ID. You can read and
change the files in a text editor. ShipWarden watches the folder and reads a changed file at once. A file that is not
valid shows under "Files with problems", with the reason.

A file has two parts:

- **The definition** is portable: the trigger, the conditions, the actions and the limits.
- **The status and the binding** belong to your Mac: the repository folders, the task manager, the collections, the
  label rules and the secrets.

"Export to a file…" and "Copy as JSON" write only the definition. The text has no paths and no IDs of your Mac. "Import"
reads a file or the clipboard, and opens the editor. You select the binding there. An imported automation always starts
"Off", so you can read its prompts and actions before it runs.

The run history is in `automation-runs.json` in the app data folder. An export never contains it.

## Example

```json
{
  "kind": "shipwarden.automation",
  "version": 1,
  "id": "fix-failed-ci",
  "name": "Fix failed CI",
  "trigger": { "type": "ci.failed" },
  "conditions": { "branchPattern": "eng-*" },
  "actions": [
    {
      "type": "sendToAgent",
      "mode": "auto",
      "prompt": "CI failed on pull request #{{pr.number}} ({{pr.url}}):\n{{checks}}\n\nFind the cause of each failure and fix it."
    }
  ],
  "limits": { "approval": "auto", "maxRunsPerTarget": 3, "maxRunning": 2 },
  "status": "on",
  "binding": { "repos": ["/Users/me/code/app"] }
}
```

An export has `kind` and no `status` or `binding`.

## Create from a description

You can describe an automation in your words, and an agent writes it.

- **In the Automations view:** select **New automation › Describe it…**, type the description, and select **Write
  automation** (or press ⌘↩). The automation opens in the editor. ShipWarden saves it only when you select **Save**.
  **Cancel** in the editor goes back to the description, so you can change it and try again.
- **In a terminal or an agent:** `shipwarden automation create "<description>"` and the MCP tool `automation_create`
  write the automation and save it after your approval.

For example:

```sh
shipwarden automation create "Each weekday at 9:00, start an agent that reviews the open pull requests of api"
```

1. The agent of the current repository (else the default agent of Settings › Agents) runs in print mode. It cannot
   change files. It gets the description, this document, the repository folders of the projects, the task managers,
   and the IDs that exist.
2. The agent answers with the JSON of one automation. ShipWarden checks it as the editor does. When the JSON is not
   valid, the agent gets the error and tries one more time.
3. The view opens the automation in the editor. The CLI and the MCP tool ask for your approval, and save it. A taken ID
   gets a number, for example `fix-ci-2`.

- The new automation starts in "Dry run": it records what it would do, and does nothing. Read it in the Automations
  view, then turn it on. In the CLI, `--status on` saves it "On" at once.
- An automation with a problem, for example a missing collection, a missing secret, or a repository that is not in a
  project, is saved "Off". The result lists the problems.
- In the CLI, `--repo <repo>` sets the repositories. Give it more than once for more repositories.
- In the CLI, `--draft` shows the automation and its JSON, and does not save it.
- The agent does not write secret values. An HTTP request uses `{{secret.NAME}}`. Set the value in the editor.

## Factories and blueprints

A factory is a line of automations for one or more repositories. The automations move the work from a new task to a
merged pull request. Each repository can have its own line, for example:

| Factory | Repositories | Automations |
|---|---|---|
| Factory A | api | Start agents on tasks, Fix failed CI, Address review comments, Clean up after merge |
| Factory C | web, docs | Fix failed CI (1 try), Morning review |

The rules:

- A factory needs one repository or more when you create it or change it. A repository is in one factory at most. One
  factory can have many repositories.
- When a repository leaves ShipWarden (you remove it from its project, or you delete the project), ShipWarden removes
  it from its factory. The factory stays, also without repositories. Then its pull request and agent automations act on
  no repository, and its card shows **No repositories**. Add a repository with **More › Edit**.
- You do not need a factory. Without factories, the automations act as before: on their own repositories, or on all.
- An automation can be in many factories. Then the factories share it: a change of the automation changes it in all
  its factories.
- A pull request or agent automation in a factory acts only on the repositories of its factories. It does not use its
  own repositories.
- A pull request or agent automation in no factory acts on its own repositories, also on a repository in a factory.
  For example, a button or a "CI failed" automation for the repository api still works when api is in a factory.
- A pull request or agent automation in no factory has the check box **Also run on repositories in a factory** (for a
  button: **Also show on repositories in a factory**). In the file, it is `binding.includeFactoryRepos`. A button and
  an automation with selected repositories start with it. An event automation on all repositories starts without it,
  so that it does not do the work of a factory a second time.
- A task, schedule, or plan usage automation keeps its own repository. A factory only shows it on its map.

The factories are in `~/.shipwarden/automations/.factories.json`. The file has repository folders, so it is local to
your Mac. Each automation file has the IDs of its factories in `binding.factories`. An export of an automation does not
contain them.

### The map of a factory

The **Factories** section of the Automations view has one card for each factory. The automations in no factory have
no card. They show only in the **All automations** list. Each card shows the line as seven stations, in order:

| Station | What occurs | Triggers on the station | Template that fills an empty station |
|---|---|---|---|
| Intake | New tasks start agents. | Task matches. A schedule or a task button that starts an agent or queues a task. | Start agents on matching tasks |
| Build | ShipWarden helps the agents while they work. | Agent needs input, worktrees change the same files, plan usage reached | Warn about shared files |
| Pull request | A finished agent opens a pull request. | Agent done | Open a pull request |
| CI | Agents fix the failed checks. | CI failed | Fix failed CI |
| Review | Agents answer the review comments. | Comment on a pull request | Address review comments |
| Merge | Agents resolve the merge conflicts. | Merge conflicts | Resolve merge conflicts |
| Cleanup | After the merge, the task closes and the worktree goes away. | Pull request merged | Clean up after merge |

The trigger of an automation selects its station, as the table shows. An automation with a different trigger, for
example a daily summary, is on no station. To select a different station, click the automation on the map and select
**Move to station**. You can also set **Station on the map** in the editor, or the `station` field in the file: one
of `intake`, `build`, `pullRequest`, `ci`, `review`, `merge`, `cleanup`, or `none` for no station. For example, put a
"CI failed" automation that only sends a notification on no station. The station changes only the map. It does not
change when or how the automation runs. An automation is on the same station in all its factories. An export keeps
the station.

An empty station does not stop the line. Each automation runs on its own event, so the later stations still run. The
work of an empty station is work that you or the agent do. But some stations make the events of later stations: without
a pull request, the CI, Review, Merge, and Cleanup stations have nothing to act on. When no automation opens the pull
request, make sure that the agent or you open it.

Each card shows the stations on one track, and how many stations have an automation, for example "3 of 7 stations
set". A filled node is a station with an automation. A hollow node is an empty station. Under each station, a chip
shows each automation, with a dot for its state: green for **On**, blue for **Dry run**, yellow for **Needs setup** (an
automation needs a value, for example a task collection), and gray for **Off**. Click a chip, or right-click it, to
open its menu:

- **Edit…** opens the automation in the editor.
- **Move to station** puts the automation on a different station, or on no station.
- **Remove from "factory"** removes the automation from this factory only. The automation stays in **All
  automations** and in its other factories. A pull request or agent automation that is then in no factory turns
  "Off". ShipWarden asks before it does this.

An empty station has a dashed **Add** box. **Add** shows the automations of other factories for this station, to share
one, and the template of the station, to make a new automation in this factory.

### Create and change a factory

- **New factory** creates a factory with no automations: a name, a description, and one repository or more. The list
  does not show the repositories of a different factory.
- **More › Edit** changes these values. **More › Delete…** deletes the factory. Its automations stay. A pull request or
  agent automation that was in no other factory turns "Off", because in no factory it would act on all repositories
  without a factory.
- The **Factories** field of the automation editor adds the automation to a factory or removes it.

### Blueprints

A blueprint is a set of automations that work together. Select **Blueprints** in the Factories section. While you have
no automations, the blueprints show at once. ShipWarden has these blueprints:

| Blueprint | Automations |
|---|---|
| Ticket to pull request | All seven stations: a task with the label "agent" starts an agent, and the agents work until the merge. |
| Keep pull requests green | You start the agents. The agents fix failed CI, answer review comments, and resolve conflicts. |
| Review desk | The agents do not change code. Each weekday morning, they review the open pull requests and summarize the changes into the Scratch Pad. |
| Stay informed | Notifications when an agent waits, when CI fails, and when the plan usage is at 80%. No automation changes code. |

Select **Use**, then:

1. Select the factory: **New factory** (give it a name and one repository or more), a factory that exists, or **No
   factory**. A factory without repositories asks for one.
2. Clear the automations that you do not want. When you have an automation with the same name and trigger already,
   the factory shares it and does not make a copy. With **No factory**, the apply skips it.
3. Select **Ask before each run** to make each run of each new automation wait for your approval.
4. Select **Create factory** or **Add**.

The new automations start in "Dry run": they record what they would do, and do nothing. Read their runs in the history,
then turn each one on. An automation that needs more values starts "Off", and its station shows **Needs setup**. For
example, "Start agents on matching tasks" needs a task manager and a collection. Open it, and select them.

### Share a factory

Select **Export…** on the card of a factory. The card starts with the name, the description, and the automations of
the factory. Then select **Copy** or **Save to a file…**. The text has the kind `shipwarden.blueprint` and the portable
part of each automation. It has no paths, no IDs of your Mac, no secrets, no factories, and no status.

To use the blueprint of a different user, select **Import** in the header of the view. The import reads an automation
or a blueprint from a file or from the clipboard. A blueprint opens in the same card as a built-in blueprint, so you
can select a factory for it.

### In a terminal or an agent

| CLI | MCP tool | Does |
|---|---|---|
| `shipwarden factory list` | `factory_list` | Lists the factories with their repositories and their automations. |
| `shipwarden factory get <factory>` | `factory_get` | Shows a factory and the state of each station. |
| `shipwarden factory create <name> --repo <repo>` | `factory_create` | Creates a factory with one repository or more. Also takes `--description` and `--automation`. |
| `shipwarden factory update <factory>` | `factory_update` | Takes `--name`, `--description`, `--add-repo`, `--remove-repo`, `--add-automation`, and `--remove-automation`. |
| `shipwarden automation station <automation> <station>` | `automation_station` | Moves an automation to a station: `intake`, `build`, `pullRequest`, `ci`, `review`, `merge`, `cleanup`, `none`, or `auto` for the station of the trigger. |
| `shipwarden factory remove <factory>` | `factory_remove` | Deletes a factory. It asks for your approval each time. |
| `shipwarden factory map [factory]` | `factory_map` | Shows the stations of each factory. For an empty station, it gives the template. One line lists the automations in no factory. |
| `shipwarden blueprint list` | `blueprint_list` | Lists the built-in blueprints. |
| `shipwarden blueprint get <blueprint>` | `blueprint_get` | Returns the JSON of a built-in blueprint. |
| `shipwarden blueprint apply <blueprint>` | `blueprint_apply` | Creates the automations of a built-in blueprint, or of a blueprint in `--json`. `--factory` puts them in a factory, and creates the factory with `--repo` when it does not exist. Also takes `--careful`, `--only`, and `--status`. |
| `shipwarden blueprint export [name]` | `blueprint_export` | Returns the JSON of a blueprint. `--factory` exports a factory. Else it takes `--automation`, or all automations that are on or in dry run. |

The write commands ask for your approval, as the other write commands do.

## Triggers

| Type | Occurs when | Fields |
|---|---|---|
| `ci.failed` | The checks of the pull request of a worktree branch go from waiting to a failure. | |
| `pr.comment` | Another person comments on or reviews the pull request of a worktree branch. Approvals do not count. | `reviewsOnly`, `ignoreAuthors` |
| `pr.conflict` | The pull request of a worktree branch has merge conflicts. | |
| `pr.merged` | The pull request of a worktree branch is merged. | |
| `agent.done` | An agent ends its turn. | `withoutPullRequest` |
| `agent.needsInput` ("Agent needs input") | An agent waits for a permission, asks a question, or waits for other input. See [Agents that need input](#agents-that-need-input). | `idleFor` |
| `worktree.overlap` ("Worktrees change the same files") | A worktree changes a file that a different worktree of the same repository also changes. See [Overlapping worktrees](#overlapping-worktrees). | |
| `task.new` ("Task matches") | A task of a bound collection agrees with the filters for the first time: a new task, or a change such as a new label, a new assignee or a new status. Other changes do not count. A done or canceled task never counts. Each task runs one time only. | `labels`, `assignedToMe`, `status` |
| `schedule` | A time of day (`"HH:MM"`, local time) on the selected days (`0` is Sunday). | `days`, `time` |
| `usage.threshold` ("Plan usage reached") | The plan usage of Claude or Codex reaches `percent` (5 to 100) in one of its limits. See [Plan usage](#plan-usage). | `percent` |
| `manual` | You click the button of the automation. It never runs by itself. | `entity`, `button` |

The pull request triggers, `agent.done`, `agent.needsInput`, and `worktree.overlap` act only on linked worktrees, not on the main worktree.
`conditions.branchPattern` limits them to branches that match a pattern. `*` matches any text.

### Agents that need input

`agent.needsInput` uses the agent hooks, so it sends no requests. The agent must report its state (Claude Code, Gemini
CLI, and opencode do).

- Without `idleFor`, the automation runs when the agent starts to wait.
- `idleFor` is a number of minutes, 1 to 1440. The automation runs only after the agent waits that long. When the agent
  stops waiting before the time ends, for example because you answered, the automation does not run.
- One wait starts one run only. A second notification during the same wait does not start a new run. The next wait
  after the agent works again can start a new run.
- The timer runs in the app. A wait that starts while ShipWarden is closed, or before you turn the automation on, does
  not count.
- A change of `idleFor` applies from the next wait.

The trigger gives these variables:

| Variable | Value |
|---|---|
| `{{agent.waitFor}}` | `permission`, `question`, or `input`. `input` means that the hook did not tell why. |
| `{{agent.message}}` | The question or the permission request, for example `Claude needs your permission to use Bash`. |
| `{{agent.waitMinutes}}` | The value of `idleFor`, or `0`. |
| `{{agent.summary}}` | One line for a chat message, for example `The agent on fix-login is waiting for a permission (10 minutes): …`. |

To run only for permission prompts, add the condition `{ "var": "agent.waitFor", "op": "equals", "value": "permission" }`.

The template "Tell Slack when an agent waits" posts `{{agent.summary}}` to a Slack incoming webhook after 10 minutes.
Put the webhook address in the secret `SLACK_WEBHOOK_URL`:

```json
{
  "trigger": { "type": "agent.needsInput", "idleFor": 10 },
  "actions": [
    {
      "type": "http",
      "method": "POST",
      "url": "{{secret.SLACK_WEBHOOK_URL}}",
      "headers": [{ "name": "Content-Type", "value": "application/json" }],
      "body": "{\n  \"text\": {{agent.summary|json}}\n}"
    }
  ]
}
```

`sendToAgent` cannot follow this trigger, because the agent waits for you and not for a prompt.

### Plan usage

`usage.threshold` reads the plan usage that the status bar shows, so it sends no extra requests. It runs one time for
each limit (for example `5h`, `Weekly`, or a model limit) and each reset period. The next poll with the same usage does
not run it again, also after a restart. When the limit resets and the usage reaches the percent again, it runs again.
When ShipWarden has no usage data (no sign-in, or a failed request), it does not run. The pause at plan usage does not
stop this trigger.

| Variable | Value |
| --- | --- |
| `{{usage.provider}}` | `Claude` or `Codex`. |
| `{{usage.window}}` | The limit, for example `5h`, `Weekly`, or the name of a model. |
| `{{usage.percent}}` | The usage of the limit, in percent. |
| `{{usage.threshold}}` | The `percent` of the trigger. |
| `{{usage.resetsAt}}` | The reset time, as an ISO time. |
| `{{usage.resetsIn}}` | The time until the reset, for example `2h 10m`. |
| `{{usage.summary}}` | One line, for example `The Claude plan usage (5h) is at 82%. It resets in 2h 10m.` |

The actions `notify`, `postMessage`, `http`, `if`, and `stop` can follow this trigger.

```json
{
  "name": "Tell me about the plan usage",
  "trigger": { "type": "usage.threshold", "percent": 80 },
  "actions": [{ "type": "notify", "title": "Plan usage", "body": "{{usage.summary}}" }]
}
```

To stop new agents at a usage level, use the usage budget in Settings › Agents. See the README.

### Overlapping worktrees

`worktree.overlap` warns before a merge conflict occurs. `pr.conflict` occurs only after GitHub finds a conflict.

- ShipWarden reads the changed files of each linked worktree: the files of the commits since the merge base with the
  default branch of "origin" (else a local `main` or `master`), the staged files, the unstaged files, and the new
  files. It uses local git only. It sends no GitHub requests.
- The files load each minute, in the same cycle as the pull request summaries, and after a stage, a commit or a
  fetch. The files of the commits stay in a cache until the branch or the default branch gets a new commit.
- Each worktree with an overlap gets one event. When `feat-a` and `feat-b` change `src/app.ts`, the agent of each
  worktree can get a note.
- The same overlap runs one time only. A new shared file or a new worktree with shared files is a new overlap, and
  it runs again. `maxRunsPerTarget` counts the runs of each worktree.
- The files load only while a `worktree.overlap` automation is not "Off". `binding.repos` limits the repositories.
- The variables are `{{overlap.files}}` (the shared files, one on each line, at most 50) and `{{overlap.worktrees}}`
  (the branches of the other worktrees), with `branch`, `repo`, `worktree`, `date` and `time`.

```json
{
  "name": "Warn about shared files",
  "trigger": { "type": "worktree.overlap" },
  "actions": [
    {
      "type": "sendToAgent",
      "prompt": "A note, not a new task: other worktrees ({{overlap.worktrees}}) also change these files of {{branch}}:\n\n{{overlap.files}}\n\nKeep your changes in these files small, and do not move or rename them. Continue your work."
    }
  ],
  "limits": { "approval": "ask", "maxRunsPerTarget": 3, "maxRunning": 2 }
}
```

## Manual automations

A manual automation has the trigger `manual`. Its `entity` sets where its button shows:

| Entity | The button shows in | Variables |
|---|---|---|
| `worktree` | The header of each worktree (the ⚡ menu). | `branch`, `repo`, `worktree`, `pr.*` when the branch has an open pull request, `task.*` of the task of the worktree |
| `pullRequest` | The pull request panel of each worktree, under the title. | `pr.number`, `pr.title`, `pr.url`, `pr.repo`, `pr.draft`, `pr.author`, `pr.base`, `pr.state`, `pr.body`, the worktree variables, `task.*` |
| `task` | The details of each task, next to the task actions. | `task.key`, `task.title`, `task.url`, `task.description`, `task.status`, `task.labels`, `task.assignees`, `task.priority`, `repo` |
| `none` | Nowhere. Use the play button in the Automations view. | `repo`, `date`, `time` |

`button` is the text of the button. Without it, the button shows the name of the automation.

A button shows only when all of these are true:

- The status of the automation is "On" or "Dry run".
- For a worktree or a pull request: the repository is in `binding.repos` (or the list is empty), and the branch matches
  `branchPattern`.
- The conditions agree (see [Conditions](#conditions)).

A click starts one run at once. A click is the approval, so a manual automation has no approval and no run limits. A
run still waits while the agent works. The Automations view shows the run and its result.

```json
{
  "name": "Deploy a preview",
  "trigger": { "type": "manual", "entity": "pullRequest", "button": "Deploy preview" },
  "conditions": {
    "when": { "all": [{ "var": "pr.draft", "op": "equals", "value": "false" }] }
  },
  "actions": [
    {
      "type": "http",
      "method": "POST",
      "url": "https://ci.example.com/api/previews",
      "headers": [{ "name": "Authorization", "value": "Bearer {{secret.CI_TOKEN}}" }],
      "body": "{\"branch\": {{branch|json}}, \"pr\": {{pr.number}}}"
    },
    {
      "type": "if",
      "condition": { "var": "http.json.url", "op": "isSet" },
      "then": [{ "type": "notify", "title": "The preview is ready", "body": "{{http.json.url}}" }],
      "else": [{ "type": "stop", "reason": "The CI did not give an address.", "fail": true }]
    }
  ],
  "limits": { "approval": "auto", "maxRunsPerTarget": 3, "maxRunning": 2 }
}
```

## Conditions

`conditions.when` is a condition. The automation starts a run only when it agrees. For a manual automation, the button
shows only when it agrees. An "If" action uses the same form in `condition`.

A rule compares a variable with a value:

```json
{ "var": "branch", "op": "matches", "value": "eng-*" }
```

| `op` | Agrees when the variable |
|---|---|
| `equals`, `notEquals` | is (is not) the value |
| `contains`, `notContains` | contains (does not contain) the value |
| `matches`, `notMatches` | matches (does not match) the pattern. `*` matches any text. |
| `isSet`, `isEmpty` | has a value (is empty) |
| `greaterThan`, `lessThan` | is a number more than (less than) the value. A text that is not a number never agrees. |

The text operators ignore case. The value can contain variables, for example `"value": "{{pr.base}}"`.

Groups combine rules. Groups can contain groups:

- `{ "all": [ ... ] }` agrees when each item agrees. An empty `all` agrees.
- `{ "any": [ ... ] }` agrees when one or more items agree.
- `{ "not": { ... } }` agrees when its item does not agree. The editor has no `not`. Use the negative operators.

A list in place of a condition is the same as `all`.

`conditions.when` uses the variables that the event gives without a request. It cannot use `checks`, `http.*` and the
details of the task of a worktree (the status, the description, the labels). An "If" action can use all variables.

## Templates

Prompts, titles, branch names, addresses, headers and bodies can contain variables, for example `{{pr.url}}`. A filter
after a bar changes the value:

- `{{comment.body|json}}` gives a JSON string with the quotes. Use it in a JSON body, so quotes and new lines in the text
  do not break the JSON.
- `{{branch|url}}` encodes the value for a part of a web address.

## Task automations

A `task.new` automation reads the tasks of one or more collections, for example ClickUp lists. Select them in the
"Collections" field. A task that is in two collections starts one run only.

A label of the task can select the repository. Add a rule in "Repository by label", for example the label `api` and the
repository of the API. The first rule with a label of the task applies. The labels ignore case. A task with no matching
rule goes to the default repository. When there is no default repository, that task does not run. It runs when it gets a
label with a rule.

```json
"binding": {
  "connectionId": "clickup",
  "collections": [{ "id": "901", "name": "Sprint" }, { "id": "902", "name": "Backlog" }],
  "repos": ["/Users/me/code/app"],
  "labelRepos": [{ "label": "api", "repo": "/Users/me/code/api" }]
}
```

A file of an older version has `collectionId` and `collectionName`. ShipWarden reads them as one collection.

## Actions

| Type | Does | Triggers |
|---|---|---|
| `sendToAgent` | Sends `prompt` to the agent of the worktree. ShipWarden starts the agent of the repository when no agent runs. `mode` sets the permission mode. | `ci.failed`, `pr.comment`, `pr.conflict`, `agent.done`, `worktree.overlap` |
| `startAgent` | Makes a worktree and gives `prompt` to a new agent. A task gives the branch name: the template of Settings › Worktrees › Branch names for tasks, else the task key and the title. A schedule uses `branch`. `agentId` selects the agent. `mode` sets the permission mode. While the plan usage is at or above the usage budget of Settings › Agents, the run waits ("Waiting for usage to reset") and starts after the reset. | `task.new`, `schedule` |
| `queueTask` | Adds the task to the end of the task queue. The queue starts the task when it has a free place, with the branch template and the default task prompt. `agentId` selects the agent. A task that is in the queue already is not added again. Set the limit on the Queue page. | `task.new` |
| `runHeadless` | Runs the agent in print mode. The agent does not change files. With `saveNote`, the answer goes into a note in the folder "Automations". | all except `usage.threshold` |
| `moveTask` | Moves the task to the status with the name `status`. | all except `schedule` and `usage.threshold` |
| `removeWorktree` | Removes the worktree. Git refuses a worktree with uncommitted changes. With `deleteBranch`, a merged local branch goes away too. | `pr.merged` |
| `requestReview` | Asks the users and the teams in `reviewers` to review the pull request of the worktree branch. Each item is `{ "kind": "user", "login": "ann" }` or `{ "kind": "team", "login": "<team slug>" }`, at most 15. GitHub does not ask the author of the pull request. A refused reviewer does not stop the others. The step fails only when GitHub refuses all reviewers, or when the branch has no open pull request. | `ci.failed`, `pr.comment`, `pr.conflict`, `agent.done`, `agent.needsInput`, `worktree.overlap` |
| `markReady` | Marks the draft pull request of the worktree branch as ready for review. A pull request that is not a draft stays as it is, and the step does not fail. The step fails when the branch has no open pull request. To do this without an automation, use `shipwarden pr update --no-draft` or the MCP tool `pr_update` with `draft: false`. | `ci.failed`, `pr.comment`, `pr.conflict`, `agent.done`, `agent.needsInput`, `worktree.overlap` |
| `notify` | Shows a macOS notification with `title` and `body`. | all |
| `postMessage` | Posts `message` to a chat channel, for example a ClickUp channel. See [Chat channels](#chat-channels). | all |
| `http` | Sends an HTTP request. See [HTTP requests](#http-requests). | all |
| `if` | Runs the `then` actions when `condition` agrees, else the `else` actions. The lists can contain all actions, also `if`. | all |
| `stop` | Stops the run. The next actions do not run. `reason` goes into the run history. With `fail`, the run fails. | all |

For a manual automation, the entity sets the actions:

- `sendToAgent`, `removeWorktree`, `requestReview`, and `markReady`: `worktree` and `pullRequest`.
- `startAgent`: `task` and `none`.
- `queueTask`: `task`.
- `moveTask`: `worktree`, `pullRequest` and `task`.
- `runHeadless`, `notify`, `postMessage`, `http`, `if` and `stop`: all entities.

### Chat channels

`postMessage` posts a message to a chat channel of a task manager. Today only ClickUp has chat channels. The action uses
the API token of the ClickUp connection in Settings › Task managers.

| Field | Value |
|---|---|
| `channel` | `{ "id", "name" }`. Select the channel in the editor. The ID contains the ClickUp workspace. |
| `message` | The text, in Markdown. It can contain all variables of the trigger, for example `{{pr.url}}` or `{{task.title}}`. |
| `connectionId` | The task manager. It is local to your Mac, so an export does not contain it. Without it, ShipWarden uses the only task manager with chat channels. |

To post to a different channel for each repository, put the actions in "If" actions. `{{pr.repo}}` is the repository
of the pull request, for example `acme/api`. `{{repo}}` is the name of the repository folder.

```json
{
  "name": "Announce merges",
  "trigger": { "type": "pr.merged" },
  "actions": [
    {
      "type": "if",
      "condition": { "var": "pr.repo", "op": "equals", "value": "acme/api" },
      "then": [
        {
          "type": "postMessage",
          "channel": { "id": "9012345:4-90123-8", "name": "api-releases" },
          "message": "Merged **{{pr.title}}** ({{pr.url}}) in {{pr.repo}}.\nTask: {{task.key}} {{task.title}}"
        }
      ],
      "else": [
        {
          "type": "postMessage",
          "channel": { "id": "9012345:4-90123-2", "name": "engineering" },
          "message": "Merged **{{pr.title}}** ({{pr.url}}) in {{pr.repo}}."
        }
      ]
    }
  ],
  "limits": { "approval": "auto", "maxRunsPerTarget": 3, "maxRunning": 2 }
}
```

For more than two channels, put an "If" action in the `else` list. To post to two channels, add two actions.

### HTTP requests

| Field | Value |
|---|---|
| `method` | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. `GET` by default. |
| `url` | The address. It must start with `http://` or `https://`, or with a variable. |
| `headers` | A list of `{ "name", "value" }`. |
| `body` | The body. A `GET` request has no body. A body that starts with `{` or `[` gets `Content-Type: application/json` when no header sets the type. |
| `allowFailure` | `true` continues the run when the status is not 200 to 299. |
| `timeoutSeconds` | The time limit, 1 to 300 seconds. 30 by default. |

ShipWarden sends the request from the main process. The request uses the trusted certificates of Settings › Network, so
it also works on a network that inspects TLS traffic.

The next actions get the answer as variables:

- `{{http.status}}`: the status, for example `200`.
- `{{http.ok}}`: `true` when the status is 200 to 299, else `false`.
- `{{http.body}}`: the body. ShipWarden keeps at most 1 MB.
- `{{http.json.NAME}}`: a value of a JSON body, for example `{{http.json.data.id}}` or `{{http.json.items.0.name}}`. An
  object or a list gives its JSON text. A list also has `.length`.

A second request replaces the variables of the first request.

### Secrets

A request often needs a token. Do not write the token in the definition, because an export contains the definition. Add
it under "Secrets" in the editor, and use `{{secret.NAME}}` in the address, a header or the body.

```json
"binding": { "secrets": { "CI_TOKEN": "…" } }
```

- The secrets are in the binding, so an export never contains them. An import asks for them.
- Only the fields of an HTTP request can use a secret. Prompts, notifications and conditions cannot.
- The run history shows `•••` in place of a secret.
- ShipWarden keeps the secrets as plain text in the automation file on your Mac.
- An automation that uses a secret without a value can only be "Off".

### Agent mode

`sendToAgent` and `startAgent` can have a `mode`. The agent then works in that permission mode, so a run does not stop
for a permission question. Without `mode`, a new agent uses the mode of the agent in Settings › Agents. When that is
"Own setting", the agent uses its own configuration.

| Mode | Claude Code | Codex | Gemini CLI | opencode |
|---|---|---|---|---|
| `auto` | `--permission-mode auto` | `--sandbox workspace-write --ask-for-approval never` | `--approval-mode yolo` | `--auto` |
| `acceptEdits` | `--permission-mode acceptEdits` | `--sandbox workspace-write --ask-for-approval on-request` | `--approval-mode auto_edit` | none |
| `plan` | `--permission-mode plan` | `--sandbox read-only --ask-for-approval never` | `--approval-mode plan` | none |
| `bypassPermissions` | `--permission-mode bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` | `--approval-mode yolo` | `--auto` |

The options go after the command of the agent when ShipWarden starts a new session. For a `sendToAgent` run, an agent
can run already in the worktree:

- Claude Code: ShipWarden presses Shift+Tab until the status line shows the mode. Then it sends the prompt.
- Other agents cannot change the mode while they run. The run fails with a message.

A mode that the agent does not have also makes the run fail with a message. A custom agent command has no modes.

Prompts, titles and branch names can contain variables, for example `{{pr.url}}`. The editor lists the variables of each
trigger. A variable that the trigger does not give becomes empty text.

## Run now

The play button of an automation starts one run at once. You select the target first:

- A pull request, agent or overlap trigger, and a manual `worktree` or `pullRequest` automation: a worktree of the
  repositories of the automation. The overlap and wait variables stay empty. The branch must match `branchPattern`. The run gets the pull request of the branch, if there is
  one. A `pullRequest` automation needs one. The comment and the last agent message stay empty.
- `task.new`: an open task of the collections of the automation.
- A manual `task` automation: use the button in the details of a task.
- `schedule` and a manual `none` automation: no target. The date and the time are now.

The conditions must agree with the target. Else the run does not start, and a message tells why.

A manual run ignores the trigger, the approval, the pause and the limits. It also runs when the automation is off, so
you can test an automation before you turn it on. It still waits while the agent works, and while `maxRunning` agents of
the automation work. A dry-run automation records
a dry run only. A manual run does not count for `maxRunsPerTarget`. Its tokens count for `dailyTokens`.

## Limits and safety

- `approval`: `"ask"` makes each run wait in the Automations view. A notification tells you. `"auto"` runs at once.
- `maxRunsPerTarget`: the most runs for one pull request, worktree or task. This stops a loop of fix, fail, fix.
- `maxRunning`: the most agents of a `startAgent` automation that work at the same time. More runs wait. A
  `queueTask` action does not use this limit. The queue has its own limit for all tasks.
- `dailyTokens`: the most tokens of the runs of this automation from midnight (local time). Then the automation starts
  no runs until the next day. Leave it out for no limit.
- A run that sends a prompt waits while the agent works. It runs when the agent finishes its turn.
- Each event runs one time only, also after a restart.
- A new automation starts as a dry run. A dry run records what the automation would do, and does nothing.
- A new `task.new` automation records the tasks that match when it starts. Only later tasks start agents. A collection
  that you add later does the same.
- A schedule time that passes while ShipWarden is closed does not run later. Turn on "Run while ShipWarden is closed"
  to run it at its time.
- The Automations view can pause all automations. Automations also pause while the plan usage of Claude or Codex is at
  or above a limit: a whole number from 5% to 100% (90% by default). "No limit" turns the check off, for example
  when you use the API and have no plan.

## Repositories on SSH hosts

An automation, a factory, and the task queue can use a repository on an SSH host (see [remote-hosts.md](remote-hosts.md)).
Select the repository in the same lists as a repository on this Mac. In the JSON, the repository has a `sw-ssh://` path.
The command `shipwarden project list` shows the path.

```json
"binding": { "repos": ["sw-ssh://build-1/home/me/src/api"] }
```

- ShipWarden makes the worktree and starts the agent on the host.
- The Automations view shows a repository on a host with the name of the host, for example "api on Build 1".
- When the host is not connected, the run waits. The run shows the reason, for example "Waiting for the host "Build 1" to
  connect (offline)." ShipWarden tries again every 30 seconds. After 12 hours of waiting, the run fails. "Skip" stops the wait.
  The time before your approval, a wait for ShipWarden to open, and a wait for the usage budget do not count. A wait for
  you to open a window, or to permit the connections of the background helper, does not count either.
- When the host answers but the start fails, the run fails and shows the error. An example is a repository folder that does
  not exist on the host. A task of the queue then counts a failed start.
- Only a run that needs the host waits. A run that only shows a notification or posts a message starts at once.
- When the link drops while ShipWarden starts the agent, the run waits too. The next try uses the worktree that the host
  made. When an earlier action of the run finished already, the run fails, because a new try would do that action again.
- When the branch has a worktree on the host before the first start, the run fails, and its agent gets no prompt. A task
  of the queue then counts a failed start. With a fixed branch name, remove the worktree before the next run.
- A task of the queue on an offline host keeps its place and shows the reason. The queue starts the tasks of the other
  repositories. The wait does not count as a failed start.
- A running task of the queue keeps its place for 5 minutes after its host disconnects. Then the other tasks can use the
  place. When the host connects again, more agents than the limit can work for a time.
- In a prompt, `{{checks}}` has the end of the log of each failed GitHub Actions job. An agent on the host cannot read a
  log file on this Mac. The other actions, for example an HTTP request, get the link of each check and no log text.
- An agent on a host gets the data of a pull request or its checks only when the "origin" remote on the host is the
  repository that ShipWarden saved, and the pull request is of that repository. For a fork on GitHub, the pull request can
  be of its parent. When they are different, or ShipWarden has no saved repository, the run fails and shows the
  reason. The window still shows the pull requests and their checks.
- `shipwarden automation save` refuses a repository on a host that is in no project.

## While ShipWarden is closed

The switch "Run while ShipWarden is closed" in the Automations view lets the background helper run automations while
no ShipWarden window is open. The helper runs only when Settings › Mobile has "Keep agents and phone access running
when ShipWarden is closed" on.

- Only one process runs the automations and the task queue at a time. When you open a window, the app takes over in a
  few seconds. When you close the last window, the helper takes over.
- The helper runs the `schedule` and `ci.failed` triggers. Other triggers wait for the app. A schedule time that
  passed while neither process ran does not run later.
- The helper runs the actions "Start an agent", "Send to the agent", "Show a notification", "Send an HTTP request",
  "If", and "Stop". A run with another action, or with a `{{task.*}}` variable, waits with the text "Waiting for
  ShipWarden to open." The app runs it when you open a window.
- The helper also runs the task queue. It does not move a task to its start status, and it makes the branch name
  without the agent (the `{taskShortDescription}` variable comes from the title).
- The agents start in the PTY host, so they show in the app when you open it. They do not get the ShipWarden MCP
  server. While the app is closed, the helper sees only the output of an agent, not its hook state.
- For a repository on an SSH host, the helper connects to the host and starts the agent there. The host keeps the hook
  states of its agents, so the helper sees them. The phone shows these agents too.
- The helper connects to the hosts only when "Connect to SSH hosts when ShipWarden is closed" in Settings › Mobile is on.
  When it is off, the runs and the tasks on hosts wait until you open ShipWarden, and their text names the setting.
- The helper connects to the hosts about 30 seconds after you quit ShipWarden. A run on a host waits until then.
- Quit ShipWarden (⌘Q) to run automations on a host. When you only close the window, the app keeps the connections to
  the hosts, but the helper runs the automations. A run or a task on a host then waits until you quit ShipWarden or open
  its window. Runs on this Mac do not wait. See
  [Background work on hosts](remote-hosts.md#background-work-on-hosts).
- A run that asks for approval waits. You can approve or skip it on the iPhone, in the Agents tab. The phone shows
  the runs that are waiting for approval also while the app is open.
- The helper reads GitHub with `GITHUB_TOKEN` or the GitHub CLI (`gh auth login`). It cannot read a token that you
  saved in Settings › Code review. Only GitHub repositories give CI failures in the helper.
- The helper does not check the plan usage limit or the usage budget, because it has no usage data. The token limits
  apply. The tokens of a turn count when the app opens.

## Tokens

ShipWarden counts the tokens of each run and shows them in the history.

- A run that sends a prompt counts the agent turn of that prompt: from the prompt to the end of the turn.
- ShipWarden reads the tokens from the transcript file of the Claude Code session, or from the session file of Codex. The
  hooks give the path of the file. The subagents of Claude Code count too. "Ask an agent" runs get their tokens from the JSON output of `claude -p`.
- Input tokens, cache writes and output tokens count. Cache reads do not count, because they cost a small part of the price of
  new input (2.5% to 10%, by model) and would fill a limit fast.
- The history shows the cache reads of each run next to its tokens, so you can see them. The limits do not count them.
- Only Claude Code and Codex report tokens. Runs of Gemini CLI and opencode count as 0 tokens.
- An agent that started before this version of ShipWarden has no transcript path, so its runs count as 0 tokens.
- "Tokens each day" in the Automations view limits all automations together. Each automation can also have its own
  limit (`limits.dailyTokens`). A limit stops new runs. A run that works already continues.
