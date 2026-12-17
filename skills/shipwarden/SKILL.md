---
name: shipwarden
description: Control ShipWarden from the terminal with the `shipwarden` command. It does what the ShipWarden window does - worktrees, agents, plans and their steps, automations, pull requests (review, approve, merge), and tasks (create, change, comment). Use it when the user says "ShipWarden", "another worktree", "start an agent", "add a step to the plan", "run the automation", "approve or merge the PR", or "update the task".
---

# ShipWarden CLI

ShipWarden is a desktop app that runs coding agents, each in its own git worktree. The `shipwarden` command talks to
the running app. ShipWarden must be open.

## Rules

- Run `shipwarden status` first. If it fails with "ShipWarden is not running", tell the user to open ShipWarden.
- Add `--json` when you read the output in a script or parse it. The text output is for people.
- Without `--worktree`, a command uses the worktree of the working folder. A `<worktree>` is a path, a branch, or a
  name from `shipwarden worktree list --all`.
- The commands that change something ask the user in ShipWarden the first time in each worktree. The command waits
  for the answer for at most 2 minutes. If the user denies it, do not try again. Tell the user.
- To wait for the turn of a prompt, add `--wait` to the command that sends the prompt. A separate `agent wait` right
  after a prompt can end before the agent starts its turn.
- `--wait` and `agent wait` need the state of the agent. Claude Code, Codex, Gemini CLI, and opencode report it. For
  an agent without a state, the wait ends at once.
- Do not remove a worktree, stop an agent, delete a plan or an automation, or merge a pull request unless the user
  tells you to. ShipWarden asks the user at each of these commands.
- An MCP agent of ShipWarden has the same actions as tools, for example `plan_step_add`. Use the tools when you have
  them, and the CLI when you do not.

## Commands

The CLI has the same actions as the ShipWarden window. Run `shipwarden help` for the full list, and
`shipwarden <command> --help` for all values of a command. The main commands:

| Command | What it does |
|---|---|
| `shipwarden status` | Shows the app, the current worktree, and the number of agents |
| `shipwarden project list` | Lists the projects and their repository folders |
| `shipwarden worktree list [--all]` | Lists the worktrees of this repository, or of all projects |
| `shipwarden worktree create <branch> [--repo <path>] [--base <ref>] [--agent <id>] [--prompt <text>] [--wait]` | Creates a worktree. With `--prompt`, an agent starts in it and gets the prompt |
| `shipwarden worktree create <branch> --task <id> [--connection <name>] [--task-status <status> \| --keep-task-status]` | Creates a worktree for a task and links it. The task moves to the start status of its task manager, to `--task-status`, or keeps its status |
| `shipwarden worktree remove <worktree> [--delete-branch]` | Removes a worktree. A worktree with uncommitted changes stays |
| `shipwarden script list` / `script add <name> --command <text> [--no-notify]` / `script update <script> [--command <text>] [--notify \| --no-notify]` | Manages the saved scripts of the ▷ menu. The user gets a notification when a script ends, unless it has `--no-notify` |
| `shipwarden agent list [--all]` | Lists the agent sessions with their state |
| `shipwarden agent start [--worktree <w>] [--agent <id>] [--prompt <text>] [--wait]` | Starts a new agent tab |
| `shipwarden agent send <prompt> [--worktree <w>] [--session <id>] [--wait] [--timeout <s>]` | Sends a prompt to an agent. `-` reads the prompt from stdin |
| `shipwarden agent wait [--worktree <w>] [--timeout <s>]` | Waits until the agents of the worktree finish their turn |
| `shipwarden agent answer [choice] [--session <s>]` | Selects a choice in the permission prompt or the question of another agent. Without a choice, it gives the list of the choices |
| `shipwarden agent stop [session] [--worktree <w>]` | Stops an agent and closes its tab |
| `shipwarden plan list` / `plan get <plan>` | Lists the plans, or shows one plan with its steps |
| `shipwarden plan create <title> [--steps <json>]` | Creates a draft plan |
| `shipwarden plan step add <plan> --title <text> [--description <text>] [--repo <repo>] [--position <n>]` | Adds a step to a plan |
| `shipwarden plan step update <plan> <step> [--title ...]` / `step remove` / `step move --to <n>` | Changes the steps that did not start |
| `shipwarden plan approve <plan>` / `plan run <plan>` / `plan pause` / `plan resume` | Runs a plan. A draft runs only when it is approved |
| `shipwarden group review get <group>` / `group review send <group> [--comments <id>] [--prompt <text>]` / `group prompt <group> <prompt> [--pull-requests <n>]` / `group review comment edit <group> <id> <body>` / `group review comment remove <group> <id>` / `group review clear <group>` / `group pr remove <group> <pr>` | Reads the saved review of a PR group or of the group of a plan, sends its comments or a prompt to the agents, changes or removes one comment, or clears it. `group pr remove` removes a pull request from the group, and its step from the plan of the group |
| `shipwarden automation create "<description>"` | Creates an automation from a description in your words. It starts in dry-run |
| `shipwarden automation list` / `get <id>` / `save --automation @file.json` / `status <id> <on\|off>` / `run <id>` | Manages the automations |
| `shipwarden factory list` / `map [factory]` | Shows the factories, their repositories, and the stations of each line (intake to cleanup) without an automation |
| `shipwarden blueprint apply <id> --factory "<name>" --repo <repo>` | Creates a factory (or fills one) with a set of automations that work together |
| `shipwarden factory update <factory> --add-repo <repo>` / `--add-automation <id>` / `--remove-automation <id>` | Changes the repositories or the automations of a factory |
| `shipwarden automation station <automation> <station>` | Moves an automation to a station of the factory map (`none`: no station, `auto`: the station of the trigger) |
| `shipwarden blueprint export --factory "<name>"` | Shares a factory as one file |
| `shipwarden pr list` / `pr get [n]` / `pr checks [n]` / `pr stack [n]` | Reads the pull requests of a repository, and the stack of a pull request |
| `shipwarden pr review [n] --event approve` / `pr merge [n] [--method squash]` / `pr update [n]` | Reviews, merges, or changes a pull request |
| `shipwarden pr reviewer request [n] [--reviewers <login>]` | Asks for a review. Without `--reviewers`, asks the users that reviewed the pull request for a new review |
| `shipwarden review run [n] [--reviewers <id>] [--rounds <0-3>] [--wait]` / `review get [n]` / `review reviewers` / `group review run <group> [--reviewers <id>] [--wait]` | Runs an agent review of a pull request or of a PR group in the window: specialist reviewers as separate agents, then check rounds. The comments wait in the review of the user. Nothing goes to the code host |
| `shipwarden review approve [n] [--cancel]` | Approves a pull request when its running agent review finishes without comments |
| `shipwarden task get` / `task status <status>` / `task comment <body>` / `task update` | Reads or changes the task of the worktree, or any task with `--task <id>` |
| `shipwarden task progress` | Shows where the task is on the factory line: build, pull request, CI, review, merge, and cleanup. Each linked pull request has its own steps |
| `shipwarden task pr link [pr]` / `task pr unlink <pr>` / `task pr list` | Links a pull request of another worktree or repository to the task. The pull request of the worktree links automatically |
| `shipwarden task list` / `task create <title>` / `task connections` | Lists or creates tasks in a task manager |

- A plan is an ID or a title. A step is an ID, a number (1 is the first step), or a title.
- `pr` commands without a number use the pull request of the branch of the worktree. `--repo` is a project folder,
  its name, or `owner/name`.
- `-` as a value reads stdin. A JSON value can be `@<file>`. `--input @<file>` gives all values as one JSON object.

## Examples

Give work to a new agent, and wait for the result:

```sh
shipwarden worktree create fix/login-timeout --prompt "Fix the login timeout in src/auth. Run the tests." --wait --timeout 1800
```

Ask the agent of another worktree a question, and wait for its turn:

```sh
shipwarden agent send "Which API does the new parser use?" --worktree feature/parser --wait
```

Add a step to a plan, with a long description from stdin:

```sh
cat step.md | shipwarden plan step add "Login plan" --title "Add the API" --repo api --description -
```

Move the task of this worktree when the work is done:

```sh
shipwarden task status "In review"
```

## Exit codes

- 0: the command worked.
- 1: the command failed. The error text tells why.
- 2: the command or its values are not correct.
- 3: the time of the command ended (`--timeout`).
- 4: ShipWarden is not running, or its window is closed.
