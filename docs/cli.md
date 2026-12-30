# The shipwarden command

The `shipwarden` command controls ShipWarden from a terminal. Agents, scripts, and people can use it. It sends each
command to the running app through a local socket. ShipWarden must be open.

## Install

1. Open Settings › Agents › Command line.
2. Click **Install**. ShipWarden adds a link named `shipwarden` in `/usr/local/bin`. When that folder is not writable,
   the link goes to `~/.local/bin`. ShipWarden does not ask for an administrator password.
3. If the setting tells you that the folder is not in your PATH, add it to your shell. For zsh:
   `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc`.

The link goes to `ShipWarden.app/Contents/Resources/bin/shipwarden`. That script runs the CLI with the Node of the app
(`ELECTRON_RUN_AS_NODE`), so you do not need Node. An update of the app also updates the command. **Remove** removes the
link.

### The short name

Install also adds a second link with a short name, `sw` by default, next to the `shipwarden` link. Then `sw status`
does the same as `shipwarden status`. In Settings › Agents › Command line, the **Short name** row changes the name or
turns it off. ShipWarden changes the link at once. When a file with that name exists and it is not a link of ShipWarden,
ShipWarden keeps the file, and the setting tells you to choose another name. **Remove** removes both links.

In a development checkout, run `npm run build`, then run `bin/shipwarden`. It uses the Electron of `node_modules`.

## Commands

The CLI has the same actions as the ShipWarden window. Each command is an operation in `src/shared/ops.ts`. The MCP
server gives the same operations to agents as tools, so the CLI and the agents always have the same actions. Run
`shipwarden help` for the list, `shipwarden <group>` for one group, and `shipwarden <command> --help` for all values of
one command.

| Group | Commands |
|---|---|
| App | `status`, `project list`, `project repo add <folder>`, `project repo clone <repo>` |
| Worktrees | `worktree list`, `worktree create <branch>`, `worktree remove <worktree>`, `worktree task link <task>`, `worktree task unlink` |
| Scripts of a repository | `script list [--repo <repo>]`, `script add <name> --command <text> [--no-notify]`, `script update <script> [--name <text>] [--command <text>] [--notify\|--no-notify]` |
| Files of a worktree | `file list [folder] [--all]`, `file read <file> [--start-line <n>] [--end-line <n>]`, `file search <query> [--case-sensitive]`, `file write <file> (--content <text>\|--empty) [--hash <hash>]`, `file create <path> [--content <text>\|--folder]`, `file move <from> <to>`, `file delete <path>` |
| Merge conflicts | `conflict list`, `conflict get <file>`, `conflict resolve <file> --use <current\|incoming\|both\|bothIncomingFirst\|neither> [--conflict <n>]`, `conflict done <file>`, `conflict reset <file>` |
| Agents | `agent list`, `agent start`, `agent send <prompt>`, `agent wait`, `agent answer [choice]`, `agent stop [session]` |
| Plans | `plan list`, `plan get <plan>`, `plan create <title>`, `plan create <title> --pull-requests <pr>`, `plan update <plan>`, `plan duplicate <plan>`, `plan remove <plan>`, `plan pr add <plan> <pr>`, `plan decision confirm <plan> <decision> [--no-confirmed]`, `plan task target <plan> [--connection <name>] [--collection <id>\|--clear]`, `plan approve <plan>`, `plan run <plan>`, `plan pause <plan>`, `plan resume <plan>` |
| Steps of a plan | `plan step add <plan>`, `plan step update <plan> <step>`, `plan step remove <plan> <step>`, `plan step move <plan> <step> --to <n>`, `plan step task <plan> <step> (<task>\|--new\|--clear)`, `plan step pr link <plan> <step> <pr>`, `plan step continue`, `plan step done`, `plan step skip` |
| PR groups | `group list`, `group get <group>`, `group create <name> [--pull-requests <pr>] [--note <text>]`, `group create --plan <plan>`, `group update <group> [--name <text>] [--note <text>\|--clear-note]`, `group remove <group>`, `group pr add <group> <pr>`, `group pr move <group> <pr> --to <n>`, `group pr remove <group> <pr>` |
| Reviews and prompts of a PR group | `group review run <group> [--reviewers <ids>] [--rounds <0-3>] [--strictness <level>] [--wait]`, `group review get <group>`, `group review send <group> [--comments <ids>] [--prompt <text>] [--no-push]`, `group prompt <group> <prompt> [--pull-requests <numbers>] [--no-push]`, `group review comment edit <group> <comment> <body>`, `group review comment remove <group> <comment>`, `group review clear <group>` |
| Chats about a plan or a PR group | `chat send <message> (--plan <plan>\|--group <group>) [--wait]`, `chat get (--plan <plan>\|--group <group>)`, `chat apply <plan> [--message <id>]`, `chat stop (--plan <plan>\|--group <group>)`, `chat clear (--plan <plan>\|--group <group>)` |
| Automations | `automation list`, `automation get <automation>`, `automation create <description>`, `automation save --automation <json>`, `automation status <automation> <on\|off\|dry-run>`, `automation station <automation> <station\|none\|auto>`, `automation remove <automation>`, `automation run <automation>` |
| Factories | `factory list`, `factory get <factory>`, `factory create <name> --repo <repo>`, `factory update <factory>`, `factory remove <factory>`, `factory map [factory]` |
| Blueprints | `blueprint list`, `blueprint get <blueprint>`, `blueprint apply [blueprint] [--json <json>] [--factory <factory>]`, `blueprint export [name] [--factory <factory>]` |
| Pull requests | `pr list`, `pr get [number]`, `pr checks [number]`, `pr stack [number]`, `pr queue [number]`, `pr review [number] --event <approve\|request-changes\|comment>`, `pr merge [number]`, `pr update [number]`, `pr reviewer request [number] [--reviewers <logins>]`, `pr reply [number] --comment <id> --body <text>` |
| Agent reviews | `review run [number] [--reviewers <ids>] [--rounds <0-3>] [--strictness <level>] [--wait]`, `review approve [number] [--cancel]`, `review get [number]`, `review reviewers [--repo <repo>]` |
| Tasks | `task connections`, `task list`, `task get`, `task progress`, `task pr list`, `task pr link [pr]`, `task pr unlink <pr>`, `task create <title>`, `task update`, `task status <status>`, `task comment <body>` |
| Other | `skill [install [--dir <folder>]]` |

Examples:

```sh
# Add a step to a plan. "-" reads the description from stdin.
cat step.md | shipwarden plan step add "Login plan" --title "Add the API" --repo api --description -

# Create a plan from a JSON file, approve it, and run it.
shipwarden plan create --input @plan.json
shipwarden plan approve "Login plan" && shipwarden plan run "Login plan"

# Create a plan for two pull requests that exist. Each one becomes a done step. The plan does not run.
shipwarden plan create "Login plan" --pull-requests octo/api#12 --pull-requests octo/app#40

# Assign a pull request to step 2 of a plan. Then add one more pull request as a new step.
shipwarden plan step pr link "Login plan" 2 https://github.com/octo/api/pull/12
shipwarden plan pr add "Login plan" octo/app#40

# Make the new tasks of a draft in the "Sprint" list. Step 1 uses a task that exists, and step 2 gets a new task.
shipwarden plan task target "Login plan" --connection ClickUp --collection Sprint
shipwarden plan step task "Login plan" 1 ENG-123
shipwarden plan step task "Login plan" 2 --new

# Create a PR group. The order of the pull requests is the merge order.
shipwarden group create "Login release" --pull-requests octo/api#12 --pull-requests octo/app#40 --note "The app needs the new API."
shipwarden group pr move "Login release" octo/app#40 --to 1

# Ask about a plan. Then ask for a change, and apply the proposal of the agent.
shipwarden chat send --plan "Login plan" --wait "Why is the API step first?"
shipwarden chat send --plan "Login plan" --wait "Merge steps 1 and 2."
shipwarden chat apply "Login plan"

# Add a script to the ▷ menu. It shows a notification when it ends.
shipwarden script add Test --command "npm test"

# Read and save a file of a worktree on an SSH host. The save fails when the file changed after the read.
shipwarden file read src/app.ts --worktree eng-42-login --json
shipwarden file write src/app.ts --worktree eng-42-login --hash <hash> --content - < app.ts

# Resolve the merge conflicts of a file. Then mark the file as resolved (git add).
shipwarden conflict get src/app.ts
shipwarden conflict resolve src/app.ts --conflict 1 --use both
shipwarden conflict resolve src/app.ts --use incoming
shipwarden conflict done src/app.ts

# Approve and merge a pull request.
shipwarden pr review 42 --repo acme/api --event approve
shipwarden pr merge 42 --repo acme/api --method squash

# Create an automation from a description. It starts in dry-run.
shipwarden automation create "When CI fails on an eng-* branch, send the failed checks to the agent of the worktree"

# Use a repository on an SSH host. `shipwarden project list` shows its path.
shipwarden automation create "Each Monday, update the dependencies" --repo sw-ssh://build-1/home/me/src/api

# Start a worktree from a task. The task moves to the start status of its task manager.
# Use --task-status <status> for another status, or --keep-task-status for no change.
shipwarden worktree create eng-42-login --task 86a1b2c --agent claude-code

# Add a folder on the SSH host "build-1" (Settings › Hosts) to a project, and create a worktree on the host.
# The repository key is sw-ssh://build-1/home/me/src/api. The pr and review commands work for it. The chat commands
# refuse a plan whose repositories are all remote.
# While the host is not connected, a command on a worktree of the host fails and gives the state of the host.
# "worktree list --all" then shows the repository with the state of its host, and no worktrees.
shipwarden project repo add /home/me/src/api --host build-1 --project Work
shipwarden worktree create fix-login --repo sw-ssh://build-1/home/me/src/api

# Clone a repository on the host into ~/src/web, and add it to a project. git clone runs on the host.
shipwarden project repo clone acme/web --host build-1 --folder '~/src' --project Work

# Start an agent in the remote worktree and wait for its turn. The agent runs on the host. The agent commands work as
# for a local worktree, but the host must be connected, and the check of the host must have found the agent.
shipwarden agent send "Fix the login test" --worktree fix-login --wait

# Review the PR group of a plan with two specialist reviewers. Each reviewer is a separate agent.
shipwarden group review run "Login plan" --reviewers security --reviewers architecture --wait

# Read the review of the PR group of a plan, and send two of its comments to the agents.
shipwarden group review get "Login plan"
shipwarden group review comment edit "Login plan" c1 "Use the new token here."
shipwarden group review send "Login plan" --comments c1 --comments c3

# Run an agent review of pull request 42 with two specialist reviewers and one check round. Wait for the result.
shipwarden review reviewers
shipwarden review run 42 --reviewers security --reviewers architecture --rounds 1 --wait

# Approve pull request 42 when its running agent review finishes without comments.
shipwarden review approve 42

# Ask the users that reviewed pull request 42 for a new review.
shipwarden pr reviewer request 42

# Turn an automation off.
shipwarden automation status nightly-review off

# Create the factory "Team API" for the api repository from a blueprint. Then show the stations and their gaps.
shipwarden blueprint apply ticket-to-pull-request --factory "Team API" --repo api --careful
shipwarden factory map "Team API"

# Give the web repository its own line, and share an automation with it.
shipwarden factory create "Team Web" --repo web
shipwarden factory update "Team Web" --add-automation "Fix failed CI"

# Share a factory as a blueprint. A teammate applies the file to a factory of their own.
shipwarden blueprint export --factory "Team API" > team-api.blueprint.json
shipwarden blueprint apply --json @team-api.blueprint.json --factory "Team API" --repo api
```

Values:

- A `<worktree>` is a path, a branch, or a name. Without `--worktree`, a command uses the worktree of the working
  folder.
- A plan is an ID or a title. A step is an ID, a number (1 is the first step), or a title.
- A `<group>` is the ID or the name of a PR group, or the ID or the title of its plan. A comment ID (for example `c3`)
  comes from `group review get`. `group review send` without `--comments` sends all comments that are not sent.
  `group review comment edit` changes the text of a comment. A sent comment then becomes not sent.
  `group review comment remove` asks the user at each call. `group review send --prompt` adds instructions after the
  comments. `group prompt` sends one prompt to the agents of the pull requests of the group, without comments. Give
  `--pull-requests` (a number, or a key such as `octo/api#12`) to select the pull requests. Without it, all pull
  requests of the group get the prompt.
- A `<pr>` of a plan or a group is a web address, or `owner/name#number`. `plan step pr link` and `plan pr add` need a
  plan that ran, and a repository in the project of the plan. The PR group of the plan gets the pull request too.
  `group pr add` changes only the group. `group remove` and `group pr remove` ask the user at each call.
- `plan create --pull-requests` creates a plan for pull requests that exist. Each pull request becomes a done step, and
  no agent starts. Each repository must be in the project. Do not give `--steps` or the options of a run with it.
- `plan task target` and `plan step task --new` need a draft, because ShipWarden makes the new tasks when the plan starts.
  `plan step task <task>` works for each step that did not start.
- A `chat` command needs `--plan` or `--group`. The agent of a chat does not change files. `chat send` does not change the
  plan. An answer can have a proposal, and `chat apply` applies it. `chat stop` and `chat clear` ask the user at each
  call. See [Chat about a plan](plans.md#chat-about-a-plan).
- A `pr` command without a number uses the pull request of the branch of the worktree. `--repo` is a project folder,
  its name, or `owner/name`.
- `pr reviewer request` asks for a review. Without `--reviewers`, it asks each user that reviewed the pull request and
  that has no pending request. A value of `--reviewers` is a login, or `team:<slug>`. Bitbucket has no API to request a
  new review from a user that reviewed already.
- A `review` command finds the pull request in the same way as a `pr` command. `review run` puts the comments and the
  summary into the review of the user in the window. Nothing goes to the code host. The user accepts or removes each
  comment, then submits the review. Without `--reviewers` and `--rounds`, the review uses the defaults of the
  repository, else Settings › Code review. Without `--strictness`, each reviewer uses its own default strictness, else
  the default of the repository. `review reviewers` shows the agent, the model, and the strictness of each reviewer.
  `group review run` does the same for all pull requests of a PR group.
- `review get` shows the state of each reviewer and each check round while the agent review is running.
- `review approve` needs a running agent review. ShipWarden approves the pull request when the review finishes without
  comments. Else, it does not approve, and `review get` gives the reason. `--cancel` stops an approval that waits.
- A `task` command without `--task` uses the task of the worktree.
- A flag name is the kebab-case form of the value, for example `--draft-pull-requests`. A switch is true with the flag,
  and false with `--no-<flag>` or `--<flag>=false`.
- The last positional value gets all the words that are left, so a prompt needs no quotes.
- `-` as a value reads stdin. One value only can read stdin.
- A JSON value can be text, or `@<file>` to read a file. `--input <json>` gives all values as one JSON object, and
  `--input @<file>` reads them from a file. A flag wins over the same value in `--input`.
- `--json` prints the result as JSON, for scripts and agents. The text output is for people.
- `--wait` waits until the agent that got the prompt finishes its turn. It counts only the state changes after the
  prompt, so it does not end before the turn starts. Use `--wait` in place of a separate `agent wait` after a prompt.
- The waits read the agent state of the hooks. Claude Code, Codex, Gemini CLI, and opencode report it. For an agent
  without a state, the wait ends at once.
- The window of ShipWarden must be open for the commands that act on agent tabs, worktrees, plans, and the automation
  engine.

### Remote repositories

A repository on an SSH host has the key `sw-ssh://<host id>/<path>`, for example `sw-ssh://build-1/home/me/src/api`.
`project list`, `worktree list`, and `agent list` show this key. A `--repo` or `--worktree` value can be the key, a
branch, or a name. See [remote-hosts.md](remote-hosts.md).

- `project repo add <path> --host <host>` adds a folder on a host. `<host>` is the ID, the name, or the SSH alias of a
  host of Settings › Hosts. A `sw-ssh://` key without `--host` also works. The folder must exist on the host.
- `project repo clone <repo> --host <host> --folder <folder>` runs `git clone` on the host, so the clone uses the
  network and the git login of the host. The clone goes to `<folder>/<name>`. A folder that starts with `~/` is in the
  home folder on the host. Without `--host`, the clone goes into the code folder on the Mac, as the **Clone** dialog.
- `worktree create`, `worktree remove`, `agent start`, `agent send`, `agent answer`, and `agent stop` need a connected
  host. Else they fail before the approval and give the state of the host. Wait, and try again.
- A new remote worktree goes into `~/.shipwarden/worktrees/<repository>` on the host. ShipWarden does not run the
  setup script or the teardown script for it.
- `agent start`, `agent send` without a running agent, and `worktree create` with `--agent` or `--prompt` refuse an
  agent that the last check of the host did not find. The error gives the agents on the host.
- `agent wait` and `--wait` work as for a local worktree. When the link drops, the agent continues on the host, and the
  wait continues after the reconnect or ends at the timeout.
- The `pr` and `review` commands, and `task pr link` without a pull request, work for a remote repository or worktree.
  ShipWarden reads the branch and the remote URL on the host, and calls the code host API from the Mac.
- The `file` commands work for a remote worktree, and need a connected host. A path is relative to the worktree.
  `file read` and `file write` use only text files, up to 5 MB. `file delete` moves the file to `~/.shipwarden/host/trash`
  on the host for 7 days. On an SSH host, the `file` commands can use only the worktrees of that host. See
  [remote-hosts.md](remote-hosts.md#files-on-the-host).
- The CLI has no commit, push, or rebase command. The Changes tab of a remote worktree runs these on the host. A push
  on the host uses the git login of the host. See [remote-hosts.md](remote-hosts.md#the-git-login-of-the-host).
- The `chat` commands refuse a plan whose repositories are all remote with "Not available for remote worktrees yet".
- `plan step add` and `plan step update` accept the `sw-ssh://` key as `--repo`. When the Mac and a host both have a
  clone with the same folder name, a folder name alone gives an error with the full paths. The plan runner waits while
  the host of a step is not connected.
- The other commands with `--repo`, for example `factory create`, `blueprint apply`, `worktree create`, and `pr list`,
  give the same error for a folder name that more than one repository has. Give the full path or the `sw-ssh://` key.

### On an SSH host

An agent or a shell tab in a remote worktree can run `shipwarden` on the host. The command acts on the worktree of the
working folder, as on the Mac. See [remote-hosts.md](remote-hosts.md#shipwarden-tools-for-agents-on-the-host).

```sh
# On the host, in a remote worktree. The command goes through the SSH connection to ShipWarden on the Mac.
shipwarden status
shipwarden plan get "Login rework"
shipwarden skill install
```

- The command is the script `~/.shipwarden/host/bin/shipwarden`, which runs `swr cli` of the runtime. Each new tab on
  the host gets this folder at the start of its `PATH`. When a shell profile sets the `PATH` again, use the full path.
- The runtime writes `~/.shipwarden/cli.json` on the host (mode 0600) each time ShipWarden connects. The file has the
  path of the relay socket of the runtime and a new token. When two Macs connect to the host, the command in a tab that
  ShipWarden started goes to the Mac that started the tab (`SHIPWARDEN_APP_ID`). When that Mac is not connected, or in
  another shell, the command goes to the Mac that connected last.
- The runtime checks the token and sends the request to ShipWarden on the Mac. The working folder becomes the
  `sw-ssh://` path of the folder.
- A write that names a worktree of the same host uses the normal approval of that worktree. The `file` commands ask at
  each call for a worktree that is not the current worktree (see [Approvals](#approvals)). Each other write asks for
  your approval at each call: a write on the Mac, a write on another host, and a write that names no worktree. An
  approval on the Mac does not apply to the host. The dialog shows the name of the host.
- When ShipWarden is not connected to the host, the command fails with "ShipWarden is not connected to this host. Try
  again later." and exit code 4. When the link drops during a command, the command stops with the same error.
- `shipwarden skill install` writes the skill into `~/.claude/skills` on the host. `--dir` works too.
- Nothing listens on a TCP port, on the host or on the Mac.

Exit codes: 0 when the command worked, 1 when it failed, 2 for a wrong command or value, 3 at the timeout, and 4 when
ShipWarden is not running, its window is closed, or ShipWarden is not connected to the SSH host of the command.

## Approvals

The commands that change something use the approvals of the MCP server. The first time in a worktree, ShipWarden shows
a dialog. **Allow** applies to that command in that worktree until you revoke it in Settings › Agents › MCP server.
Without an answer in 2 minutes, the command fails. Outside a worktree, the approval is for the home folder.

- `worktree create` asks for the repository. An automation on a schedule asks for its repository.
- `task status` uses the approval of the MCP tool `set_task_status`, so one approval covers both. The same is true for
  each command and its MCP tool.
- The commands that are difficult to undo ask at each call: `worktree remove`, `agent answer`, `agent stop`, `plan remove`,
  `automation remove`, `file delete`, `conflict reset`, and `pr merge`.
- `file write`, `file create`, `file move`, `conflict resolve`, and `conflict done` ask at each call when the
  worktree is not the worktree of the working folder. So one approval does not let an agent put code into the other worktrees.
- The commands that only read ask nothing.

## Agent skill

The skill file tells an agent when and how to use the command. It is `skills/shipwarden/SKILL.md` in the repository,
and the CLI has a copy.

- Claude Code: run `shipwarden skill install`. The file goes to `~/.claude/skills/shipwarden/SKILL.md`. Claude Code
  loads it in new sessions.
- Another agent with skills, for example Codex: run `shipwarden skill install --dir <skills folder of the agent>`, for
  example `--dir ~/.codex/skills`.
- A project: run `shipwarden skill install --dir .claude/skills` in the repository, and commit the file.
- To read the file, run `shipwarden skill`.

Run the install again after an update of ShipWarden to get the newest file.

## Security

- The app writes `~/.shipwarden/cli.json` (mode 0600) at each start. The file has the socket path and a random token.
  A test with `SHIPWARDEN_USER_DATA_DIR` writes the file in that folder. Set `SHIPWARDEN_CLI_CONFIG` to the path of the
  file to use that app.
- The socket is in the app data folder (mode 0600), so only your user can connect.
- Each request must have the token. A request without the token, or with a wrong token, fails. The token changes at
  each start of the app.
