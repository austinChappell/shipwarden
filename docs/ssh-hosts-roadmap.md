# Roadmap: remote worktrees on SSH hosts

This document gives the phases of remote worktrees at a high level. The details, decisions, and risks are in
[ssh-hosts-design.md](ssh-hosts-design.md). The user guide is [remote-hosts.md](remote-hosts.md).

## The goal

A repository can live on a Linux machine, for example a mini PC with a fast network link. The agents, git, the
builds, and the tests run on that machine. The ShipWarden app on the Mac shows and controls them through one SSH
connection. The Mac does not need a fast link or a strong CPU.

## Status

| Phase | Name | Status | Size |
|---|---|---|---|
| 1 | Terminal-only remote worktrees | Done (#348 to #357) | L |
| 2 | Git | Done (#363 to #367, and the docs) | L |
| 5 | Agent tools | Done (#369 to #373, and the docs) | M |
| 3 | Files | Done (#382 to #384, and the docs) | M |
| 4 | LSP | Done (#386 to #388) | M |
| 6 | Background work | Done (#389 to #391, and the docs) | M |

Sizes: S is up to 2 days, M is up to 1 week, L is up to 2 weeks.

The order is not the order of the numbers. Phase 5 comes before phases 3 and 4 (see "Why this order").

## The phases

### Phase 1: terminal-only remote worktrees (done)

- Settings › Hosts: add, check, and remove a host.
- A small runtime on the host runs the terminals, the agent hooks, and the worktree service. It needs no Node and no
  root.
- The user adds a folder on the host to a project and creates worktrees on the host.
- Agent tabs and shell tabs run on the host and show their hook states.
- The agents continue to work when the Mac sleeps. The tabs replay their output after a reconnect.

### Phase 2: git (done)

- The Changes tab, diffs, commit, push, and rebase for remote worktrees.
- Branch summaries and checkpoints for remote worktrees.
- The review providers read the remote URL through the host.
- "Clone on host": `git clone` runs on the host, so it uses the network link of the host.

With phase 2, the user can review and ship the work of a remote agent from the app.

Differences from the plan: an agent turn on a host does not make a checkpoint yet. The Review view, `ask_agent` with a
repository, and the PR groups still need a clone on the Mac. The details are in section 11 of the design.

### Phase 5: agent tools (done)

- The ShipWarden MCP tools for agents on the host, through a stdio shim and a relay to the app.
- The `shipwarden` CLI on the host, through the same relay.
- The chat view and the transcript readers for agents on the host.

With phase 5, remote agents can watch their pull requests, report results, and ask other agents. Plans can run steps
on a remote repository.

Differences from the plan: the transcript readers use a small `agentFiles/` group of the runtime, not the `files/` group
of phase 3. An MCP message goes to the app that issued its token, and a CLI request goes to the app that started its
session, else to the newest connected app.
The plan chat, the Review view, and `ask_agent` with only a repository still use the clones on the Mac. The browser
tools cannot reach a server on the host. The details are in section 11 of the design.

### Phase 3: files (done)

- The file explorer, the editor, and the search for remote worktrees.
- File watch on the host.
- Media files (images, PDFs, audio, and video) from the host.
- The `file.*` operations for the CLI and the MCP server, for local and remote worktrees.

With phase 3, the user can read, edit, and search the files of a remote worktree in the app.

Differences from the plan: the host uses one watch for each folder, not a recursive watch. A save on a host checks that
the file did not change after the editor read it. The Finder, the external editors, and a drop from the Finder do not
work for a remote file. The plan chat still reads only the repositories of the Mac. The details are in section 11 of the
design.

### Phase 4: LSP (done)

- Language servers run on the host. The editor talks to them over the SSH link.
- ShipWarden installs the Linux builds of the language servers on the host. The Mac downloads them.
- The language features stop when the link drops, and start again after the reconnect.

With phase 4, the editor of a remote worktree has diagnostics, hover, go to definition, and the other LSP features.

Differences from the plan: the Mac compiles gopls, because it has no release builds. Go to definition does not open a file
outside the worktree. The details are in section 11 of the design.

### Phase 6: background work (done)

- Automations and the task queue for remote worktrees.
- The phone app for remote worktrees. It can start an agent on a host.
- The background helper connects to the hosts too, so this work continues while the app is closed.

With phase 6, the user can quit the app, and the automations, the task queue, and the phone continue to work with the
hosts.

Differences from the plan: only one process has the connections at a time, the app while it is open, else the helper.
While the app runs without a window, the work on a host waits. The MCP tools and the `shipwarden` command on a host still
need the app. Slack in the helper uses only the repositories on the Mac. The details are in section 11 of the design.

## Why this order

- **Phase 2 first.** Without git, the user cannot review or ship the work of a remote agent from the app.
- **Phase 5 before phases 3 and 4.** The usual flow of an agent uses the ShipWarden tools, for example
  `watch_pull_request` and `report_result`. Plans need these tools too. On the host, the agents do most of the edits,
  so the editor and the language servers are less urgent.
- **Phase 6 last.** It needs phases 2 and 5, and it changes the background helper.

## Before phase 2

Test phase 1 on a real host, not only in Docker:

- An Ubuntu Server host with systemd and linger.
- An agent that works for a full night while the Mac sleeps.
- A work network with TLS inspection.

The checklist is in the pull request of phase 1 step 10 (#357).

## Before phase 5

Test phase 2 on a real host:

- A commit and a push from the Changes tab.
- A push that needs a login on the host.
- A large diff while an agent writes output.
- A clone of a large repository on the host.

The checklist is in the pull request of phase 2 step 6.

## Before phase 3

Test phase 5 on a real host:

- An agent on the host that calls `watch_pull_request`.
- A write tool that waits for an approval.
- A link that drops during an approval.
- A plan with a step on the host.

The checklist is in the pull request of phase 5 step 6.

## Before phase 4

Test phase 3 on a real host:

- An edit of a file on a far host.
- A large repository with many folders, also at the inotify limit.
- An image from the host.
- A save while an agent changes the same file.

The checklist is in the pull request of phase 3 step 4.

## Before phase 6

Test phase 4 on a real host:

- Go to definition on a far host.
- A large Rust project.
- A reconnect while a server runs.

The checklist is in the pull request of phase 4 step 3.

## After phase 6

Test phase 6 on a real host:

- An automation on a host while the app is closed.
- A start on a host from the phone.
- A push notification from a remote agent.
- The app and the helper connected to one host at the same time.

The checklist is in the pull request of phase 6 step 4.

## After the phases

These items are not in a phase yet:

- **Work on a host while the app has no window.** The app has the connections then, but the helper runs the automations.
- **The ShipWarden tools while the app is closed.** The helper cannot answer the MCP messages and the CLI requests of the
  agents on a host.
- **macOS hosts**, for example a Mac mini. They need the launchd code and a separate `cli.json` path.
- **The plan chat** with the files of a repository on a host. The chat agent runs on the Mac and reads local folders.
- **Usage of the logins on the host** in the usage view.
- **Port forwarding**, so the browser tools reach a server that an agent starts on the host.
- **Teams.** Each SSH user gets a separate runtime today. A shared server for a team needs more work: a headless core
  outside the page, users, sign-in, approvals for each user, and rules for two people who edit the same plan.
  "Multiple Macs" (open question 9 of the design) is the first part of this question.
