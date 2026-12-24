# Remote hosts (SSH)

A repository can live on a Linux machine that you reach with SSH, for example a large build server. ShipWarden makes
the worktrees on that machine and runs the agents and the shells there. The tabs, the agent states, and the
notifications work as for a local worktree. The agents continue to run when your Mac sleeps or when ShipWarden quits.

All six phases of remote worktrees are done. A remote worktree has terminals, agents, git, files, and language servers.
Git gives the Changes tab, the diffs, commit, push, rebase, the checkpoints, the pull request, and the checks. The
files show in the Files tab and in the editor, with errors, hover, and go to definition. You can also clone a
repository on the host. The agents on the host get the ShipWarden MCP tools, the `shipwarden` command, and the chat
view, and a plan can run steps on the host. Automations, the task queue, and the iPhone app work with hosts too, also
while ShipWarden is closed. See [Limits](#limits). The design is in [ssh-hosts-design.md](ssh-hosts-design.md), and the
order of the phases is in [ssh-hosts-roadmap.md](ssh-hosts-roadmap.md).

## What the host needs

- Linux on x86_64 or aarch64, with glibc 2.28 or newer (Debian 10, Ubuntu 20.04, RHEL 8, or newer). Alpine (musl) and
  CentOS 7 do not work.
- `git`.
- `curl`, so that ShipWarden can show the agent states.
- The agents that you want to run, for example `claude`, `codex`, `gemini`, or `opencode`.
- An SSH login that works from a terminal on your Mac, for example `ssh build-1`.

The host needs no root, no Node, no compiler, and no open port. ShipWarden installs a small runtime in
`~/.shipwarden/host` on the host. The runtime runs as your SSH user.

## Add a host

1. Open **Settings › Hosts**.
2. In **Host**, select a host from your `~/.ssh/config`, or type an alias, `user@host`, or `user@host:port`.
3. Select **Add host**. ShipWarden runs the preflight check on the host.
4. When the check is good, the host shows **Ready**. ShipWarden installs the runtime and connects. The host then shows
   **Connected**.

ShipWarden uses the system `ssh` with your `~/.ssh/config`, your SSH agent, and your known hosts. So a `ProxyJump`, a
`Match` block, a hardware key, 1Password, or Secretive work as in your own terminal. ShipWarden never writes to
`~/.ssh/config`.

### Connect in terminal

ShipWarden never types into `ssh`. When the host needs something from you, the check shows the reason and the button
**Connect in terminal**. This occurs in these cases:

- The host key is not in your known hosts, or it changed.
- The host asks for a password, a passphrase, or a one-time code.

**Connect in terminal** opens a terminal under the host row. Accept the host key, or type the password or the code
there. When the login is done, ShipWarden checks the host again and connects through the same SSH connection. The
connection stays for 10 minutes after the last use, so a host with a one-time code asks for the code only one time in
that period.

### The first runtime download

ShipWarden downloads the runtime from the GitHub release of its own version, one time for each CPU type. The download
is about 30 MB. It uses the certificates of **Settings › Network**, so it works on a work network that inspects TLS.
The host downloads nothing: the Mac sends the runtime through SSH.

When the download fails, the error names the package file and the release page, for example
`shipwarden-runtime-1.4.0-linux-x64.tar.gz`. You can download that file in a browser, and copy it into
`~/Library/Application Support/ShipWarden/host-runtime/` with the same name. Then select **Check again**. ShipWarden
checks the version, the CPU type, and the SHA-256 of each file. It also compares the SHA-256 of the file with the
release. When the file is not the file of the release, ShipWarden deletes it.

ShipWarden must reach the release on GitHub to check a copied file. When it cannot reach GitHub, it does not use the
file, and the error shows the SHA-256 of the file. Phase 1 has no button to confirm a copied file. So a Mac that cannot
reach GitHub cannot install the runtime on a host yet.

## The preflight check

The check runs when you add a host and when you select **Check again**. The host row shows the system, the glibc
version, the git version, and the agents that the check found.

| Result | What it means | What to do |
|---|---|---|
| **Ready** | The host can run worktrees. | Nothing. Notes and warnings can show under the row. |
| **Not supported** | The host is not Linux, has an unsupported CPU, has musl, or has a glibc older than 2.28. Or git is missing. | Use another host, or install git and select **Check again**. |
| **Cannot connect** | `ssh` failed. The row shows the reason. | Use **Connect in terminal**, or fix the SSH setup. Then select **Check again**. |

The check can also give these warnings and notes. The host stays **Ready** with them:

- **curl is not installed.** The agents run, but their tabs show no state. Install `curl` on the host.
- **No agent on the host.** Install an agent on the host.
- **Agents stop when you log out of the host.** See [Linger](#linger).
- **Linger is off.** See [Linger](#linger).

## Linger

On a host with systemd, the runtime runs as a systemd user service. systemd keeps a user service alive after the last
SSH session only when *linger* is on for the user. Without linger, ShipWarden starts the runtime with `setsid` in
place of systemd. Some hosts (logind with `KillUserProcesses=yes`) then stop the runtime and the agents when your last
SSH session ends.

When linger is off, the check shows this command with a **Copy the command** button:

```sh
loginctl enable-linger
```

Run it one time on the host, in a shell tab or in your own terminal. Some hosts ask for your password, or need an
admin to run `sudo loginctl enable-linger <user>`. ShipWarden does not run the command itself, because it changes the
system state. Select **Check again** after you run it.

## Add a repository on a host

You can add a folder that is on the host already, or clone a repository on the host.

To add a folder on the host:

1. Open the project in the sidebar.
2. Select the server button, **Add a folder on an SSH host to this project**, next to the button that adds a local
   repository. The button shows only when Settings › Hosts has a host.
3. Select the host, and type the absolute path of the folder on the host, for example `/home/me/src/api`.

To clone a repository on the host:

1. Open the project in the sidebar, and select **Clone a repository**.
2. In **Clone to**, select **SSH host**. This choice shows only when Settings › Hosts has a host.
3. Select the host and the repository. Type the parent folder on the host, for example `~/src`.
4. Select **Clone**.

`git clone` runs on the host, so it uses the network and the git login of the host. ShipWarden clones the HTTPS URL of
the repository. Git cannot ask for a password, so a private repository needs a git login on the host first: a
credential helper (for example `gh auth setup-git`), or a `url.<base>.insteadOf` rule that changes the URL to SSH.
See [The git login of the host](#the-git-login-of-the-host). The clone goes to `<folder>/<name>`. When that folder has a clone of the same repository already, ShipWarden uses it. The host must be
connected.

The sidebar shows the repository with a chip of the host. ShipWarden keeps the repository as
`sw-ssh://<host id>/<path>`, for example `sw-ssh://build-1/home/me/src/api`. The CLI and the MCP tools use this key.

A new worktree goes into `~/.shipwarden/worktrees/<repository>` on the host. The worktree folder, the setup script, and
the teardown script of the repository settings are on the Mac, so a remote worktree does not use them yet.

## Agents on the host

Start an agent or a shell in a remote worktree as in a local worktree. The agent runs on the host, in the worktree on
the host. The "+" menu shows only the agents that the last check found on the host.

### Log in to the agents on the host

The agents keep their logins in your home folder on the host (`~/.claude`, `~/.codex`, and others). ShipWarden never
copies a login, an API key, or the keychain of the Mac to the host. Log in one time on each host:

1. Open a shell tab in a remote worktree.
2. Start the agent and log in, for example `claude` and then `/login`, or `codex login`. The login shows a URL and a
   code. Open the URL on your Mac and type the code.

To use an API key in place of a login, set it in the shell profile of the host, for example `~/.bashrc`.

To move the data folders of the agents, set `CLAUDE_CONFIG_DIR` or `CODEX_HOME` in the shell profile of the host. When
the runtime starts, it reads these variables from your login shell. The chat, the token counts, and the search then read
the transcripts in these folders. After a change of the variables, the runtime uses the new folders when it starts again.

`gh` and `git push` over HTTPS on the host need the login of the host, for example `gh auth login`.

### Agent forwarding

**Forward the SSH agent** is a setting of each host in Settings › Hosts. It is off by default. When it is on, `git`
on the host can use the SSH keys of your Mac, for example for `git fetch` and `git push` over SSH. Root on the host can
also use your keys while ShipWarden is connected. Turn it on only for a host that you trust. The connection of the host
starts again when you change the setting.

Each agent and shell tab on the host uses the forwarded agent of the newest connection of its host in Settings › Hosts.
This is also true for a tab that is older than that connection. So `git push` over SSH works from a tab, and each agent
in a tab can use your keys while ShipWarden is connected. When the newest connection of the host does not forward the
agent, its tabs have no SSH agent. A tab that starts while forwarding is off has no SSH agent, also after you turn
forwarding on. Open a new tab to get the agent. Without an agent, use a key on the host, or `gh auth login` and HTTPS.

The Changes tab uses the forwarded agent too. See [The git login of the host](#the-git-login-of-the-host).

Each host in Settings › Hosts has its own agent. Two hosts with the same login on a machine (for example `devbox` and
`me@devbox:22`), two Macs, and two installs of ShipWarden on one Mac do not share their agents. A host with forwarding
off never gets the agent of another host.

### When the Mac sleeps

The runtime keeps the agents and their output on the host. When you close the laptop, the agents continue to work.
When the Mac wakes up, ShipWarden connects again and each tab shows the output that it did not get. A state such as
"Waiting for approval" shows at once, and ShipWarden sends the notifications that it missed.

- Each tab keeps the last 1 MiB of output. A tab with more output while the Mac sleeps shows only the newest 1 MiB.
- The host row, the worktree rows, and the tabs show **Connecting**, **Connected**, **Reconnecting**, or **Offline**.
- While the host is not connected, a tab keeps its last screen and takes no input.
- ShipWarden tries again after 1, 2, 4, 8, and 16 seconds, and then each 30 seconds. It also tries at once when the
  Mac wakes up or when the network changes.

## Git on the host

Git for a remote worktree runs on the host, in the worktree on the host. The Mac sends each git command through the SSH
connection and shows the result. The Mac has no copy of the files.

- **The Changes tab** shows the staged, the unstaged, and the new files, the diffs, and the branch diff against the
  base branch. Stage, unstage, commit, amend, push, force push, pull, rebase, and discard work as for a local worktree.
- **Discard** on a host moves your version of the files to `~/.shipwarden/host/trash` on the host, not to the Trash of
  the Mac. The host removes them after 7 days.
- **The Checkpoints tab** shows the checkpoints of the worktree. Preview and rewind run on the host. The agent turns
  on a host do not make new checkpoints yet. See [Limits](#limits).
- **The pull request, the checks, and the reviews** of the branch show in the sidebar and in the PR and Checks tabs.
  ShipWarden reads the branch and the remote URL on the host. The GitHub API calls go from the Mac, with the token of
  the Mac.
- **The status** of a remote worktree loads each 8 seconds. While the Files tab or a file of the worktree is open, the
  host also sends the file changes, and the status loads at once. Without them, a change can show a few seconds later
  than in a local worktree.
- **A large diff** does not stop the terminal output. A result that is larger than 256 KiB comes through a second
  `ssh` command. The limit for one result is 64 MiB.

While the host is not connected, the Changes tab shows the last changes and their age. The git buttons are off until
the host connects.

### The git login of the host

Push, pull, fetch, rebase, and clone on the host use the git login of the host, not the login of the Mac. Git on the
host cannot ask for a password. Do one of these steps one time on each host:

- **HTTPS:** open a shell tab in a remote worktree, and run `gh auth login`. Then run `gh auth setup-git`, so git uses
  the login of `gh`.
- **SSH with a key on the host:** add the public key of the host to your account on the code host.
- **SSH with the keys of the Mac:** turn on **Forward the SSH agent** for the host in Settings › Hosts. See
  [Agent forwarding](#agent-forwarding). With forwarding on, the Changes tab uses the forwarded agent of the newest
  connection of the host.

When git on the host cannot log in to the remote, the Changes tab shows the error of git and these fixes.

## Files on the host

The Files tab and the editor work for a remote worktree. The files stay on the host. ShipWarden reads and writes them
through the SSH connection, and the Mac has no copy of the worktree.

### The Files tab

- The tree shows the folders of the worktree on the host. Files that git ignores are dim, as in a local worktree.
- **Names** filters the file names, and **Contents** searches the text of the files. The search runs on the host with
  `git grep`, so it does not copy the files to the Mac. It shows at most 500 matches.
- You can create, rename, move, and delete files and folders. A deleted file goes to `~/.shipwarden/host/trash` on the
  host, not to the Trash of the Mac. The host removes it after 7 days.
- **Copy path** copies the path on the host, for example `/home/me/src/api/README.md`.
- When an agent changes files, the host tells ShipWarden, and the tree changes at once. ShipWarden reads only the
  folders that changed.

These actions need the files on the Mac, so they are not available for a remote worktree: **Reveal in Finder**,
**Open in** an external editor, the default app, and a drop of files from the Finder.

### The editor

Select a file in the Files tab or in the Changes tab to open it. Cmd+S saves it on the host. The editor opens text files
up to 5 MB. It has syntax colors, and the [language servers](#language-servers) of the host.

An open file without unsaved changes loads again when an agent changes it. A file with unsaved changes keeps your text.

Before each save, the host checks that the file still has the text that you opened. When an agent changed the file after
that, ShipWarden does not save, and the editor shows **Not saved**. Select one of these buttons:

- **Load host version** replaces your text with the file on the host. Undo gives your text again.
- **Overwrite** replaces the file on the host with your text. When the file changed again after the message,
  ShipWarden does not save and shows the message again.

When the file does not exist on the host now, **Save again** makes it with your text.

### Language servers

The editor of a remote file has the same language features as the editor of a local file: errors, hover, go to
definition, find references, completion, rename, and code actions. The language servers run on the host, in the
worktree, so they see the files and the dependencies of the host.

ShipWarden looks for each server in `~/.shipwarden/host/language-servers` on the host, and then in the `PATH` of the
login shell of the host. When a server is missing, the editor shows a banner with the name of the host. Select **Install**.
A dialog shows the source and the folder on the host. The banner then shows the steps, the progress, and the errors.
Each host has its own servers, so an install on the Mac does not change a host.

The host downloads nothing. The Mac downloads the Linux build, checks it, and sends it through SSH:

| Language | Server | What the Mac does |
|---|---|---|
| TypeScript and JavaScript | TypeScript 7, or `typescript-language-server` for a worktree with an older TypeScript | Downloads both from the npm registry. A worktree with its own TypeScript 7 for Linux needs no install. |
| Rust | `rust-analyzer` | Downloads the release from GitHub. The host needs `cargo` and `rustc` for the project. |
| Python | `basedpyright` | Downloads it from the npm registry. |
| Go | `gopls` | Compiles it for Linux. Go must be installed on the Mac. The host needs `go` for the project. |
| Ruby | Sorbet or `ruby-lsp` | Nothing. Install it on the host. The banner gives the command. |

When you install a server on the host yourself, ShipWarden finds it after about one minute. Close the file and open it
again.

When the link to the host drops, the language servers of the host stop, and the errors go away. After the reconnect, the
servers start again for the open files. A large Rust project can need a few minutes until rust-analyzer is ready again.

A definition outside the worktree, for example in the Rust standard library or in `~/.cargo`, does not open and has no
preview. ShipWarden reads only the files of the worktrees on a host.

### Images and other media files

Images, PDF, audio, and video files show as for a local worktree. ShipWarden reads a file in parts, and only the parts
that the viewer needs. So a long video starts before the full file comes through the SSH connection. On a slow link, a
large image can take a few seconds. A symbolic link to a file outside the worktree does not show.

### When the host is not connected

- The Files tab shows the folders of the last connection. You cannot change files, and a new search does not run.
- An open file stays in its tab, and you can continue to type. ShipWarden does not save it until the host connects.
  Save the file again after the reconnect.
- The errors, hover, and go to definition stop. They start again after the reconnect.
- After the reconnect, ShipWarden reads the open folders and the open files again.

### The inotify limit

Linux limits the number of folders that a user can watch (`fs.inotify.max_user_watches`). ShipWarden uses one watch
for each folder of an open worktree, but not for `.git`, `node_modules`, and the folders that git ignores. Other
programs of your user on the host use the same limit, so ShipWarden uses at most half of it. A large repository can need
more watches than that.

The Files tab then shows "The inotify limit of the host is too low to watch all folders" with the path. The files
continue to work, with these differences:

- ShipWarden checks the folders that you opened in the tree each 2 seconds. It checks at most 200 folders for each
  worktree.
- A change in another folder without a watch does not show at once. A save still checks the file on the host first, so
  you do not lose the change of an agent.

To correct this, raise the limit on the host. The command needs `sudo`:

```sh
cat /proc/sys/fs/inotify/max_user_watches   # shows the limit
echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-shipwarden.conf && sudo sysctl --system
```

ShipWarden uses the new limit when the watch of the worktree starts again. Close the files of the worktree, select a
different tab in the right panel, and then select **Files** again. A reconnect of the host also starts the watch again.

## ShipWarden tools for agents on the host

An agent on the host gets the same ShipWarden tools as an agent on the Mac: the MCP tools, the `shipwarden` command,
and the chat view. The tools act on the worktree of the agent on the host. Nothing listens on a TCP port, on the host
or on the Mac. The runtime sends each call through the SSH connection to ShipWarden on the Mac.

```
agent on the host ─▶ swr mcp or swr cli ─▶ relay socket of the runtime ─▶ SSH connection ─▶ ShipWarden on the Mac
```

An agent tab that started before this version of ShipWarden does not get the tools. Open a new agent tab.

### MCP tools

Each new agent tab of Claude Code, Codex, Gemini CLI, or opencode in a remote worktree gets the ShipWarden MCP server,
for example `watch_pull_request`, `report_result`, `ask_agent`, and `plan_step_add`. The server is the command
`swr mcp` on the host. See [mcp-server.md](mcp-server.md).

- The token of the session is in a file in `~/.shipwarden/host/mcp` on the host, with mode 0600, or in the environment
  of the tab. The Mac keeps only its hash. The file goes away when the agent exits.
- Most write tools ask for your approval on the Mac one time, as for a local worktree. An approval of a remote worktree
  is for its `sw-ssh://` path. A write tool that acts on a worktree on the Mac or on another host, or that names no
  worktree, asks at each call.
- Six tools ask at each call, also when they act on the worktree of the agent:
  - `open_page`, `click`, and `type` use the browser of the Mac. That browser can reach addresses that the host cannot
    reach.
  - `create_pull_request`, `update_pull_request`, and `reply_to_comment` use the code host token of the Mac. They find
    the repository from the `origin` remote on the host, and the host can change that remote.

  So an agent that works alone waits for your answer at each of these calls. Without an answer in 2 minutes, the call
  fails.
- `watch_pull_request` watches the pull request from the Mac. ShipWarden types the events into the tab of the agent on
  the host.
- `ask_agent` runs the other agent on its own machine, in its worktree. A question works from the Mac to a host, from
  a host to the Mac, and between two hosts.
- Settings › Agents › MCP server applies to the agents on the host too. When the server is off, each tool call fails
  with "The ShipWarden MCP server is off".

### The `shipwarden` command

An agent or a shell tab on the host can run `shipwarden`, for example `shipwarden status` or
`shipwarden plan get <plan>`. The commands act on the worktree of the working folder, as on the Mac. See
[cli.md](cli.md).

- The command is the script `~/.shipwarden/host/bin/shipwarden`. Each new tab gets this folder at the start of its
  `PATH`. When your shell profile sets the `PATH` again, use the full path.
- The runtime writes `~/.shipwarden/cli.json` on the host each time ShipWarden connects. The file has a new token and
  mode 0600.
- `shipwarden skill install` writes the skill into `~/.claude/skills` on the host. Run it one time on each host.
- A write that names a worktree of the same host uses the normal approval of that worktree. Each other write asks for
  your approval at each call, also when you approved the command before. This includes a write on the Mac, a write on
  another host, and a write that names no worktree. The dialog shows the name of the host.

### The chat view

The chat view of an agent tab works for an agent on the host. ShipWarden reads the transcript of the agent on the
host and shows the new lines as the agent writes them. The token count, the stats, the pins, the recent sessions, and
the transcript search work too.

- The runtime reads only the data folders of the agents on the host: `~/.claude`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME`
  or `~/.codex`.
- A session resumes only on its own machine: a session of the host in a worktree on the same host.
- A pin of a session on the host keeps no copy on the Mac.
- The transcript search finds a session of the host after the agent writes to it while ShipWarden is connected.

### Plans and PR groups on a host

A step of a plan can use a repository on a host. Select the repository of the host in the step. The plan runner makes
the worktree, starts the agent, and commits and pushes on the host. It opens the pull request from the Mac.

- The plan shows the host of a step, for example "api (host build-1)".
- When the host of a step is not connected, the step waits. ShipWarden tries again each 30 seconds. The step does not
  fail.
- When the Mac and a host both have a clone of the repository, give the `sw-ssh://` key of the step in the CLI and the
  MCP tools. A folder name alone gives an error with the full paths.
- A PR group sends a prompt to the worktree of the branch of each pull request, on the Mac or on a host.
- The plan chat reads only the repositories of the Mac. It cannot read the files on a host.

### When the Mac is not connected

The MCP tools and the `shipwarden` command need ShipWarden on the Mac. When the Mac sleeps, when ShipWarden is closed,
or when the link drops, the agent continues to work on the host, but the tools do not work. This is also true while the
background helper is connected to the host:

- Each MCP tool call fails with "ShipWarden is not connected to this host. Try again later."
- `shipwarden` fails with the same message and exit code 4.
- A write tool that waits for your approval fails when the link drops during the wait. ShipWarden then stops the call.
  So the change does not occur, also when you approve it later. The agent can call the tool again after the reconnect.
- The events of `watch_pull_request` wait in ShipWarden. ShipWarden tries again each minute for about 10 minutes. So
  after a drop of a few minutes, the agent gets the event after the reconnect.
- The chat view gets no new lines until the host connects again.
- The plan runner waits for the host. See [Plans and PR groups on a host](#plans-and-pr-groups-on-a-host).

When two Macs connect to the same host, the MCP tools of an agent go to the Mac that started the agent. The
`shipwarden` command in a tab that ShipWarden started goes to the Mac that started the tab. In another shell, or when
that Mac is not connected, the command goes to the Mac that connected last.

## Background work on hosts

Automations, the task queue, and the iPhone app can use the repositories and the agents on a host. This works while
ShipWarden is open. With the background helper, it also works after you quit ShipWarden.

### Automations and the task queue

Select a repository on a host in an automation, in a factory, or for a queued task. ShipWarden makes the worktree and
starts the agent on the host. When the host is not connected, the run or the task waits and shows the reason. See
[Repositories on SSH hosts](automations.md#repositories-on-ssh-hosts).

### The iPhone app

The iPhone app shows the worktrees and the agents on hosts, with the name of the host. You can read the screen of an
agent, type to it, and start a new agent on a host. A start needs **Start agents** for the phone in Settings › Mobile.
With push notifications on, the phone also gets "Agent needs input" for an agent on a host.

- The phone connects only to the Mac. The Mac sends the work to the host through the SSH connection.
- When a host does not answer in 5 seconds, the phone shows the last known worktrees of that host.
- When a host is not connected, a start or an input fails, and the phone shows the state of the host. The agent does
  not get that input later. Send it again after the reconnect.
- The first prompt of a new agent is different. When the background helper started the agent, the prompt waits for up to
  30 minutes for the host. The phone shows the wait.

### While ShipWarden is closed

The background helper is a small program on the Mac. It continues the work after you quit ShipWarden (⌘Q). Turn on
these settings:

1. Turn on **Keep agents and phone access running when ShipWarden is closed** in Settings › Mobile. The phone then works
   while ShipWarden is closed.
2. Make sure that **Connect to SSH hosts when ShipWarden is closed** is on, below that setting. The dialog of the first
   setting also turns it on. If you turned the first setting on in an older version of ShipWarden, this setting is off.
   While it is off, the helper works only with the Mac.
3. For the automations and the task queue, also turn on **Run while ShipWarden is closed** in the Automations view.

The helper uses the hosts of Settings › Hosts, your `~/.ssh/config`, and your SSH agent, as the app does.

- **Only one of the two keeps the connections.** The helper connects to the hosts about 30 seconds after you quit
  ShipWarden. When you open ShipWarden, the helper closes its connections and the app connects. The agents on the host
  continue to work during the change. The phone shows the last known agents in that time, and an input fails.
- **One login.** The app and the helper share one SSH login. So a host with a one-time code does not ask again at the
  change. The helper cannot show **Connect in terminal**. When the shared login ends, a host that asks for a password or
  a code stays offline until you open ShipWarden and connect.
- **The helper does not forward your SSH agent.** This is also true when agent forwarding is on for the host. So
  `git push` over SSH with the keys of the Mac does not work on the host while ShipWarden is closed. A host
  with forwarding on also does not share the login. When this host asks for a password or a code, the helper cannot
  connect to it.
- **Quit ShipWarden, do not only close its window.** While ShipWarden runs without a window, the app keeps the
  connections, but the helper runs the automations. Then the runs and the tasks on a host wait, and the phone cannot
  start an agent on a host. Quit ShipWarden, or open its window.
- **Check a new host in the app first.** The helper connects only to a host that passed the check in Settings › Hosts.
- **The Mac must be on and awake.** While the Mac sleeps, the agents on the host continue, but no automation starts and
  the phone cannot connect. After the Mac wakes up, the helper can need about 40 seconds to find a dead connection.
- **The agents do not get the ShipWarden tools from the helper.** The MCP tools and the `shipwarden` command fail until
  you open ShipWarden. An agent that the helper started has no MCP tools, also after you open ShipWarden. Open a new
  agent tab to get them.

The helper writes the state of each host to `~/Library/Application Support/ShipWarden/helper.log`. See
[While ShipWarden is closed](automations.md#while-shipwarden-is-closed) for the triggers and the actions that the helper
runs.

## Remove a host

Select **Remove** on the host row. ShipWarden stops the SSH connection and removes the host from the list. The
runtime, the worktrees, and the running agents stay on the host. To stop the agents, stop them before you remove the
host. To remove the runtime, remove the folder `~/.shipwarden/host` on the host.

ShipWarden also deletes the session text of the host from the search index of the Mac. The transcripts stay on the
host. ShipWarden also removes the approvals of the host and the saved "owner/name" of its repositories. So a new host
with the same name does not get them. Add the repositories of the new host to a project again.

## CLI and MCP tools

The `shipwarden` command and the MCP tools work with remote repositories:

```sh
shipwarden project repo add /home/me/src/api --host build-1 --project Work
shipwarden project repo clone acme/web --host build-1 --folder '~/src' --project Work
shipwarden worktree create fix-login --repo sw-ssh://build-1/home/me/src/api
shipwarden agent send "Fix the login test" --worktree fix-login --wait
```

- The host must be connected. Else the command fails before the approval and tells the state of the host.
- `agent start`, `agent send`, and `worktree create` with an agent refuse an agent that the check did not find. The
  error gives the agents on the host.
- The pull request and review commands (`pr *`, `review *`, and `task pr link`) work for a remote worktree. ShipWarden
  reads the branch and the remote URL on the host. The code host API calls go from the Mac, with the token of the Mac.
- `project repo clone` with `--host` and `--folder` runs `git clone` on the host.
- The `file` commands (`file list`, `file read`, `file search`, `file write`, `file create`, `file move`, and
  `file delete`) read and change the files of a worktree, on the Mac or on a host. `file read --json` gives a hash. With
  `file write --hash <hash>`, the save fails when the file changed after the read.
- The CLI has no commit, push, or rebase command, for local and remote worktrees. Use the Changes tab, or run `git` in
  a shell tab of the worktree.
- The chat commands refuse a project with only remote repositories with "Not available for remote worktrees yet".
- An agent on the host can run these commands and the MCP tools too. See
  [ShipWarden tools for agents on the host](#shipwarden-tools-for-agents-on-the-host).

See [cli.md](cli.md) and [mcp-server.md](mcp-server.md).

### What a connected host can read

While ShipWarden is connected to a host, the agents on the host can use the MCP tools of their own worktree, for
example `get_pull_request`, `ask_agent`, and `start_worker`. The app tools (`plan_*`, `task_*`, `agent_*`,
`file_*`, `automation_*`, and the others) and the `shipwarden` command work only when **App tools** is on for the host in
Settings › Hosts. `list_worktrees` with "all" needs it too. This switch is on for a new host, and off for a host that
you added before this version. When you turn it on, ShipWarden asks you to confirm.

With **App tools** on, a write asks you first. When it acts outside the host, it asks at each call. A read does not
ask. So each process on the host that can read `~/.shipwarden/cli.json` or the MCP config of an agent can read the
data of ShipWarden without a dialog. This data includes:

- The agents on the Mac and on the other hosts, with the last prompt and the last message of each agent
  (`agent list --all`).
- The worktrees, the projects, the plans, the PR groups, and the tasks of all projects.
- The pull requests of the repositories of your projects, with their comments and their checks (`pr get`, `pr list`,
  and `pr checks`). ShipWarden uses the code host token of the Mac for these calls. Each command of a host that gives a
  pull request or a repository on the code host (the `pr` commands, `group create`, `group pr add`, `task pr link`, and
  the pull requests of a plan) can use only a repository of a project. Other repositories fail.

  For a repository on a host, ShipWarden uses the "owner/name" that it saved when you added the repository to a
  project. It does not read the "origin" remote on the host again, because the host can change it. The write dialogs
  show this "owner/name". `project repo add` reads it before the dialog, shows it, and saves exactly that value. A
  clone saves the repository that you cloned. When a repository already has a different saved value, only an add with
  a dialog that shows the old and the new value changes it. If ShipWarden has no saved value, for example for a
  repository that you added before this version, the command fails. Remove the repository from all projects and add it
  again. When the remote of a worktree is different, the command fails. Set the remote back, and the next command reads
  it again.
- The files of the worktrees on the same host (`file list`, `file read`, and `file search`). A host cannot use the files
  of the Mac or of another host with these commands.
- The chats of the plans (`chat get`) and the agent reviews of the pull requests (`review get`).
- The full JSON of each automation (`automation get`). This includes a token that you typed directly into a web
  address or a header of an automation. The host gets `•••` for the value of each secret.

The root user of the host can read these files too. Connect only a host that you trust with this data. Settings ›
Hosts shows this notice too. With **App tools** off, each app tool and each command of the host fail with a message
that tells the agent to ask you.

Do not type a token directly into an automation. Use a secret, for example `{{secret.CI_TOKEN}}` (see
[automations.md](automations.md)). When the host saves an automation with `•••` as the value of a secret, the secret
keeps its saved value only when the actions of the automation did not change. Else the save fails, and you must
change the automation on the Mac.

When a host saves an automation, the dialog shows the trigger, the repositories, and each action: the start of each
prompt and the address of each HTTP request.

`automation create` from a host asks you before ShipWarden starts the agent on the Mac that writes the automation, also
with `--draft`. The agent gets the description of the host in its prompt.

`automation run` from a host asks you at each call. The actions run in the app on the Mac.

Automations and factories can use repositories on hosts. See
[Repositories on SSH hosts](automations.md#repositories-on-ssh-hosts). In a request from a host, an absolute path of a
repository is a path on that host, also in the JSON of `automation save`. A project must have that repository, else the
save fails. A path that the saved automation has already does not change.

"Send to agent" for a failed check compares the "origin" remote on the host with the repository that ShipWarden saved.
When they are different, an agent on the host gets no data of the check, and ShipWarden shows the reason.

## Limits

- **No definitions outside the worktree.** Go to definition works only for the files of the worktrees on the host. See
  [Language servers](#language-servers).
- **No Finder and no external editor** for a file on a host. You also cannot drop files from the Finder into the Files
  tab. Use `scp`, or put the file in the repository.
- **A large repository** can reach the inotify limit of the host. See [The inotify limit](#the-inotify-limit).
- **No commit graph and no branches buttons** for a remote repository.
- **No new checkpoints.** The Checkpoints tab works, but an agent turn on a host does not save a checkpoint yet.
- **An offline host** keeps the last changes in the Changes tab and the last folders in the Files tab. The git buttons
  and the file changes are off until the host connects.
- **The ShipWarden tools need the Mac.** An agent on the host continues to work while the Mac is not connected, but
  its MCP tools and the `shipwarden` command fail until the Mac connects again. See
  [When the Mac is not connected](#when-the-mac-is-not-connected).
- **Some pull request features need a clone on the Mac.** The Review view, the review checkouts, and `ask_agent` with a
  repository and no worktree use only the repositories on the Mac.
- **The plan chat** reads only the repositories of the Mac.
- **The browser tools** use the browser of ShipWarden on the Mac. A server that an agent starts on the host listens on
  the host, so `localhost` in the browser of the Mac does not reach it.
- **No attachments in the chat of an agent on the host.** The chat refuses images and documents for an agent on a host.
  The app gives an image through the clipboard of the Mac, and a document as a file on the Mac. The agent on the host
  cannot read them. Put the file in the worktree on the host, and write its path in the prompt.
- **A pinned session of an agent on the host keeps its first name.** For a session of the Mac, Claude Code on the Mac
  reads the transcript and names the pin. ShipWarden does not send the session text of a host to the login of the Mac.
  Rename the pin in Agents › Pinned sessions.
- **No setup or teardown scripts** for remote worktrees.
- **ShipWarden without a window** starts no automation, no queued task, and no phone agent on a host. Quit ShipWarden or
  open its window. See [While ShipWarden is closed](#while-shipwarden-is-closed).
- **An agent that the background helper starts** has no ShipWarden MCP tools.
- **Slack while ShipWarden is closed** uses only the repositories on the Mac.
- **The usage view** shows only the logins of the Mac.
- **Linux hosts only.** macOS and Windows hosts do not work.
- **A Mac that cannot reach GitHub** cannot install the runtime. See [The first runtime download](#the-first-runtime-download).
