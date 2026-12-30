# ShipWarden MCP server

ShipWarden runs a local [MCP](https://modelcontextprotocol.io) server. Agents use it to ask ShipWarden and each other
for help, to work on their pull requests, and to test their changes in the browser of ShipWarden, without an automation
in the middle.

## How agents get it

Each new agent tab of Claude Code, Codex, Gemini CLI, or opencode gets the server at start. ShipWarden does not change
your config files, and your own MCP servers stay.

| Agent | How the agent gets the server | Where the token is |
| --- | --- | --- |
| Claude Code | `--mcp-config <file>`. ShipWarden does not add `--strict-mcp-config`. | In the file |
| Codex | `-c mcp_servers.shipwarden.url=…` and `-c mcp_servers.shipwarden.bearer_token_env_var=SHIPWARDEN_MCP_TOKEN`. Each option sets one key, so the servers of your `config.toml` stay. | In the environment of the tab |
| Gemini CLI | A copy of ShipWarden's hook settings file with `mcpServers.shipwarden`, in `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`. Gemini CLI merges the servers of all settings files by name. | In the file |
| opencode | `mcp.shipwarden` in the inline config (`OPENCODE_CONFIG_CONTENT`) that also loads the state plugin. The header is `Bearer {env:SHIPWARDEN_MCP_TOKEN}`. | In the environment of the tab |

- Each file is private (mode 0600) and holds the URL and the token of the session. ShipWarden removes the file when the
  token ends.
- The token is never in the command line. Codex and opencode read it from the `SHIPWARDEN_MCP_TOKEN` variable of the tab.
- opencode 2 connects to a shared background service by default. That service does not read the config of the tab, so
  ShipWarden adds `--standalone` for opencode 2 and later. ShipWarden runs `opencode --version` to find the version. A
  command with `--standalone` or `--server` keeps its options.
- A server of your own with the name `shipwarden` has priority in Gemini CLI and opencode.
- In Claude Code, the tools show as `mcp__shipwarden__<tool>`. Run `/mcp` in Claude Code or Codex to see the server.
- An agent that you type in a shell tab (`claude`) does not get the server. Start it from the Agent button.
- An agent in a worktree on an SSH host gets the server as a stdio server: `swr mcp` on the host. See
  [Agents on an SSH host](#agents-on-an-ssh-host).

## Tools

The tools in the first tables act on the worktree of the agent ("this worktree"). The [app tools](#app-tools) can act on
any part of ShipWarden.

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_worktrees` | `all` (optional, default false) | The worktrees of the repository of this worktree, or of all projects with `all`. Each one has its path, branch, name, linked task, pull request state (number, draft, review decision, and checks), and the agents that run in it. |
| `get_overlaps` | none | The files that this worktree changes and that other worktrees of the same repository also change, with each peer and its shared files. |
| `get_task` | none | The task that is linked to this worktree: key, title, status, assignees, labels, priority, description, checklists, and the newest 50 comments. |
| `ask_agent` | `worktree`, `question`, `timeout_seconds` (optional, 10 to 900, default 300) | The answer of the agent of the other worktree. `worktree` is a path, a branch, or a name from `list_worktrees`. ShipWarden starts the agent of that repository in print mode in the other worktree. It can read files. It cannot change files. |
| `set_task_status` | `status` | Moves the task of this worktree to the status with that name or ID. The name ignores case. A wrong name gives the list of statuses. |

### Pull request tools

The pull request tools use the code host of the worktree (Settings › Code review): GitHub, Azure DevOps, GitLab,
Bitbucket, Gitea, or Forgejo. They act on the pull request of the branch of this worktree.

| Tool | Arguments | Result |
| --- | --- | --- |
| `get_pull_request` | `include_resolved` (optional, default false) | The pull request: number, title, address, state, draft, base and head branch, merge state, review decision, description, reviews, comments, and the review threads that are not resolved. Each comment in a thread has an `id` for `reply_to_comment`. Without a pull request, `pullRequest` is null. |
| `get_checks` | `include_logs` (optional, default false) | The checks of the head commit, and the count of failed, pending, and passed checks. With `include_logs`, ShipWarden saves the logs of up to 5 failed GitHub Actions jobs in files and gives the path of each file in `log`. In a worktree on an SSH host, `logTail` gives the last 16,000 characters of each log in place of the path, and `logTruncated` is true when the log is longer. |
| `create_pull_request` | `title`, `body`, `base`, and `draft` (all optional except `title`) | Creates a pull request from the branch. Push the branch first. A branch with an open pull request gives an error. Without a `body`, the description is the pull request template of the repository, with the task link of the worktree in its place for the task. Returns the number and the address. |
| `update_pull_request` | `title`, `body`, `draft`, `base`, and `state` (`open` or `closed`), all optional | Changes only the values that are different. `draft` false marks the pull request as ready for review. |
| `reply_to_comment` | `comment_id`, `body` | Adds a reply to the review thread of the comment. Only comments on lines of code can get a reply. |
| `watch_pull_request` | `events` (optional, default all), `stop` (optional) | Starts a watch of the open pull request. See [Watch a pull request](#watch-a-pull-request). |

ShipWarden puts each change into the views at once. It does not load the pull request again.

### Watch a pull request

`watch_pull_request` tells ShipWarden to send a message to the agent when an event occurs on the pull request of its
worktree. The message comes as a new prompt in the agent tab. These are the events:

| Event | When it occurs |
| --- | --- |
| `ci.failed` | A check of the pull request fails. |
| `pr.conflict` | The pull request has a merge conflict with its base branch. |
| `pr.comment` | A person adds a comment or a review that is not an approval. |

- The events are the same as the automation triggers with the same names, and they come from the same data. The branch
  summaries give `ci.failed` each minute. The Dashboard gives `pr.conflict` and `pr.comment` at each refresh. The
  Dashboard reads comments from GitHub only, so `pr.comment` needs a GitHub repository.
- A watch needs no approval, because the messages go only to the agent that started the watch.
- The message of a comment contains the text of the comment, and it tells the agent that the text comes from the
  reviewer. Start a watch only on pull requests where you trust the people who can comment.
- The watch ends when the pull request is merged or closed (the agent gets a last message), when the agent tab closes,
  or when the agent calls the tool with `stop` set to true. A new watch of the same agent replaces the old one.
- ShipWarden must be open to send the messages. The watches stay after a restart of ShipWarden.
- When the agent is asking a question, the message waits. ShipWarden tries again each minute, 10 times.

### Browser tools

The browser tools act on the browser tab of the worktree in ShipWarden. The agent and you use the same tab, so you see
what the agent does. When the worktree has more than one browser tab, the tools use the newest tab.

| Tool | Arguments | Result |
| --- | --- | --- |
| `open_page` | `url` | Opens an http or https address and waits up to 30 seconds for the load. Without a browser tab, ShipWarden adds one to the worktree. The selected worktree does not change. |
| `read_page` | `selector` (optional) | The address, the title, the visible text (up to 20,000 characters), and up to 150 links, buttons, and fields. Each element has a `ref`. A `selector` limits the result to the first match. Password fields do not show their value. |
| `screenshot` | none | A PNG image of the visible part of the page, up to 1280 pixels wide. |
| `click` | one of `ref`, `selector`, or `element` | Clicks the element. `element` is the visible text of a link or a button. Waits for a page load that the click starts. |
| `type` | one of `ref`, `selector`, or `element`, then `text`, `clear` (default true), and `submit` (default false) | Types the text into a field. For a select, the text is the value or the label of an option. `submit` submits the form of the field, or presses Enter. |

- A ref stays valid until the page changes. After a navigation, call `read_page` again.
- The tab uses the session of the ShipWarden browser, with its cookies. The pages that you signed in to are signed in
  for the agent too.
- A tab that you did not open yet has no size. Its screenshot loads the address again in a hidden window, and the
  result says so. That image does not show the changes that clicks and typed text made.

### Coordinator and workers

An agent (the coordinator) can split a large task and give the parts to worker agents. Each worker gets its own git
worktree, branch, and task. The worker sends its result back, and ShipWarden tells the coordinator.

| Tool | Arguments | Result |
| --- | --- | --- |
| `start_worker` | `task`, and the optional `title`, `repository`, `branch`, `base`, `agent`, and `model` | Makes a new worktree and branch from the branch template in Settings › Worktrees (`worker/<title>-<id>` without a template) from the newest default branch or from `base`, and starts the agent with the task. `repository` is a path or a name. The default is the repository of this worktree. `agent` is an ID or a name of Settings › Agents. Returns the `worker_id`. |
| `list_workers` | none | The workers of this agent: `worker_id`, title, status (`starting`, `working`, `needs_attention`, `done`, or `failed`), branch, worktree, depth, agent state, pull request, and report. |
| `wait_for_worker` | `worker_id` (optional), `timeout_seconds` (optional, 10 to 900, default 300) | Waits until the worker (or any worker) finishes, stops, or needs attention, and returns it. After the time, it returns all workers with `timedOut`. |
| `report_result` | `summary`, `status` (`done` or `failed`, default `done`), `pull_request_url` (optional) | Only for a worker. Saves the result and sends it to the coordinator. The pull request of the branch wins over `pull_request_url`. |

- The prompt of the worker tells it to commit, push, open a pull request, and then call `report_result`.
- ShipWarden sends a message to the coordinator tab when a worker sends its result, when its agent tab closes, and when
  its agent waits or is idle for 10 minutes without a report. A worker that stops without a report is "done" when its
  branch has a pull request, else "failed". A worker that `wait_for_worker` returns does not also send a message.
- A message waits while the window is closed or the coordinator tab is closed. ShipWarden tries again every 30 seconds.
  A new coordinator session in the same worktree gets the results with `list_workers` and `wait_for_worker`.
- **Depth.** A worker can start its own workers. Settings › Agents › MCP server › **Worker depth** sets the most levels
  of workers below the agent that you started. The default is 2: a coordinator, its workers, and their workers. With 1,
  workers cannot start workers. A call past the limit fails with an error that names the limit.
- **Limits.** Each start checks the usage budget of Settings › Agents for the agent of the worker. The open workers of
  all coordinators and the agents of the task queue share one limit: Settings › Queue › **Agents at the same time**. A
  coordinator can have 50 workers at most.
- **Plans view.** Each coordinator is a plan in the Plans view of the project, with each worker as a step. The page
  shows the status, the branch, the pull request, the task, and the report of each worker. It cannot edit the run.
  **Delete** removes the list only. The worktrees, branches, agents, and pull requests stay.
- `start_worker` needs approval the first time in each worktree. A worker that starts workers asks one time in its own
  worktree. `list_workers`, `wait_for_worker`, and `report_result` need no approval. `report_result` only sends the
  result to the agent that started the worker.
- The window of ShipWarden must be open to start a worker.

### App tools

These tools do what you can do in the ShipWarden window. They can act on any worktree, plan, automation, pull request,
or task, not only on this worktree. The `shipwarden` CLI has the same actions as commands: the tool `plan_step_add` is
the command `shipwarden plan step add`. Both come from one list in `src/shared/ops.ts`, so they always match. The full
arguments of each tool are in the tool list of the server, and in `shipwarden <command> --help`.

| Area | Tools |
| --- | --- |
| Projects and worktrees | `project_list`, `project_repo_add`, `project_repo_clone`, `worktree_create`, `worktree_remove`, `worktree_task_link`, `worktree_task_unlink` |
| Scripts of a repository | `script_list`, `script_add`, `script_update` |
| Files of a worktree | `file_list`, `file_read`, `file_search`, `file_write`, `file_create`, `file_move`, `file_delete` |
| Merge conflicts | `conflict_list`, `conflict_get`, `conflict_resolve`, `conflict_done`, `conflict_reset` |
| Agents | `agent_list`, `agent_start`, `agent_send`, `agent_wait`, `agent_answer`, `agent_stop` |
| Plans | `plan_list`, `plan_get`, `plan_create` (with `pullRequests` for pull requests that exist), `plan_update`, `plan_duplicate`, `plan_remove`, `plan_pr_add`, `plan_decision_confirm`, `plan_task_target`, `plan_approve`, `plan_run`, `plan_pause`, `plan_resume` |
| Steps of a plan | `plan_step_add`, `plan_step_update`, `plan_step_remove`, `plan_step_move`, `plan_step_task`, `plan_step_pr_link`, `plan_step_continue`, `plan_step_done`, `plan_step_skip` |
| PR groups | `group_list`, `group_get`, `group_create`, `group_update`, `group_remove`, `group_pr_add`, `group_pr_move`, `group_pr_remove` |
| Reviews and prompts of a PR group | `group_review_run`, `group_review_get`, `group_review_send`, `group_prompt`, `group_review_comment_edit`, `group_review_comment_remove`, `group_review_clear` |
| Chats about a plan or a PR group | `chat_send`, `chat_get`, `chat_apply`, `chat_stop`, `chat_clear` |
| Automations | `automation_list`, `automation_get`, `automation_create`, `automation_save`, `automation_status`, `automation_station`, `automation_remove`, `automation_run` |
| Factories and blueprints | `factory_list`, `factory_get`, `factory_create`, `factory_update`, `factory_remove`, `factory_map`, `blueprint_list`, `blueprint_get`, `blueprint_apply`, `blueprint_export` |
| Pull requests | `pr_list`, `pr_get`, `pr_checks`, `pr_stack`, `pr_queue`, `pr_review`, `pr_merge`, `pr_update`, `pr_reviewer_request`, `pr_reply` |
| Agent reviews | `review_run`, `review_approve`, `review_get`, `review_reviewers` |
| Tasks | `task_connections`, `task_list`, `task_get`, `task_progress`, `task_pr_list`, `task_pr_link`, `task_pr_unlink`, `task_create`, `task_update`, `task_status`, `task_comment` |

- A `worktree` argument is a path, a branch, or a name. Without it, the tool uses this worktree.
- `worktree_create` with `task` makes a worktree for the task. The task moves to the start status of its task manager,
  to `taskStatus`, or keeps its status with `keepTaskStatus`.
- `project_repo_add` adds a folder to a project. With `host`, the folder is on an SSH host of Settings › Hosts, and the
  repository gets the key `sw-ssh://<host id>/<path>`. The worktree tools, the `agent_*` tools, the `pr_*` and
  `review_*` tools, and `task_pr_link` work for it. ShipWarden reads the branch and the remote URL on the host, and
  calls the code host API from the Mac. `chat_send` refuses a plan whose repositories are all remote before the
  approval with "Not available for remote worktrees yet". While the host is not connected, a tool that names a worktree
  of the host fails before the approval and gives the state of the host.
- The `file_*` tools do what the file explorer and the editor do, for a worktree on this Mac or on an SSH host. A path is
  relative to the worktree. The tools do not use the `.git` folder, and they do not follow a symbolic link out of the
  worktree. A write in a worktree that is not the worktree of the agent asks the user at each call. `file_read` returns a `hash`. Give it to
  `file_write`, and the save fails when the file changed after the read. `file_delete` moves a file to the Trash, or to
  the trash folder on the host. An agent on an SSH host can use only the files of the worktrees on that host.
- The `conflict_*` tools do what the merge view does. `conflict_get` gives the conflicts of a file with their numbers.
  `conflict_resolve` replaces one conflict or all conflicts with a side, and `conflict_done` stages the file. In a
  rebase, the current side is the branch that the rebase moves onto. To write a different text, use `file_write`.
- `project_repo_clone` clones a repository and adds it to a project. With `host` and `folder`, `git clone` runs on the
  SSH host, with the network and the git login of the host. Without `host`, the clone goes into the code folder on the
  Mac.
- `agent_start`, `agent_send`, and `worktree_create` with an agent also refuse an agent that the check of the host did
  not find. The error gives the agents on the host.
- `project_list`, `list_worktrees`, and `agent_list` give a remote repository or worktree as `sw-ssh://<host id>/<path>`.
  Give this key as `repo` or `worktree`. A new remote worktree goes into `~/.shipwarden/worktrees/<repository>` on the
  host, without the setup script.
- A `plan` is an ID or a title. A `step` is an ID, a number (1 is the first step), or a title.
- The `pr_*` tools take a `number` and a `repo` (a project folder, its name, or `owner/name`). Without them, they use the
  pull request of the branch of this worktree.
- `pr_reviewer_request` asks for a review. Without `reviewers`, it asks each user that reviewed the pull request and that
  has no pending request. Use it after you push the changes for a review.
- `review_run` starts an agent review of a pull request in the window. Specialist reviewers (IDs from
  `review_reviewers`) each review one area, then the check rounds check the review. The comments wait in the review of
  the user. Nothing goes to the code host. `wait` returns the result. Else, `review_get` returns it.
  `group_review_run` does the same for a PR group. Each reviewer is a separate agent run. `group_review_get` returns
  the result.
- `review_get` also returns the state of each reviewer and each check round while the agent review is running.
- `review_approve` approves a pull request when its running agent review finishes without comments. Else, it does not
  approve, and `review_get` gives the reason. `cancel` stops an approval that waits.
- The `task_*` tools take a `task` ID and a `connection`. Without them, they use the task of this worktree.
- A plan edit goes into the same queue of saves as the Plans view, so it does not overwrite a change of the plan runner.
  Only the steps that did not start can change. A draft runs only when all its steps are reviewed and its decisions are
  confirmed: `plan_approve` does both.
- `plan_step_pr_link` assigns a pull request to a step. `plan_pr_add` adds a pull request as a new done step. Both need a
  plan that ran, and they update the PR group of the plan. The title and the merge order of a plan that ran can change
  too. The order can change only when the plan does not run.
- `plan_task_target` sets the collection where a draft makes its new tasks. `plan_step_task` links a `task` that exists to a
  step, makes a `new` task at the start of the plan, or removes the task with `clear`.
- `group_create` makes a group from `pullRequests` in the merge order, or from the steps of a `plan`. `group_pr_add`
  changes only the group. `group_pr_move` also changes the order of the plan. `group_remove` asks the user at each call.
- A `group` is the ID or the name of a PR group, or the ID or the title of its plan. `group_review_get` gives the saved
  review with an ID for each comment. `group_review_send` sends the comments to the agents of their pull requests.
  Without `comments`, it sends all comments that are not sent. Its `prompt` adds instructions after the comments.
  `group_prompt` sends one prompt to the agents of the `pullRequests` of the group, or of all its pull requests.
  `group_review_comment_edit` changes the text of one
  comment, and `group_review_comment_remove` removes one comment. `group_pr_remove` removes a pull request from the
  group. When a plan made the group, the step of the pull request also goes from the plan. `group_review_comment_remove`,
  `group_review_clear`, and `group_pr_remove` ask the user at each call. `plan_step_remove` asks at each call for a step
  that started.
- `chat_send` sends a message to the agent in the chat of a `plan` or a `group`. With `wait`, it returns the answer. Else,
  `chat_get` returns it. The agent does not change files or the plan. When an answer has a proposal, `chat_apply` changes
  the plan. `chat_stop` and `chat_clear` ask the user at each call.
- `automation_get` returns the JSON of an automation. Change it, and give it to `automation_save`. `binding.repos` can have
  repositories on SSH hosts (`sw-ssh://` paths from `project_list`). See
  [Repositories on SSH hosts](automations.md#repositories-on-ssh-hosts).
- `automation_create` makes an automation from a description in natural language. See
  [Create from a description](automations.md#create-from-a-description).
- `factory_map` shows the stations of each factory and the gaps. `blueprint_apply` with `factory` fills a factory
  with the automations of a blueprint. See [Factories and blueprints](automations.md#factories-and-blueprints).
- An agent cannot stop its own session with `agent_stop`.
- An agent cannot answer its own question with `agent_answer`.
- The window of ShipWarden must be open for the tools that act on agent tabs, worktrees, plans, and the automation
  engine.

A tool that fails gives a tool result with `isError`, and the text says what to do. For example: "This worktree has no
task. Link a task to the worktree in ShipWarden first."

## Approval

- The read tools need no approval: `list_worktrees`, `get_overlaps`, `get_task`, `get_pull_request`, `get_checks`,
  `watch_pull_request`, `read_page`, `screenshot`, `list_workers`, `wait_for_worker`, and `report_result`.
- The write tools show a dialog the first time in each worktree: `ask_agent`, `set_task_status`, `create_pull_request`,
  `update_pull_request`, `reply_to_comment`, `open_page`, `click`, `type`, and `start_worker`. **Allow** applies to that tool in that
  worktree until you revoke it. **Deny** applies to that call only.
- The app tools that change something use the same rule. The app tools that only read need no approval.
- An agent in a worktree on an SSH host gets a dialog at each call in these cases: an app tool acts on a worktree
  outside that host, an app tool has no worktree (for example `automation_save` or `plan_run`), `ask_agent` asks an
  agent outside the host, or `start_worker` starts a worker in a repository outside the host. The browser tools
  (`open_page`, `click`, and `type`) and the pull request tools (`create_pull_request`, `update_pull_request`, and
  `reply_to_comment`) also ask at each call: the browser runs on the Mac, and the pull request tools use the code host
  token of the Mac. The dialog of a pull request tool names the repository (`owner/name`). An approval in a worktree on
  a host never applies to work on the Mac.
- For an agent on an SSH host, the app tools and `list_worktrees` with "all" work only when **App tools** is on for the
  host in Settings › Hosts. It is off for a host that you added before this version. When it is off, these tools fail
  with a message that tells the agent to ask you. The tools of the own worktree of the agent stay.
- Before `get_pull_request`, `get_checks`, `watch_pull_request`, or a pull request write tool uses the code host token
  of the Mac for a worktree on an SSH host, ShipWarden checks the repository of the `origin` remote. It must be the
  repository (`owner/name`) that ShipWarden saved when you added the repository to a project. Else the tool fails. For
  a repository that you added before this version, remove the repository from all projects and add it again.
- For an agent on an SSH host, the browser tools give only a page of an origin that you approved: the origin of an
  `open_page` address, or an origin that you approved later. When the page redirects or navigates to another origin,
  for example `localhost` of the Mac, `read_page`, `screenshot`, and the other browser tools ask first. The dialog
  shows the new origin.
- The app tools that are difficult to undo show a dialog at each call: `worktree_remove`, `agent_answer`, `agent_stop`, `plan_remove`,
  `automation_remove`, and `pr_merge`. **Allow** applies to that call only.
- Without an answer in 2 minutes, the dialog closes and the tool call fails with this error: "The user did not approve
  ask_agent in 2 minutes. Tell the user that ShipWarden is waiting for approval, then call the tool again."
- Settings › Agents › MCP server lists the worktrees with approved tools. **Revoke** removes the approvals of a worktree.
- The `shipwarden` CLI uses the same approvals for its write commands. An approval of a tool in a worktree also
  applies to the same CLI command in that worktree. See [cli.md](cli.md).

## Agents on an SSH host

An agent tab in a remote worktree (see [remote-hosts.md](remote-hosts.md)) cannot reach `127.0.0.1` of the Mac. So
the agent gets a stdio server in place of the URL: the command `swr mcp` of the ShipWarden runtime on the host.

| Agent | How the agent gets the server | Where the token is |
| --- | --- | --- |
| Claude Code | `--mcp-config <file>`, with the file in `~/.shipwarden/host/mcp` on the host | In the file |
| Codex | `-c mcp_servers.shipwarden.command=<swr>`, `args=["mcp"]`, and `env_vars=["SHIPWARDEN_MCP_TOKEN"]` | In the environment of the tab |
| Gemini CLI | A copy of the hook settings file of the host with `mcpServers.shipwarden`, in `~/.shipwarden/host/mcp` | In the file |
| opencode | `mcp.shipwarden` of type `local` in the inline config, with `{env:SHIPWARDEN_MCP_TOKEN}` | In the environment of the tab |

1. `swr mcp` reads one JSON-RPC message on each line of stdin.
2. It sends the message with the token to the relay socket of the runtime. The socket is a Unix socket in a 0700
   folder, with mode 0600.
3. The runtime sends the message through the SSH connection to ShipWarden on the Mac. When two Macs are connected, the
   message goes to the Mac that started the agent. When that Mac is not connected, the tool fails with the "not
   connected" error, also when the other Mac is connected.
4. ShipWarden checks the token and runs the tool, as for an HTTP request. `swr mcp` writes the answer on stdout.

- The tools and the worker depth are the same as for a local agent. The worktree of the token is the `sw-ssh://` path
  of the worktree. The approvals have two differences:
  - A write tool that acts on a worktree on the Mac or on another host, or that names no worktree, asks for approval
    at each call.
  - `open_page`, `click`, `type`, `create_pull_request`, `update_pull_request`, and `reply_to_comment` ask for approval
    at each call, also on the worktree of the agent. The browser tools use the browser of the Mac, which can reach
    addresses that the host cannot reach. The pull request tools use the code host token of the Mac, and they find the
    repository from the `origin` remote on the host, which the host can change.
- Each file on the host has mode 0600. ShipWarden removes it when the agent exits. The runtime removes the files that
  are older than 30 days.
- When ShipWarden is not connected to the host, each request gets the error "ShipWarden is not connected to this host.
  Try again later." When the link drops during a call, the call fails with the same error, and ShipWarden stops the
  tool. So a write tool that waits for an approval makes no change, also when the user approves it later.
- When the agent exits or cancels a call, ShipWarden stops the tool.
- `ask_agent` runs the agent of the other worktree on its own machine: on the host of a remote worktree, in the
  worktree on the host. The question works in all directions between the Mac and the hosts. `ask_agent` with only a
  repository uses a clone on the Mac.
- The browser tools use the browser of ShipWarden on the Mac. `localhost` in that browser is the Mac, not the host.

## Security

- The server listens only on 127.0.0.1.
- Each agent session has its own random token. The token identifies the worktree, so an agent cannot act as another
  worktree. A request without a token or with a wrong token gets 401.
- ShipWarden keeps only the SHA-256 hash of each token. A token ends when its terminal exits, or after 30 days.
- A request from a web page of another site (an `Origin` header that is not local) gets 403.

## Settings

Settings › Agents › MCP server › **Give agents the ShipWarden tools** turns the server on and off. The default is on. The
change applies to new agent tabs. **Worker depth** (1 to 5, default 2) limits the levels of workers.

## Protocol

The server uses the Streamable HTTP transport at `http://127.0.0.1:<port>/mcp`. It supports the protocol versions
2025-11-25, 2025-06-18, and 2025-03-26. It answers each request with `application/json` and has no SSE stream, so
GET gets 405. It keeps no MCP session. ShipWarden tries the same port at each start, so agents that still run can
reach it again after an app restart.

## Future work

- Browser tools: give a tab that never showed a size, so that its screenshot shows the changes of the agent.
- `watch_pull_request`: get `pr.comment` from the code hosts that are not GitHub.
- Workers: start them while the window is closed (in the background helper), and let the coordinator send a prompt to a
  waiting worker.

- Agents in shell tabs: give them a token through the shell integration.
- opencode in a shell tab: the `opencode` function of the shell integration does not add `--standalone`, so opencode 2
  does not load the state plugin there.
