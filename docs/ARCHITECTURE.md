# ShipWarden architecture (draft)

This document is a draft. We change it when we make decisions.

## Decisions

| Date | Decision | Reason |
|---|---|---|
| 2026-11-06 | Use Eclipse Theia. | It gives a full IDE with LSP. |
| 2026-11-07 | Remove Theia. Use Electron, React and our own UI. | Theia looks and works like VS Code. The user wants a UI like Orca, with IDE navigation only in the file explorer and the editor. |
| 2026-11-07 | Use our own LSP bridge, not `monaco.lsp`. | `monaco.lsp` in Monaco 0.57 always sends `rootUri: null`, has no dispose, and selects documents only by language. With two worktrees, both servers would answer for each file. |
| 2026-11-07 | Use `tsc --lsp --stdio` from TypeScript 7 for TypeScript and JavaScript. | TypeScript 7 is native (Go) and has a built-in language server. It needs no Node process and no typescript-language-server. |
| 2026-11-07 | The phone connects to the main process over HTTPS on the local network, with a pinned self-signed certificate. | No server or account is necessary. A pinned certificate protects the token on a shared network, and it does not need a public CA. |
| 2026-11-07 | The Mac sends the terminal screen to the phone as styled text, not the raw output. | A headless xterm.js makes the screen from the same output. The phone needs no terminal emulator, and a dependency (SwiftTerm) is not necessary. |
| 2026-11-07 | Use ghostty-web for terminals and import the user's Ghostty config. | This is Orca's approach (Orca imports the Ghostty config into xterm.js), with Ghostty's own VT parser in place of xterm.js. Supacode embeds the native libghostty, but that needs a Swift app. |
| 2026-11-09 | Show PDF files in the built-in PDF viewer of Chromium, in a frame that loads a `shipwarden-file:` URL. | It needs no dependency. pdfjs-dist adds about 3 MB and a worker. The viewer has search, zoom and page thumbnails. |
| 2026-11-09 | The Review view gets go to definition and a file explorer from a hidden, detached git worktree at the PR head. | A language server needs the files on disk. The GitHub API gives files, but no server can run on them. The worktree uses the existing LspManager, FileExplorer and Monaco. |
| 2026-11-09 | A background helper (a launch agent) can run the phone server while the app is closed. The setting is off by default. | The agents already run in the PTY host. Only the phone server needed the app. The helper is a second entry of the same build, so it needs no other install. |
| 2026-11-09 | "Apply suggestion" changes the file in the local worktree. It does not commit with the GitHub API. | An agent works on the branch in the worktree. A commit on GitHub makes the local branch fall behind, and the next push fails. The user can check, test and commit the change with other changes. |
| 2026-11-10 | The onboarding state is in `settings.json`, and the setup checks reuse the PATH check and the GitHub token order. | All windows see the same state, and a cache clear does not show the welcome page again. One PATH check and one token lookup cannot disagree. See `docs/onboarding-plan.md`. |
| 2026-11-10 | Automations run in the page, while the app is open. Each automation is one JSON file in ~/.shipwarden/automations. | The page owns the agent tabs, the branch summaries and the Dashboard data, so it sees the events and can start agents. One file for each rule makes export, import and hand edits simple. An export has no paths of the Mac. |
| 2026-11-12 | A prompt from a pull request in the Review view goes to the agent of the worktree, and the Review view stays. A drawer at the bottom shows the agent terminal. | The user can read the pull request and type to the agent at the same time. The drawer shows the same terminal as the agent tab. The terminal pool keeps a list of the views of a session. A hidden view does not take the terminal from a visible view, and the terminal goes back to the agent tab when the drawer closes. |
| 2026-11-15 | "Compare agents" makes one worktree for each agent with the same steps as "Start in worktree" (`createTaskWorktree`). The comparisons are in `agent-compare.json`. The compare list counts the changes with `git diff --numstat` from the merge base with the default branch of "origin", plus the untracked files. | One code path makes all task worktrees. The agents commit their work, so the Changes tab (uncommitted changes only) cannot compare the runs. The branch summaries cache gives the CI state, so the list sends no new requests to GitHub. |
| 2026-11-18 | A pinned session is a Claude Code transcript with a name. A resume in another folder copies the transcript into the Claude Code folder of that folder, then runs `claude --resume <id>`. | Claude Code finds a session only in the folder of its working folder. A copy needs no change to Claude Code, and the original transcript stays as it is. |
| 2026-11-19 | When "origin" is a fork on GitHub, the pull requests of its worktrees go to the parent, with "owner:branch" as the head. The choice of the repository is the `gh-resolved` setting of `gh repo set-default` in the git config. To select the parent, ShipWarden adds an "upstream" remote when no remote has the parent. | A fork exists to send pull requests to its parent, so this default needs no setup. gh in the agent terminals reads the same setting, so `gh pr create` and ShipWarden select the same repository. |
| 2026-11-20 | Stacked plan steps restack with `git rebase --onto <new base> <old base>` for regular and squash merges. The old base is the newest of two commits that the branch contains: the parent tip when the step started (`PlanStep.stackBase`) and the head of the merged pull request. The plan runner sees a merge in the cached pull request data and sends no request. ShipWarden does not push a clean rebase without a question. On a conflict, the agent of the worktree resolves, continues, tests, and pushes with `--force-with-lease`. | One code path works for both merge methods. A squash merge has no commit of the parent branch, so a usual rebase replays the parent commits and has conflicts. The cache already has the merged pull requests of the plan page and of the "Remove merged worktrees" sweep, so a new poll is not necessary. The agent push is the same as "Rebase with agent". |
| 2026-11-23 | The `shipwarden` CLI sends one JSON line to a Unix socket of the main process and gets one JSON line back. A token in `~/.shipwarden/cli.json` (mode 0600) guards each request. The commands that act on agent tabs, worktrees, and automations run in the page, as for the automations. | A Unix socket with mode 0600 needs no port and no TLS. The page owns the agent tabs and the automation engine, so the CLI reuses that code. `CliServer` and `CliActions` use no Electron API, so the background helper can run the socket later (plan 2.1). |
| 2026-11-23 | The background helper runs the schedule and CI automations and the task queue while no window is open (setting "Run while ShipWarden is closed", off by default). A lock file in the app data folder (`automation-engine.lock`) lets one process run them at a time. The app has priority: a window asks the helper for the lock with a handover file. The page engine and the helper engine share the decisions in `src/shared/automation-engine.ts`. A run with an action that needs the page waits for the app. | The page engine uses the TanStack Query cache, the task plugins, and the agent tabs, so a full move to Node is a large rewrite. The triggers that need only a timer and the branch summaries cover the "overnight" use. The lock stops two writers of the run file and the queue file. A file lock needs no connection between the processes, and a crash frees it (dead process or old heartbeat). |
| 2026-11-23 | Push notifications go through a small relay (`relay/`, Node, no database). The phone registers its APNs device token with the relay and gets a ticket (the token, encrypted with the secret of the relay) and a push key (an HMAC of the ticket). The phone gives both to its Mac. The Mac signs each push with the push key. The relay makes the notification text from a fixed kind and a worktree name. | Apple sends notifications only from a server with the APNs key of the app. A stateless relay needs no account and no database. The Mac never sees a device token, so it can push only to the phones that gave it a ticket. The relay never sees agent text. |
| 2026-11-23 | The Slack connection uses Socket Mode with the global `WebSocket` of Node and `fetch` for the Web API, without a Slack SDK. It runs in the process that holds the automation lock. The tokens are in the login keychain, written and read with the `security` tool. Only the Slack member IDs on an allow list can start or answer agents. | Socket Mode needs no public address, so it works behind a home router or a company VPN. One lock owner means one connection, so Slack gets each question one time. The helper runs without Electron, so it cannot decrypt `safeStorage` values. An agent can run commands on the Mac, so the default allows nobody. |
| 2026-11-20 | "Rebase onto" runs `git rebase` in the main process (`GitChangesService.rebase`), not in an agent. The status reads the rebase folder of git (`rebase-merge` or `rebase-apply`) on each poll, so a rebase from a terminal shows the same state. The push after a rebase uses `--force-with-lease=<branch>:<commit>` with the commit of the upstream at the start of the rebase. | The user sees each conflict and decides. "Rebase with agent" (Review page) stays for a rebase without the user. A lease from the start of the rebase keeps commits that someone pushed during the rebase, also after a background fetch. |
| 2026-11-23 | Document attachments in the chat view are converted in the main process (`main/documents`). Word, RTF, ODT, and HTML go through `textutil`. A PDF goes through a JXA script with PDFKit (`osascript -l JavaScript`): the text of each page, or PNG images of the first 5 pages when the PDF has no text layer. An .xlsx file goes through a small zip and XML reader with `zlib`. The text goes to a file in `<app data>/attachments`, and the prompt gives the agent its path. | `textutil`, `osascript`, and PDFKit are on each Mac, so the feature needs no native helper, no Swift compiler, and no npm package. A long document in the terminal is slow and fills the prompt of the agent. A file path keeps the prompt short, and the agent reads only what it needs. See `docs/document-attachments.md`. |
| 2026-11-23 | Dictation uses a small Swift helper (`native/dictation`) with `SFSpeechRecognizer`, `requiresOnDeviceRecognition`, and `AVAudioEngine`. The main process reads its JSON lines on stdout and writes `stop` or `cancel` to its stdin. electron-builder builds it with `swiftc` before it packs the app and ships it in `Contents/Resources/native`. The text goes to the chat field, or to the agent terminal as a bracketed paste without Enter. | The Web Speech API of Chromium sends the audio to Google and needs a Google key. A helper process needs no native Node module, and macOS gives its permission requests to the app. Without Enter, the user can check the text before the agent gets it. See `docs/dictation.md`. |
| 2026-11-25 | A project can have a folder without git. `GitWorktreeService.list` gives one worktree for it: the folder itself, with `noGit`. The page hides the git features for it: new worktrees, the commit graph, the branches, and the right panel tabs other than Files and Processes. The file list walks the folder, and the search uses `git grep --no-index`. Both skip `node_modules`. | One worktree lets the terminals, the agents, the file explorer, and the editor work with no other change. Git cannot read a `.gitignore` file outside a repository, so a fixed list of skipped folders keeps the file list short. When the user runs `git init` in the folder, the next list gives the real worktrees. |
| 2026-12-01 | Each action of the CLI and the MCP server is an operation: one spec in `src/shared/ops.ts` and one handler in `src/main/ops`. The CLI makes its commands from the specs, and the MCP server makes its tools from them. Each UI action gets an operation in the same change (see `CLAUDE.md`). An operation uses the same code as the UI: shared pure functions, or the page bridge for page state. | The user wants to do each action of the window from a terminal or an agent. One list keeps the CLI and the MCP server equal, and a test keeps the list, the handlers, and the docs equal. The page owns the plan runner and the agent tabs, so the page bridge keeps one code path, and a plan edit does not overwrite a change of the runner. |
| 2026-12-07 | "Rebase stack" gives each branch to the agent of its step, one at a time, the bottom first. ShipWarden checks the branch before and after the agent with local git, and starts no agent for a branch that is up to date. | The run continues without the user: the agent resolves the conflicts, runs the tests, and pushes. The check after the turn stops the run when the agent did not finish, so the next branch never moves onto a branch that is not pushed. |
| 2026-12-18 | Remote worktrees run on a Linux host over SSH. The app copies a runtime to the host: a pinned Node binary, one bundle (`swr`), and a node-pty addon. CI builds the addon for linux x64 and arm64 with glibc 2.28. The app downloads the package from the GitHub release of its version. The DMG does not contain it. | The host needs no Node, no npm, no compiler, and no root. Most users never add a host, so the packages (about 60 MB) stay out of the DMG. The host downloads nothing, because many build servers cannot reach GitHub. |
| 2026-12-18 | The app uses the system `ssh` with a ControlMaster and `BatchMode=yes`, not an SSH library. JSON-RPC goes on the stdin and stdout of `ssh <host> swr connect`. Nothing listens on a TCP port. A password, a one-time code, or a new host key goes through "Connect in terminal". | `ssh` reads `~/.ssh/config`, `ProxyJump`, the SSH agent, hardware keys, and the known hosts as the user's own `ssh` does. Stdio works when the admin turns off forwarding. One master serves all channels, so a second factor asks one time. |
| 2026-12-18 | A `WorkspaceHost` interface hides the place of a worktree. A remote repository or worktree is the string `sw-ssh://<host id>/<path>`. `Project` gets no new field. | All stores keep their string keys without a migration. A local path never starts with `sw-ssh://`, so `LocalWorkspaceHost` keeps the behavior of today. |
| 2026-12-18 | On the host, a transient systemd user unit keeps the runtime alive, with `setsid` as the fallback. The app shows the `loginctl enable-linger` command. It does not run it. | The agents continue to run when the Mac sleeps. The linger command changes the system state, and on some hosts it needs the password. |
| 2026-12-18 | Agent forwarding is off by default, with a setting for each host. Phase 1 has no "Clone on host": the user adds a folder that exists on the host. A development build installs the package of `dist/host-runtime/`, and `npm run runtime:package -- <x64\|arm64>` makes it in Docker. `npm run runtime:pty` can fill the cache of `pty.node` (`~/.cache/shipwarden/host-runtime/pty/`) first. | Root on the host can use a forwarded agent. A clone flow on the host can come later. Developers need no CI run to test a host. |
| 2026-12-20 | An agent on an SSH host gets the ShipWarden MCP server as a stdio server: `swr mcp` on the host. It sends each message with the token of the session to a relay socket of the daemon (`relay-<buildId>.sock`, mode 0600, in the 0700 socket folder). The daemon sends it as `relay/mcp` through the SSH channel to the app that issued the token (the app that started the agent), and `McpHttpServer.handleRelayed` runs it with the same tools and approvals. | An agent on the host cannot reach `127.0.0.1` of the Mac. A TCP port on the loopback of the host is open to each user of a shared host. All four agents support stdio servers. The app keeps the tools, the tokens, and the approvals in one place. |
| 2026-12-20 | The `shipwarden` command on a host is `swr cli`. The daemon writes `~/.shipwarden/cli.json` on the host with its relay socket and a new token, in the `CliConfig` shape, each time an app connects. The daemon checks the token and sends the request as `relay/cli`. `CliHost.relay` runs it with the handler of a local request. | The CLI code reads the same file and sends the same line, so the CLI has one code path (`src/cli/run.ts`). The token never leaves the host. The `shipwarden` command of a session goes to the app that started the session (`SHIPWARDEN_APP_ID`), else to the newest app. An MCP message goes to the app that issued its token, because only that app knows the token. |
| 2026-12-20 | The daemon answers "ShipWarden is not connected to this host. Try again later." with the code `noWindow` when no app is connected. It gives the same answer when the link drops during a relay request. The app stops a relayed call when its agent goes away or the link drops, also during an approval. | The agent gets a fast and clear error, and the CLI exits with code 4 as for a closed app. A write that the agent saw as failed must not occur later, after a late approval. |
| 2026-12-20 | The transcript readers read the agent files on a host through a small `agentFiles/` group of the runtime, not through the `files/` group of phase 3. The group has stat, read, list, copy, and watch, with an allow list of the agent data folders. A remote transcript is a `sw-ssh://` path. | Phase 5 comes before phase 3. The chat view needs only the transcripts. The allow list keeps the group out of the other files of the host. |
| 2026-12-20 | `ask_agent` to a remote worktree runs the print command on a second `ssh` process on the ControlMaster. The command runs in an interactive login shell of the host, with `timeout` on the host. The plan runner waits while the host of a step is not connected. | The files and the agent login are on the host. A long answer does not block the terminal channel. A step must not fail because the Mac slept. |
| 2026-12-23 | The file watch on an SSH host uses one `fs.watch` for each folder, not the recursive `fs.watch`. It skips `.git`, `node_modules`, and the folders that git ignores, and it uses at most half of the watches of the user. When it cannot get more watches, it polls the open folders without a watch each 2 seconds and sends a warning. | On Linux, the recursive watch of Node 24 throws an uncaught `ENOSPC` error when a new folder comes after the limit. The daemon has the agents of the user and must not stop. |
| 2026-12-23 | A save of a file on an SSH host writes only when the file still has the text that the editor read (`files/saveFile`). Else the editor shows a conflict. A save of a local file has no check. | An agent on the host can change the file while the link is slow or down, so the editor can have old text. Local users see no change in behavior. |
| 2026-12-23 | Only one process keeps the connections to the SSH hosts (`hostOwner`). The app has them while it is connected to the helper socket. Else the background helper has them. The helper waits 30 seconds before it connects. While the app is open, the phone server of the helper gets the sessions on the hosts through the app. | The app answers the MCP messages and the CLI requests of the agents on a host, and the helper cannot. One owner also prevents a prompt that both processes send. The wait prevents two moves of the connections at a restart of the app. |
| 2026-12-23 | An automation run or a queue item on a host that is not connected waits. It does not fail at once. It saves its branch before the start, so the next try uses the worktree that the host made. | A link drops often, for example when the Mac sleeps. Without the saved branch, a new try makes a second worktree and a second agent for the same work. |

## The old name (Yardmaster)

The app was Yardmaster before it was ShipWarden. `main/legacy-migration.ts` copies the old data one time, at the
first start:

- The app data folder (`Application Support/Yardmaster` → `Application Support/ShipWarden`), without caches and sockets.
- `~/.yardmaster/notes` and `~/.yardmaster/plugins` to `~/.shipwarden`. The notes index gets its new name.
- The copy leaves the old folders as they are. The worktrees in `~/.yardmaster/worktrees` stay there, because git keeps their paths.

Other compatibility:

- A PTY host of the old name still runs after the update. The app connects to its socket, so its terminals stay. New terminals use a host of the current build in the new folder.
- The agent hooks read `SHIPWARDEN_*` or `YARDMASTER_*` variables, and send both token headers.
- Setup, teardown and saved scripts get the `SHIPWARDEN_*` and the old `YARDMASTER_*` variables.
- A plugin can have `shipwarden-plugin.json` or the old `yardmaster-plugin.json`.
- The page copies its `yardmaster.*` local storage keys to `shipwarden.*`. Old theme IDs (lantern, junction, nightline, caboose, steel, dusk) convert to the new themes.
- The keychain key of the secrets has the app name, so secrets from Yardmaster (for example a ClickUp token) must be entered again.

## Releases and updates

See [RELEASING.md](RELEASING.md). The Release workflow (`.github/workflows/release.yml`) builds the DMG and the zip,
and publishes a GitHub release with the notes and `shipwarden-update.json`. `UpdateService` (main) reads the latest
release, and `UpdateNotice` (page) shows it. The install replaces the app bundle after the app quits.

**ShipWarden → Check for Updates…** (⇧⌘U) opens Settings › About and checks for a new release. The About section
shows the result.

## Stack

- **Electron 45** with **electron-vite**. ShipWarden is a macOS app first.
- **React 19** for the UI. Plain CSS with color tokens. No UI framework.
- **ghostty-web** for terminals: Ghostty's VT parser, compiled to WebAssembly, with an API like xterm.js.
- **node-pty** for the terminal processes.
- **Vitest** for tests.
- **Monaco** 0.57 for the editor. Since 0.55, Monaco has native LSP support (`monaco.lsp`). We plan to use it and not monaco-languageclient.
- **Lucide** icons, like Orca.

## Processes

```
┌──────────────────────── Renderer (React) ────────────────────────┐
│ Sidebar: repo, worktrees    │ Tabs: agent and shell terminals    │
│                             │ TerminalPool → ghostty-web         │
└──────────────────┬──────────┴────────────────────────────────────┘
                   │ IPC (preload exposes window.shipwarden)
┌──────────────────┴──────── Main process ─────────────────────────┐
│ ProjectStore       projects and their repos (projects.json)      │
│ GitWorktreeService git worktree list/add/remove                  │
│ PtyHostClient      connects to the PTY hosts (Unix sockets)      │
│ Ghostty loader     `ghostty +show-config` or the config files    │
│ FileService        folders, git ls-files, git grep, read/write   │
│ FileWatcher        recursive fs.watch (FSEvents) per worktree    │
│ LspManager         one language server per worktree and language │
│ GitHubService      PRs, reviews, checks, job logs, workflows     │
│ AzureDevOpsService the same for Azure Repos (SourceHosts selects)│
│ TaskHost           task plugin processes (JSON-RPC on stdio)     │
│ ProcessService     processes and ports per worktree, stop        │
└──────────────────┬───────────────────────────────────────────────┘
                   │ JSON-RPC on <app data>/pty-host-v1-<build ID>.sock
┌──────────────────┴──────── PTY host (detached process) ──────────┐
│ TerminalManager    node-pty sessions + output buffers            │
│ HookServer         agent state from the agent hooks (HTTP)       │
└──────────────────┬───────────────────────────────────────────────┘
                   │ the same JSON-RPC socket (a second client)
┌──────────────────┴──── Background helper (launch agent, optional) ┐
│ RemoteServer       the phone server while the app is closed       │
│ HelperServer       JSON-RPC on <app data>/helper-v1.sock          │
└───────────────────────────────────────────────────────────────────┘
```

The main process connects to the helper socket when the helper runs (see "Background helper" below).

### Terminals

- The terminal processes live in the PTY host, a separate process. The app starts it with Electron's Node runtime
  (`ELECTRON_RUN_AS_NODE=1`), detached from the app. The terminals and agents continue to run when the app quits.
  The next app run connects to the same host and shows the sessions again.
- The host stops when no app is connected and no session has a running process (after 10 seconds).
  A new host waits 30 seconds for its first app.
- Each build has its own host and socket (`pty-host-v<N>-<build ID>.sock`). The build ID is a hash of the host script.
  When a socket path in the app data folder is too long for macOS, the sockets go to a folder in the temporary folder.
- New sessions always go to the host of the app's build. The app starts it when it does not run.
- A host of another build is outdated. The app finds it in the socket folder, on the socket from before the per-build
  sockets (`pty-host-v<N>.sock`) and on the Yardmaster sockets.
  - When it has no running sessions, the app stops it.
  - When it has running sessions, it keeps them, and the app shows them with `hostOutdated`. Thus an update does
    not stop running agents. The host gets no new sessions.
  - When its last session ends, the app disconnects. With no app connected, the host stops.
- A terminal of an outdated host shows a bar: some features of the current build do not work in it. Its button stops
  the outdated hosts and their sessions (`shutdownOutdatedHosts`).

### Git changes

- The Changes tab of the right panel shows `git status` of the worktree (`GitChangesService`, main): the staged
  changes, the other changes with the untracked files, and the merge conflicts. `shared/git.ts` reads the
  `--porcelain=v2 -z` output.
- The page reads the status again every 4 seconds while it shows, when a file changes, on focus, and after an action
  (`git-store.ts`). The count shows on the tab.
- Stage is `git add -A`, unstage is `git restore --staged` (`git rm --cached` before the first commit). Commit reads
  the message on stdin (`git commit -F -`), so the hooks of the repository run. Push sets "origin" as the upstream
  when the branch has none.
- Discard is for unstaged changes only, after a confirmation. An untracked file goes to the Trash. A changed file gets
  the version of the index (`git restore --worktree`), and a copy of the working version goes to the Trash first.
  A file with a merge conflict is refused.
- Pull is `git pull --ff-only`. It makes no merge commit. When both sides have new commits, it stops with a message.
- While a worktree shows, the page asks for a background fetch every minute and on focus. The main process fetches
  the remote of the upstream (`git fetch --prune`) at most every 5 minutes for each repository (the worktrees of a
  repository share one fetch). Refresh fetches at once. Git cannot ask for a password, so a fetch that needs one fails
  quietly with a note. New commits show as "↓n" on the Changes tab and as a banner with Pull.
- A click on a file opens a diff tab (`ChangeDiffView`, with `@pierre/diffs`): HEAD and the index for a staged
  change, the index and the working file for an unstaged change.
- The main process runs git only in a worktree of a project, and checks that each path stays in the worktree.
- **Merge conflicts.** A click on a file with a conflict opens the merge (`components/conflict/ConflictView`) in the one
  conflict tab of the worktree (`c:conflict`). `git.conflict` gives the three stages of the index, the working file, and
  the names of the sides. In a rebase, "Current" is the branch that the rebase moves onto, and "Incoming" is the commit
  of the user.
  - The working file is the source of truth. `shared/merge-conflict.ts` reads the markers in it. The conflicts that are
    open have no lines in the result, only a space above the next line. A save puts their markers in the file again.
  - `MergeSession` saves 400 ms after a change with `files.save`, so it never replaces a file that changed on the disk.
    The user then selects a version. Undo and redo also give the state of the conflicts at that version of the text.
  - The scroll of the panes uses pairs of lines (`linePairs`): each conflict, and each run of equal lines between two
    conflicts. In a tab narrower than 960 px, the result is below the two sides.
  - "Mark as resolved" stages the file and opens the next file. A file that a side deleted, a binary file, and a text
    that is not UTF-8 have no lines to merge. The user takes the full file of one side (`git.takeConflictSide`).
  - `git status` adds `merge` with the message of git (`MERGE_MSG`) while a merge is in progress. The Changes tab starts
    with this message, and permits the commit without staged files.
  - The `conflict.*` operations use the same functions, so the CLI and the agents can do each step.
- **Overlap.** `git.worktreeFiles(repo)` returns the changed files of each linked worktree: `git diff --name-only
  --no-renames <base>...<HEAD>` and `git status`. The base is the default branch of "origin", else a local `main` or
  `master`. The committed files stay in a cache by base commit and HEAD, so only `git status` runs again in each
  cycle. With fewer than two linked worktrees, git does not run. `overlap-query.ts` keeps the files in TanStack Query
  (`keyRoots.worktreeFiles`). It loads them each minute while a view shows them, and again after `gitChanged`. The
  Agents view and the Changes tab show a warning chip (`OverlapChip`).
- **Rebase.** "Rebase onto Default Branch…" in the worktree menu and "Rebase onto `<base>`" in the PR panel call
  `git.rebase(worktree, onto?)` (`rebase-actions.ts` in the page). The page refuses staged, unstaged, and conflicted
  files and does not stash them. New files do not count. The main process fetches "origin" and runs `git rebase
  --no-autostash origin/<branch>`. It refuses a branch that only lacks commits of its upstream (Pull is correct
  then). `GIT_EDITOR=true` keeps the commit messages in `git rebase --continue`.
- `git status` adds `rebase` (`RebaseState`) when the git folder has `rebase-merge`, or `rebase-apply/rebasing`
  (`git am` does not count). The state has the branch, the onto commit and a branch at it, the step, and the stopped
  commit (`REBASE_HEAD`). The Changes tab then shows "Rebase in progress" with Abort, Skip, Continue, and "Send to
  agent", and hides the commit box, Pull, and Push.
- "Send to agent" builds the prompt in `shared/rebase-conflict.ts` from `git.rebaseConflict` (the files, and the
  commits of each side since the merge base that change them) and the overlap of the worktree. A prompt template
  with the ID `pr-conflict` replaces the default text. The agent resolves and stages. The user continues in the app.
- ShipWarden never pushes after a rebase without a question. A complete rebase asks "Push with --force-with-lease?".
  A branch that has diverged from its upstream shows the same button in the Changes tab in place of Pull.
- **Stacked plans.** `git.rebase(worktree, onto, oldBases)` runs `git rebase --onto origin/<onto> <fork point>`. The
  fork point is the newest `git merge-base HEAD <commit>` of the old base commits. An unknown commit does not count.
  `PlanRunner.restackMerged` reads `keyRoots.mergedBranches` and the cached pull request details, on each cache update
  of these keys and on the 30-second timer. For a merged step, `restackTargets` gives the steps whose pull request
  targets the merged branch. Each one gets a rebase onto the base of the merged pull request and a base change
  (`changePullRequest` with `kind: 'base'`). `PlanStep.restack` keeps the state ("push", "conflict", or "failed").
  The timer checks the worktree with local git: no rebase and the same commit as the upstream clears the state.

### Chat about a review comment

- A review thread and a pending comment in a pull request diff have a "Chat" button. It opens a chat with the agent
  under the comment. The agent does not change files. "Send to agent" is still the way to give the agent work.
- Each message calls `ask.run` (the same runner as "Ask agent"). In the Review view, the agent runs in the local
  clone or in an empty folder. In a worktree, it runs in the worktree. Print mode keeps no memory, so
  `commentChatPrompt` (`shared/comment-chat.ts`) puts the comment, its lines, the diff of the file, and all earlier
  messages into each prompt.
- `comment-chat-store.ts` keeps the chats in memory for the app session. A chat stays when the diff makes its zone
  again. A thread chat uses the thread ID. A pending comment has no ID, so its chat uses its file and lines.
- The user can open a different page while the agent works. The chat continues, and a notification tells the user about
  the answer (see "Notifications"). The questions of "Ask agent" in a pull request diff do the same
  (`diff-question-store.ts`).
- "Use as reply" puts an answer into the reply box of a thread. "Use as comment" opens the edit box of a pending
  comment with the answer. The user saves the text.

### Agent drafts (commit messages and pull request descriptions)

- A ✨ button sits next to the commit message box, the description of the pull request form, and the description
  editor of the PR tab. A click calls `ask.draft`. The agent of the repository runs in print mode in the worktree
  (the same runner as "Ask agent"). A second click stops it.
- The main process collects the git data (`GitChangesService.commitDraftInput` and `pullRequestDraftInput`), and
  `shared/drafts.ts` writes the prompt. A commit message gets the staged diff and the last 15 commit subjects. An
  amend gets the diff from the parent of HEAD. A pull request gets the commits and the diff since the default branch
  of "origin" (`origin/HEAD`, else `origin/main` or `origin/master`).
- A pull request draft uses the template of the repository when it has one. `PULL_REQUEST_TEMPLATE_PATHS` lists the
  places of GitHub and Azure DevOps. The match ignores case. In a folder of templates, the first Markdown file applies.
  The prompt also has the task link of the worktree, and tells the agent to put it in the place of the template for
  the task (`hasTaskPlace`).
- Without an agent, `fillPullRequestTemplate` (`src/shared/pr-template.ts`) fills a template: the task link goes after
  a task label ("Ticket:") or under a task heading ("Issue"), and the summary goes under the first summary heading
  ("Summary", "What changed", "Solution"). The pull request form starts with it (`git.pullRequestTemplate`), the plan
  runner uses it for the body of each step, and `create_pull_request` uses it when the agent gives no body.
- Settings › Agents has the global settings: Conventional Commits (on by default) and extra instructions for each
  kind. A repository adds its own instructions after the global ones, and it can change the Conventional Commits
  switch (`resolveDraftSettings`).
- The draft replaces the text in the box. When the box has text, the button asks first.

### Worktree processes and ports

- `ProcessService` (main) reads `ps` (PID, parent, CPU, memory, time, command), `lsof -iTCP -sTCP:LISTEN` (ports)
  and `lsof -d cwd` (working folders). It does not read process environments. `shared/processes.ts` groups the result.
- Terminal processes: the child processes of each terminal shell. A session has the PID of its shell. A session of an
  older PTY host has no PID, so its shell (a child of the host) gets its worktree from its working folder.
- Other processes: processes with a working folder in the worktree that no terminal started. Shells are left out, so
  the user's own terminal windows do not show. ShipWarden's own child processes (for example language servers) are left out.
- The Processes tab of the right panel shows them and their ports, and refreshes every 3 seconds. Stop sends SIGTERM to
  the process and its child processes, and SIGKILL after 3 seconds. The main process stops only a PID that the scan
  shows for the worktree.
- A closed terminal tab stops the processes that its shell started (only for sessions with a PID). A removed worktree
  stops its terminals, the processes that they started and the other processes in its folder, before git removes the folder.
- The host writes its log to `<app data>/pty-host.log`.
- **ShipWarden → Quit and Stop All Agents…** (⇧⌥⌘Q) stops all sessions and the host, then quits. It asks first when
  sessions run. A normal Quit (⌘Q) keeps the sessions running.
- The app sends the environment of each new process. The host does not have the login shell PATH of the app.
- Each session keeps its recent output (1 MB) with a sequence number for each chunk.
  A new view shows the replay and then only the live chunks with a larger number. This prevents lost and duplicate output.
- The renderer keeps one Ghostty terminal for each session (`TerminalPool`). A tab switch moves the terminal in the DOM. It does not create a new terminal.
- An agent starts as the shell command: `$SHELL -l -i -c 'claude; exec $SHELL -l'`. When the agent exits, the user gets a shell.
- The main process removes agent session variables (for example `CLAUDE_CODE_CHILD_SESSION`) at start.
  Without this, an agent in a ShipWarden terminal thinks that it is a child session.

### Agent state

- ShipWarden starts Claude Code with `--settings <app data>/claude-hooks.json`. This adds hooks and does not change
  the user's own Claude settings.
- Each hook runs `curl` and sends the hook's JSON to `HookServer` in the PTY host. The agent state stays correct while the app is closed. The server listens on a Unix
  socket next to the host socket (`pty-host-v1-<build>.hook`, mode 0600) and needs a random token. The terminal environment supplies the socket, the token and the
  session ID (`SHIPWARDEN_HOOK_SOCKET`, `SHIPWARDEN_HOOK_TOKEN`, `SHIPWARDEN_SESSION_ID`).
- The hook server must not use TCP, also not on 127.0.0.1. The hook JSON contains the agent's shell commands and file paths. Network security tools
  (for example Bitdefender) read plain HTTP on the loopback interface, and they reported this traffic as command injection and file inclusion attacks.
  Unix socket traffic does not go through the network stack.
- A PTY host of an older build listens on 127.0.0.1 and sets `SHIPWARDEN_HOOK_URL`. The hook command uses that URL when `SHIPWARDEN_HOOK_SOCKET` is not set,
  so the agents of an old host still report their state.
- States: starting → idle (SessionStart) → working (UserPromptSubmit, PreToolUse) → waiting (Notification) → done (Stop) → exited (SessionEnd).
  A Notification with `notification_type: "idle_prompt"` does not change done or idle. Claude Code sends it about
  60 seconds after a turn ends. A SessionEnd with `reason: "clear"` (from /clear) does not change the state.
- Gemini CLI has no `--settings` option. ShipWarden starts it with `GEMINI_CLI_SYSTEM_DEFAULTS_PATH=<app data>/gemini-hooks.json`.
  The system defaults file has the lowest priority, and Gemini CLI adds the hooks of all settings files together. Thus the
  user's `~/.gemini/settings.json` and the project's `.gemini/settings.json` stay the same. ShipWarden copies the values of
  the system defaults file that Gemini CLI uses without ShipWarden into its file (`writeGeminiHookSettings`).
- Gemini CLI states: idle (SessionStart) → working (BeforeAgent, BeforeTool, AfterTool) → waiting (Notification with
  `notification_type: "ToolPermission"`) → done (AfterAgent) → exited (SessionEnd). The hooks have the name
  `shipwarden-agent-state` in `/hooks`. Gemini CLI can remove variables with "TOKEN" in the name from the environment of a
  hook, so each terminal also gets `GEMINI_CLI_SHIPWARDEN_*` copies of the hook variables. Gemini CLI keeps those.
- opencode has no command hooks. ShipWarden writes a plugin to `<app data>/opencode/shipwarden-agent-state.js`
  (`writeOpencodePlugin`) and starts opencode with `OPENCODE_CONFIG_CONTENT={"plugin":["file://<plugin>"]}`. opencode adds
  the plugins of all config files together, so the user's own config stays the same. The plugin runs in the opencode
  process and sends Claude Code event names to the hook server: SessionStart (start), UserPromptSubmit (`chat.message`),
  PreToolUse (`tool.execute.before`, and again after `permission.replied` or `question.replied`), Notification
  (`permission.asked`, `question.asked`) and Stop (`session.status` idle after a prompt). The idle state of a subagent
  session (a session with a `parentID`) does not end the turn. opencode sends no SessionEnd. The process scan shows when it stops.
- The worktree list shows the state of the agent that needs the user most. A macOS notification appears when an agent
  needs input or is done, unless the user looks at that agent.
- Codex gets its hooks with `-c hooks.<event>=[…]` options (`codexHookArgs` in `src/shared/agents.ts`). Each hook runs
  `sh <app data>/codex-hook.sh <event>`, and the script sends the event to the hook server. Codex uses the Claude Code
  event names and fields. ShipWarden listens to SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest
  ("waiting" for a permission), PostToolUse (the user answered), Stop, and Interrupt ("idle"). A PreToolUse of
  `request_user_input` is "waiting" for a question. ShipWarden does not listen to SessionEnd, because Codex also sends it
  after 30 minutes without work.
- Codex runs a hook only after the user trusts the exact hook definition in `/hooks`. Codex shows ShipWarden's hooks
  under "Session flags". The definition contains only the script path and the event, so a change of the script needs no
  new trust. ShipWarden does not use `--dangerously-bypass-hook-trust`, because it also runs the untrusted hooks of the
  user. A Codex agent tab starts without a state, not with "starting". Until the first hook event, it shows "working"
  from its terminal output, as an agent without hooks does.
- Other agents run without hooks and show no detailed state.
- Each terminal gets the hook variables, also a shell tab. A zsh shell gets `ZDOTDIR=<app data>/shell-integration/zsh`.
  That `.zshenv` sets `ZDOTDIR` back to the user's value and reads the user's startup files. Before the first prompt,
  it adds a `claude` function that adds `--settings <hooks file>`, and a `gemini` function that sets
  `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`, and an `opencode` function that sets `OPENCODE_CONFIG_CONTENT` (each only when the user
  did not set the variable), and a `codex` function that adds the `-c` options of `SHIPWARDEN_CODEX_HOOK_ARGS`. Thus
  `claude`, `gemini`, `opencode` or `codex` typed in a shell tab reports its state.
  The shell tab then shows in the Agents view while the agent runs (`runsAgent`).
- A bash shell gets `SHIPWARDEN_BASH_INIT=<app data>/shell-integration/init.bash`, and the terminal manager starts it with
  `--init-file` and that file in place of `-l`. Such a shell is not a login shell, so the file reads `/etc/profile` and the
  first of `~/.bash_profile`, `~/.bash_login` and `~/.profile`, as `bash -l` does. Then it adds the same four functions.
  Other shells start as plain login shells.
- The main process finds agents in shell tabs itself (`ShellAgents`). Each 2 seconds it reads the process table and
  finds `claude`, `codex`, `gemini` and `opencode` processes below the shell of each tab. Only a process in the foreground
  process group of the tab's terminal counts (`pgid` = `tpgid`), so an agent that the user stopped with Ctrl+Z or started
  in the background does not count. The session then gets `agentProgram`.
  Thus Codex before the user trusts its hooks shows too, and the tab leaves the Agents view when the agent process stops. A session of a
  Yardmaster host has no shell PID, so it gets no agent program.
- Each state change carries a message and a time. PreToolUse gives a description of the tool call for people
  (`describeTool`, for example "Editing App.tsx" or "Running npm test"). UserPromptSubmit gives a one-line summary of
  the prompt, which the session keeps.
- The Agents view (the first row of the sidebar, ⌥⌘2) lists the running agents of all projects, grouped by project. A row
  shows the state, the time since the last output, a name (the linked task, else the last prompt, else the branch),
  the activity, the pull request with its CI state, and the repository and branch. A click or Enter switches to the
  agent's project if necessary and opens its tab. The arrow keys, Home and End move between the rows.
- The Agents view also lists the running agent reviews ("PR reviews"), of single pull requests and of PR groups. These
  agents have no terminal, so they are not in the list of agents. `useRunningReviews`
  (`src/renderer/src/github/running-reviews.ts`) joins the two review stores. The sidebar and the PR tab of the right
  panel use the same list, and find the review of a worktree by the web address of its pull request.
- `src/shared/agent-overview.ts` gives the state of a row (`overviewState`). The inputs are the hook state, the CI state
  of the branch's open pull request and the time of the last terminal output:
  - The hook states "waiting", "working" and "starting" stay as they are.
  - "done" becomes "Blocked on CI" while the checks of the pull request run or after they fail. Else it stays "done".
  - "idle" (ready, no prompt) becomes "Needs input", or "Blocked on CI" as above.
  - An agent without hooks (or Codex before its first hook event) is "working" while its terminal sent output in the
    last 10 seconds.
    Else it is "Blocked on CI" as above, or "Quiet".
- `idleReason` in the same file tells why an agent does not work. The state chip shows it as a tooltip, and the phone
  API sends it as `RemoteAgent.reason`. The order of the checks is the same as in `overviewState`:
  - A "waiting" agent gets the reason of its hook notification (`waitKindOf` in `src/shared/agents.ts`):
    "permission_prompt" (Claude Code, opencode), "ToolPermission" (Gemini CLI), and the PermissionRequest hook (Codex)
    give "Waiting for a permission prompt". "elicitation_dialog" (Claude Code) and "question" (opencode) give "The agent is asking a question". Other
    types give "Waiting for your input". The PTY host keeps the value in `TerminalSession.agentWaitFor`.
  - "Blocked on CI" gives "Waiting for CI" or "CI failed. Waiting for your reply".
  - "idle" gives "Waiting for your first prompt", and "done" gives "Waiting for your reply".
  - A stopped terminal process gives "The process stopped", or "The process stopped with an error" for an exit code
    other than 0. A SessionEnd hook while the shell still runs gives "The agent session ended".
  - An agent without hooks and without recent output gives "No recent output. This agent does not report its state".
- The phone server takes the CI state for the reason from the pull requests of the last snapshot.

### Agent stats log

- `StatsRecorder` (`src/main/stats/stats-recorder.ts`) writes one JSON line to `<app data>/agent-stats.jsonl`
  (`StatsStore`) at each agent state change, each merge through `github.merge`, and each new kept run of a comparison.
  The event types are in `src/shared/stats.ts`. Each event has a version (`v`) and a time (`at`).
- A state event has the session ID, the worktree, the repository (`owner/name`), the agent name, the agent program,
  the model (when a hook tells it), the state, the wait kind, the idle reason, the transcript, and the tokens of the
  session up to the event. A tool call that reports "working" again adds no line. The reason has no CI part, because
  the main process does not load the pull requests.
- A merge event has the worktree, the repository, the number, the URL, and the merge method. A compare event has the
  comparison ID, the repository, the task, the kept run, and all runs.
- The writes go in one queue and add to the end of the file. A failed write logs one warning and never throws.
- A start event has the worktree, the repository, the agent name and program, and the task. The renderer sends it
  (`stats.started`) when "Start in worktree", the queue, an automation, or Compare agents makes a task worktree.
- A CI event has the worktree, the repository, the pull request number, the head commit, and the CI state (running,
  failed, or passed). `useStatsCi` sends it (`stats.ci`) from the branch summaries that the renderer has already. The
  renderer and `StatsRecorder` both skip a state that they sent before for the worktree.
- At start, `StatsStore.prune` removes the lines older than 90 days with a temporary file and a rename.
- The Stats view (`src/renderer/src/stats/StatsView.tsx`) reads all events with `stats.events` (local IPC only) and
  computes its numbers with `computeStats` in `src/shared/stats.ts`, for one time range and one grouping:
  - The worktree of a merge comes from the merge event, or from a CI event with the same repository and number. The
    work on a pull request starts after the merge before it in the same worktree.
  - The agent of a merge is the agent of the start event, else the agent of the first state in the worktree. The model
    comes from the states of that agent. A merge without a known worktree counts under "Unknown agent".
  - The time to merge starts at the start event, else at the first state in the worktree.
  - The tokens of a merge are the sum, for each session in the worktree, of its highest count in the work less its
    count before the work.
  - Each state lasts until the next state of its session. The last state lasts until the next merge in its worktree or
    until now. A state counts 12 hours at most, because the log has no line when the app closes. An exited agent
    counts no time. The CI events of the worktree cut each state, and `overviewState` gives "needs input"
    (`waiting`) or "blocked on CI" (`blocked-ci`) for each piece.
  - The first push of a pull request is the head commit of its first CI event. Its result is the first passed or
    failed event of that commit.
  - A value with no data is undefined, and the view shows "No data".
- The CI state comes from `github.branchSummaries` for each repository that has an agent. The view loads it every
  60 seconds while it is open.
- The renderer records the time of the last output of each terminal (`OutputActivity`). It starts when the window
  loads, so after a reload of the window the time is not known until the next output. The row then shows the time of
  the last state change. A redraw of a TUI agent (for example a spinner) also counts as output.
- The header shows the number of agents in each state and the plan usage of Claude and Codex from the status bar.
- Tokens: a row of a Claude Code agent shows the tokens of its session. `useAgentTokens` sends the `agentTranscript` of
  each agent to `automations.countTokens` (the `TokenCounter` of the automations), one time from the start of the
  session and one time from midnight. The count includes the subagents. Input, output, and cache writes count. Cache
  reads do not count (`countedTokens`). The tooltip gives the cache reads. The query reads again at each agent state
  change and each 15 seconds. The counter reads only the new end of a file. When two or more agents use the same
  worktree, the place line also shows the total of the worktree. The header meta shows the tokens of the running
  agents since midnight. Codex, Gemini, and OpenCode write no transcript that ShipWarden reads, so their rows show no
  tokens. A new transcript (for example after `/clear`) starts a new count. ShipWarden shows no cost.
- The project switcher is the header of the repository list, because only the repositories change with the project.
- The worktree list also shows the open PR of each branch and its combined CI state. One GraphQL request for all
  open PRs runs every 60 seconds and when the window gets focus.

### Agent chat

The chat shows an agent tab as messages instead of a terminal. The chat is experimental. The user turns it on in
Settings › Agents ("Show agent tabs as a chat", setting `experimentalAgentChat`). The default is off. While it is off,
each agent tab shows the terminal and has no "Show chat" control. The old key `agentChat` had the default on, so
ShipWarden ignores it.

- **Model and adapters.** `shared/agent-chat-model.ts` has the chat items (user, agent, and tool) and `ChatBuilder`. The
  model does not depend on the agent. One adapter for each transcript format makes the items:
  `agent-chat-claude.ts` reads Claude Code transcripts, and `agent-chat-codex.ts` reads Codex session files.
  `addTranscriptLines(items, lines, format)` (`shared/agent-chat.ts`) selects the adapter. `chatFormatOf` finds the
  format from the file name (`transcriptAgentOf`).
- **Codex.** The adapter reads only the `item_completed` events of the session file: `UserMessage`, `AgentMessage`,
  `CommandExecution`, `FileChange`, `McpToolCall`, `Extension` (web search), and `ImageView`. It ignores the response
  items, the reasoning, and the token counts. Codex writes an item when it is complete, so a tool call shows with its
  result. The "Working" line shows the running tool from the hooks. A command gets its summary from the parts that
  Codex parsed (`parsed_cmd`: read, search, or list files). A prompt keeps its image marks ("[Image #1]"), because
  Codex keeps the images as temporary files that the page cannot show. The subagents of Codex (for example the
  approval reviewer) write their own session files, so their items do not show.
- **Transcript path.** The hooks of Claude Code and Codex send `transcript_path` with each event (see Agent state). A
  Claude Code tab shows the chat from its start. A Codex tab shows the terminal until its first hook event.
- **Reads.** `readTranscript` and `TranscriptWatcher` (main process) accept files in the Claude Code folders and the
  Codex folder (`chatTranscriptRoots`). The pins, the resume, and the transcript search still accept only Claude Code
  transcripts.
- **Watch.** `TranscriptWatcher` watches the folder of the file and, when the file exists, the file itself. Codex keeps
  its session file open. On macOS, a folder watch reports a write to an open file only when the file closes, so
  without the file watch the Codex chat shows nothing new until the turn ends.
- **Prompts.** A prompt from the chat goes to the terminal as a bracketed paste and Enter. An image goes on the clipboard
  first, and Ctrl+V makes the agent read it. Claude Code and Codex both show the "[Image #1]" mark, so the chat knows
  when the agent has the image. The Escape key stops the turn of both agents.
- **Documents.** A dropped or chosen PDF, Word, or spreadsheet file goes to `DocumentConverter` (main process). The
  chat gives the agent the path of the text file in the prompt (`documentPrompt`, `shared/documents.ts`). The page
  images of a PDF without text go to the agent as images. See `docs/document-attachments.md`.

### Pinned sessions

- The user pins a Claude Code session to resume it later, from any project. The pin button is on the row of the agent in
  the Agents view. The context menu of an agent tab also has "Pin session". Only a session with a transcript can be
  pinned, so the agent needs one prompt first. Other agents write no transcript that ShipWarden reads.
- `PinnedSessions` (main) keeps the pins in `<app data>/pinned-sessions.json`. A pin has the session ID (the name of the
  transcript file), the transcript path, the name, the folder, the repository, the branch, and the agent of Settings ›
  Agents. A session has at most one pin.
- A new pin shows the last prompt as its name. Then the agent names the session: Claude Code runs in print mode with
  `--model haiku --no-session-persistence` in an empty temporary folder (`sessionNamePrompt`). The prompt has the first
  user prompt and the newest messages, without the tool calls. A rename of the user while the agent works wins.
- The Agents view lists the pins under "Pinned sessions", in all projects. "Resume" starts the agent in the worktree in
  which the session ran last. "Resume in another worktree…" shows a picker of the worktrees of all projects. When the
  worktree is gone, "Resume in…" shows the picker.
- A resume in another folder copies the transcript to `<Claude data>/projects/<folder name>/<session ID>.jsonl`. The
  folder name is the path with each character that is not a letter or a digit changed to "-" (`claudeProjectFolder`).
  A target transcript that is newer stays. Then a new agent tab runs the command of the agent with
  `--resume <id> --name '<pin name>'`. Claude Code keeps the session ID, and each hook event gives the new transcript
  path, so the pin follows the session (`PinnedSessions.track`).
- When the session runs already in a tab, "Resume" shows that tab. Two agents in one session write to one transcript.
- The main process sends the list after each change (`pins:changed`), and the page puts it into the TanStack Query
  cache (`keyRoots.pins`). The list does not load again.

### Recent sessions

- The Agents view lists the Claude Code sessions of the last 3 days under "Recent sessions", below the pins. A session
  needs no pin to show. The list shows 5 sessions first. "Show all" shows the rest, at most 100.
- `RecentSessions` (main) reads the transcripts in `<Claude data>/projects/*/<session ID>.jsonl` that changed in the
  last 3 days. It reads only the first 128 KB and the last 256 KB of each file, and it keeps the result until the size
  or the time of the file changes. ShipWarden stores no data for the list.
- From the transcript lines it takes the folder (`cwd`), the newest branch (`gitBranch`), the title, and the first typed
  prompt. The name is the `/rename` title, else the title from Claude Code (`ai-title`), else the first prompt.
- Only an interactive session (`"entrypoint": "cli"`) with a typed prompt shows. Print mode runs and SDK runs do not
  show. A resume in another folder makes a copy of the transcript, so the newest copy of a session ID wins.
- The page leaves out a session that has a pin or that runs in ShipWarden now. Those sessions show in their own lists.
- "Resume" and "Resume in another worktree…" work as for a pin, with the same transcript copy
  (`copyTranscriptFor` in `session-resume.ts`). The first Claude Code agent of Settings › Agents runs
  `--resume <id>` without `--name`, so Claude Code keeps its own title. The menu also has "Pin session".
- The page loads the list with TanStack Query (`keyRoots.recentSessions`) each minute while the Agents view shows. A
  resume moves the session to the top of the cache.

### Transcript search

- The Agents view has a search field in its header ("Search transcripts"). While the field has text, the view shows
  the results (`TranscriptSearch.tsx`) in place of the agent lists. Escape clears the field.
- `TranscriptIndex` (main, `transcript-index.ts`) keeps an SQLite FTS5 index in `<app data>/transcript-index.db`. It
  uses the built-in `node:sqlite` module of Node 24 (Electron 45), so the app needs no native dependency. The build
  keeps `node:sqlite` external. The module loads with a dynamic import. When it cannot load, the search shows an error
  and the rest of the app works.
- Tables: `files` has one row for each transcript: the path, the session ID, the byte offset of the read, the size and
  the time of the file at the last complete read, the summary (folder, branch, titles, first prompt), and the model.
  `entries` (FTS5) has one row for each user prompt, agent text, or tool call file path, with the file ID, the kind,
  and the time of the line. Tool output is not in the index. Subagent lines (`isSidechain`) are not in the index.
- `indexTranscriptLines` (`shared/transcript-search.ts`) reads the lines. It keeps at most 8,000 characters of a text.
- Incremental reads: the index reads a transcript from its saved offset, 512 KB at a time, with `readTranscript`. It
  saves the offset after the last complete line. A file that is shorter than the offset was written again, so its rows
  go and the read starts at 0. A file with the same size and time as at its last read is skipped.
- Updates: the agent state hook (`agentState`) and the chat watch (`TranscriptWatcher`) queue the transcript of the
  session. A scan of `<Claude data>/projects/*/<session ID>.jsonl` runs 15 seconds after the start and then every 10
  minutes. It queues the changed transcripts, the newest first, and removes the rows of the transcripts that are gone.
- Off the hot path: the index reads one transcript at a time, writes each part in one transaction, and lets the event
  loop run between parts (`setImmediate`). On a test Mac with 1.3 GB in the Claude Code projects folder (most of it
  tool output), the first build took 2.3 seconds, with an event loop delay of at most 6 ms. A line that is longer than
  one read (512 KB) is skipped. Such a line is almost always tool output.
- Search: the typed words become an FTS5 query. Each word must match, and the last word can be the start of a word.
  The filters are the folders of a repository (the repository and its worktrees), the model, and the time of the
  matching line. The result groups the matches by session ID and shows the newest match first, at most 50 sessions.
  Only interactive sessions show, as in "Recent sessions".
- The page loads the result with TanStack Query (`keyRoots.transcriptSearch`). While the index reads transcripts, the
  result has a progress value, and the page loads it again every 2 seconds. The index is on this Mac, so no request
  goes to a service.
- A result resumes like a recent session (or like its pin, when it has one). A session that runs now opens its tab.

### Projects and repositories

- A project is a named list of repositories. The sidebar shows the repositories of the active project only, so a long
  list of repositories stays short. A repository can be in more than one project.
- The project menu at the top of the sidebar switches, creates, renames and deletes projects. Removing a repository from
  a project or deleting a project never changes files, worktrees or running agents.
- Each repository is a group in the sidebar that collapses. A collapsed group shows its number of worktrees and the
  agent state that needs the user most.
- The saved tabs (`layout-store.ts`) belong to the project. A project without saved tabs uses the tabs of its first
  repository from before projects existed.
- The task source stays a setting of each repository. The Tasks view has a repository picker when the project has more
  than one repository.
- At the first start, the repository from the old `state.json` goes into the project "Default".

### Themes

- `src/shared/themes.ts` has six themes (Lantern, Junction, Nightline, Caboose, Steel, Dusk). Each theme has a light
  and a dark palette. A test checks the contrast of text, muted text and the accent color in each palette.
- Settings → Appearance: the color scheme (System, Light, Dark), one theme for light mode and one for dark mode, and the
  terminal colors. "System" follows macOS through `prefers-color-scheme`.
- Each palette color is a CSS variable (`--bg`, `--text-strong`, …). `useAppearance` sets the variables, the editor
  theme (built from the palette, with light or dark syntax colors) and `nativeTheme.themeSource` in the main process.
- The renderer saves the last palette in local storage and applies it before the first render, so a light theme does not
  start dark for a moment. The main process gives new windows the background of the active palette.
- Terminals keep the Ghostty colors by default. With "Match theme", they use the theme colors. ghostty-web 0.4 keeps the
  default colors from `open()` in its WASM engine, so a color change closes the terminal views and opens new ones. The
  sessions keep running, and the new views get their output from the replay.

### Agent usage in the status bar

- The status bar shows the plan usage of Claude Code and Codex, the same meters that `/usage` shows in the agents.
  A narrow window shows the highest value of each agent. A wide window (CSS container query) shows each limit with its reset time.
- `UsageService` (main process) uses the sign-ins of the agents on this Mac: Claude Code's OAuth token from the login
  keychain (`Claude Code-credentials`) or `~/.claude/.credentials.json`, and the ChatGPT token in `~/.codex/auth.json`.
  A token stays in memory for one request and goes only to the service that issued it. Error messages never contain it.
- Endpoints: `api.anthropic.com/api/oauth/usage` and `chatgpt.com/backend-api/wham/usage`. They use no model tokens.
- Intervals: Claude every 5 minutes, because its endpoint answers 429 to frequent requests. Codex every 2 minutes.
  After a 429, the provider waits for `Retry-After` (or 15 minutes). The refresh button sends at most one request
  each 30 seconds for each provider.
- Each provider has the status "loading" until its first answer. The bar does not show it.
- An agent without a sign-in does not show. After a failure, the bar keeps the last values and shows a warning icon.

### Usage budget

- **Setting.** `settings.usageBudget` (Settings › Agents): `percent` (5 to 100, or null for no budget) and `windows`
  (`'all'` or `'session'` for the 5-hour limit only). The default is no budget.
- **Check.** `budgetBlock` (`src/shared/usage.ts`) is a pure function. It returns the provider and the window that stop
  a new agent, or undefined. A window stops a start when its usage is at or above the budget. Only usage with the
  status "ok" counts, and a window whose reset time passed does not count. While the first usage of the provider loads
  (status "loading"), a set budget waits with "Waiting for usage data", so a full queue cannot start agents before the
  usage is known. No usage data after the first load (signed out, an error, or an agent other than Claude Code and
  Codex) never stops a start. `agentBudgetBlock` maps agent commands to providers.
  `budgetWaitText` writes "Waiting for usage to reset. … It resets at 2:30 PM."
- **Context.** `src/renderer/src/usage-budget.ts` keeps the newest settings and usage. `App` sets them in a layout
  effect, before the effects of the runners. `budgetWait(agentId, repo)` is for the runners. `useBudgetWait` is for
  React views.
- **Start paths.** The budget only stops new agents. Agents that work now continue.
  - Queue: `QueueRunner.canStart` returns the wait text. The item stays queued. The Queue page shows the text above
    "Up next".
  - Plans: `PlanRunner.startStep` keeps the step pending with the wait text in `detail`. The timer tries again every
    30 seconds.
  - Compare agents: the dialog disables Start and shows the wait text. `startCompare` checks again.
  - `startAgent` action: `holdReason` holds the run with the wait text. A budget hold does not fail after 12 hours.
- **Trigger.** `usage.threshold` fires when a window is at or above its `percent`. `usageThresholdEvents` makes one
  event for each window. The key has the reset hour of the window (`usageSlots`), and the hours next to it count as
  the same period. The run store refuses a key that fired, also after a restart, so a window fires one time for each
  reset period. The engine checks each new usage list from the main process. The pause at plan usage does not skip
  these runs.

### Settings

- **ShipWarden → Settings…** (⌘,) or the gear row in the sidebar opens the settings page. Escape closes it.
- The page has a section list at the left (Appearance, Task managers, Agents, Terminal, About, then the repositories
  of the active project) and shows one section.
  It opens on the last section. Each section has titled groups (`SettingsGroup`), and a group card has rows
  (`SettingsRow`) with the label and the description at the left and the control at the right.
- The main process keeps the settings in `<app data>/settings.json` (`SettingsStore`). `normalizeSettings` replaces a
  value with a wrong type with its default.
- Settings > Agents keeps a list of named agents (name and command) and one default agent. Each command runs in the
  login shell, and the page checks that its program is in the login shell PATH. A shell alias is not in the PATH, so
  the page shows a warning, not an error. Older settings with one `agentCommand` become this list.
- Repository settings (the settings button of a repository in the sidebar, or Settings > Repositories): a display name
  (empty means the folder name), a default agent (else the global default) and a color marker. The main process keeps
  them by repository path in `settings.json`. A removed agent goes out of the repository settings.
- ShipWarden adds its hooks only to Claude Code, Codex, Gemini CLI and opencode. Only an agent with hooks starts with the
  state "starting". Codex starts without a state, because its hooks run only after the user trusts them.
  Another agent has no state, and the worktree list shows only that it runs.
- A new installation gets Claude Code, Codex, Gemini CLI and opencode. The page offers a "Built-in" button for each default
  agent that the list does not have, so an older installation can add Gemini CLI or opencode with one click.

### Preview tabs

- The setting `previewTabs` (default on) turns on the preview tab. `useWorkspaceTabs` keeps `previews[worktree]`: the
  key of one file tab (`f:`) or one change tab (`c:<side>:<path>`). It is not in the saved layout.
- `openFile` and `openExtra` take an `OpenMode`. A single click gives `preview`. A double click, Enter and all other
  callers give `keep`. `replaceEntry` (`app/tabs.ts`) puts the new tab at the place of the old preview tab, in the
  list of files, the list of other tabs, and the saved tab order.
- A double click fires two clicks first. The second click finds the tab open, so it only selects it. No timer is
  necessary.
- An edit (dirty file), a split, a double click on the tab and a close end the preview. A dirty preview file is never
  replaced.
- The preview tab is view state, so it has no CLI command and no MCP tool.

### Split view

- A tab can have splits, as in Ghostty: a tree of panes (`shared/panes.ts`). A split shows two parts side by side
  (`row`) or one above the other (`column`) with a ratio. Each pane shows one view: a terminal, a file, a diff or a log.
- `panes[worktree]` is a list of split tabs (`SplitGroups`). A split tab is one entry in the tab strip, at the place of
  its first pane, with the title of its focused pane and the number of panes. A view in no split is a normal tab.
- `activeTabs` stays the active view of each worktree. In a split tab, it is the focused pane. App computes the
  layout of the active tab from both, without the panes of closed views (`pruneGroups`).
- Keys, as in Ghostty (`shortcutAction`): ⌘T a new shell tab, ⌘W close the focused pane (the tab when it has one
  pane; a running agent asks first), ⌘D and ⇧⌘D a new shell pane at the right of or below the focused pane, ⌥⌘ and an
  arrow key move the focus to the pane at that side. ⇧⌘W closes the window. ⌘N opens the New worktree dialog for the repository on the screen: the
  commit graph or the branches page, else the selected worktree, else the first repository. ⇧⌘E moves the focus to the file explorer. It
  shows the right panel and the Files tab when necessary. ⌘B shows or hides the sidebar, and ⇧⌘B moves the focus to
  it. The sidebar shows first when necessary. In the sidebar, Up and Down move between the items, Enter or Space opens
  an item, Left and Right collapse and expand a repository, and ⇧F10 opens the context menu of a worktree.
  ⌘E shows or hides the right panel. A focused terminal takes all keys, so a menu shortcut alone does not work.
  The keys go through two ways: `before-input-event` in the main process (before the page and the menu), and a keydown
  listener of the page in the capture phase. Both send the same action. The File menu lists the keys.
- Tab keys, as in Ghostty: ⌘1 to ⌘8 select that tab of the strip, and ⌘9 selects the last tab. ⇧⌘[ and ⇧⌘] select
  the previous and the next tab. ⌃⇧Tab and ⌃Tab do the same. These keys work only in the worktree view. The tab
  strip is a `tablist`. Left and Right move the focus between the tabs, Home and End go to the first and the last tab,
  and Enter or Space selects the focused tab. ⌃⇧Left and ⌃⇧Right move the focused tab (`shared/tab-order.ts`). The
  new order stays until the app quits. The right panel tabs and the tabs of a pull request in the Review view are
  also tab lists with Left and Right (`renderer/src/tablist.ts`).
- View keys: ⌥⌘1 Dashboard, ⌥⌘2 Agents, ⌥⌘3 Tasks, ⌥⌘4 Review, ⌥⌘5 Pipelines and ⌥⌘6 Notes. Option changes the
  character of the key on macOS, so `shortcutAction` reads the code of the key (`Digit1`). ⌥⌘3 does nothing when the
  project has no repositories, because the sidebar then shows no Tasks item. The Go menu lists the keys.
- ⇧⌘0 moves the focus to the workspace: the focused pane of the worktree view (its terminal, its editor, its browser
  page or its first control), else the main area of the view. ⌘0 stays the key of Actual Size in the View menu.
  Escape in the sidebar also moves the focus to the workspace. Escape in a field or in an open menu of the sidebar
  does not.
- ⇧⌘M in a diff opens the comment box (`isCommentKey`). In the diff of a tab (`DiffView`), the box is for the line of
  the cursor or the selected lines. The comment goes on the last line. The files stream of the Review view has no
  cursor, so ⇧⌘M opens the box at the current search match (⌘F).
- Back and forward (`shared/nav-history.ts`): ⌘[ goes back and ⌘] goes forward, as in a web browser. App adds an
  entry for each change of the view, the worktree or the active tab. A focus change in a split also adds an entry,
  because the tab of the focused pane is the active tab. So ⌘[ also goes back to the last pane. The settings page has
  no entry. A step skips each entry whose worktree or tab closed. The Go menu lists the keys.
- When a terminal process ends (for example after `exit`), its pane closes, and the tab when it was its only pane.
  The app also tells the host to forget the session. An agent tab starts a shell when the agent ends, so it closes
  only when that shell ends.
- Drag a tab onto the content: the tab (with all its panes) joins the split of the active tab at the nearest side,
  and leaves the tab strip. A layer over each pane takes the drag events, so Monaco does not take the drop as text.
- Each pane in a split has buttons: "Move to its own tab" and "Close this pane". The close button of a split tab
  closes all its panes, after a confirmation.
- Only the focused pane gives the keyboard to its terminal (`terminalPool.attach(..., focus)`). Other panes are darker.
- `TerminalView` does not detach when its attach finishes after an unmount. React StrictMode mounts a view again at
  once with the same container, and the late detach removed the terminal from it (a black terminal in development).

### Worktree settings

- Global (Settings › Worktrees, `settings.worktrees`): the folder of new worktrees (`<folder>/<repository>/<branch>`,
  default `~/.shipwarden/worktrees`) and the git-ignored files to copy (on, with `.env` and `.env.*`).
- Repository (`repos[path].worktrees`): its own folder (`<folder>/<branch>`), copy settings ("Global", "Custom" or
  "Off"), a setup script and a teardown script. `resolveWorktreeSettings` joins both.
- Copy: `git ls-files --others --ignored --exclude-standard --directory` in the main worktree. `ignoredUnits` removes
  the folders that git lists only because they contain ignored entries (for example `apps/` next to
  `apps/web/.env.local`). An ignored folder such as `node_modules/` is one entry.
- Two modes (`selectCopyEntries`, gitignore-like patterns from `matchesCopyPattern`): "Matching files" copies the
  entries that match the patterns (default `.env`, `.env.*`). "All except" copies all entries except the exclusions
  (default: `node_modules/`, `dist/`, `build/`, `out/` and other build and cache folders). The settings pages show a preview.
- Setup: the renderer opens a "Setup" terminal tab in the new worktree with `setupCommand` (the variables, then the
  script), so the user sees the output. The agent starts next to it.
- Teardown: the main process runs the script with the login shell (`runScript`, 5 minutes) before `git worktree
  remove`. It first checks for uncommitted changes, because git would refuse the removal after the teardown. A failed
  script stops the removal, and the user can remove the worktree anyway (`skipTeardown`).
- The scripts get `SHIPWARDEN_ROOT_PATH`, `SHIPWARDEN_WORKTREE_PATH`, `SHIPWARDEN_BRANCH` and `SHIPWARDEN_REPO_NAME`.

### Notifications

- Settings › Notifications (`settings.notifications`): on or off, "also when ShipWarden is active", and for each event
  a switch and a macOS sound (`NOTIFICATION_SOUNDS`, from /System/Library/Sounds, or no sound).
- The page asks the main process (`notifications.show`), because only Electron's `Notification` can play a named
  macOS sound. `NotificationService` keeps a reference to each open notification, so its click handler stays. A click
  brings the window to the front and sends `notifications:clicked` with the target (a worktree and an agent tab, or
  the Dashboard). The sound preview uses `afplay`.
- "Agent answered in a diff or a file" (`agentAnswer`): an agent answered a chat about a review comment, or an "Ask
  agent" question in a pull request diff or in the editor, or its run failed. The stores call `reportAgentAnswer`
  (`agent-answers.ts`). No notification shows while the app has the focus and the chat is on the screen
  (`isAnswerOnScreen`), or when the user stops the run. A click opens the file at the line. The target has only the ID.
  The page keeps the place of each ID for the app session.
- "Script finished" (`scriptDone`): a saved script ended or failed (see "Repository scripts"). No notification shows
  while the user looks at its terminal. Only an open app shows it.
- Other events: an agent needs input or finished (not when the user looks at that agent), CI finished (`ciChanges`: the
  checks of a worktree pull request went from waiting to a result, between two loads of the PR summaries), and new
  Dashboard items (`dashboardStore.onNews`: items that no earlier refresh had, without hidden authors and seen
  comments; one notification for each refresh, and none for the first refresh of a project).

### Onboarding

The plan is in `docs/onboarding-plan.md`. Phase 1 adds the state, the setup checks and the Help menu. Phase 2 adds the welcome page. Phase 3 adds the guided tour. Phase 4 adds the empty states. Phase 5 adds the Keyboard Shortcuts page and the checklist. The tips come after the five phases.

- **State.** `settings.onboarding` (`src/shared/onboarding.ts`): `welcome` ('new', 'done' or 'skipped'), `tourSeen`
  (a tour version), `checklist` (the steps that are done) and `checklistClosed`. `normalizeOnboarding` keeps a missing
  state missing. A wrong `welcome` value becomes 'done', so bad data never shows the welcome page to a current user.
- **First state.** After the projects load, `ensureOnboarding` (`src/main/onboarding.ts`) sets the state one time. A user
  with a repository in any project gets 'done'. A user without a repository gets 'new'.
- **Setup checks.** `SetupChecks` (`src/main/setup-checks.ts`) runs the checks only on request (`setup:check`). The pure
  functions in `src/shared/setup-checks.ts` map each raw result to a state (`ok`, `missing`, `warning`, `unknown`), a
  message and a list of fixes. The checks:
  - git and the default agent: `checkCommand` (`src/main/command-check.ts`), the same PATH check as Settings › Agents.
    An agent that is not in the PATH gives a warning, because a shell alias can start it.
  - GitHub: `ReviewProviders.githubTokenSource`. It uses the token order of `GitHubClient` (saved token, then
    `GITHUB_TOKEN`, then `gh auth token`) and does not call the GitHub API. A new user has no GitHub provider, so the
    check uses a client without a saved token. No token gives a warning, because agents work without GitHub.
  - Repository: the number of repositories in the active project.
  - Notifications: `settings.notifications.enabled`. Electron cannot read the macOS permission.
  A check that fails gives 'unknown' and does not stop the other checks.
- **Welcome page.** `WelcomeView` is the view `welcome` of the center area, with the layout of the settings page. The
  sidebar stays, so a fix button can open a settings section, and the close button of the settings page comes back.
  - It opens at the start when `onboarding.welcome` is 'new' (`shouldOpenWelcome`), after the saved view of the
    project. Help › Show Welcome opens it at all times. The saved layout never keeps it (`viewToSave`).
  - The steps: the words of ShipWarden, the tool checks, a repository (add, or clone with `CloneRepoDialog` and
    `projects.pullRepo`), the default agent, the theme and the task trackers, and "Create a worktree and start an
    agent". The theme and the task trackers open in place (`AppearanceSettings` and `TaskManagersSettings` in a
    `<details>` section), so the user does not leave the page. `welcomeStepStates` (`src/shared/welcome.ts`) gives the state of each step.
  - "Skip setup" saves 'skipped'. The start button saves 'done' and opens the New worktree dialog.
  - The check results are in TanStack Query (`useSetupChecks`, key `setup`). They load one time and never on a timer or
    on focus. A fix updates one entry: the repository and notification results come from the page state, a new default
    agent checks the agent again, and a fix that leaves the page (Settings or a web page) checks its check again when
    the page shows again. "Check again" in the tools group runs all checks.
- **Guided tour.** `Tour` (`components/Tour.tsx`) and the pure step model `src/shared/tour.ts` (steps, keys, callout
  place, `shouldOfferTour`). There is no tour library.
  - Each step points at an element with `data-tour="<target>"`, never at a CSS class. The step first opens what it
    needs (`needs`: the sidebar, the worktree view or the right panel). At the end, the tour puts the panels and the
    view back.
  - `calloutPosition` tries the right side, the left side, below and above. When the target is not on the screen or
    the callout does not fit, the callout goes to the center. A spotlight with a large shadow dims the rest.
  - Keys: → and Enter go forward, ← goes back, Escape closes. `useModal` keeps the focus in the callout and gives it
    back at the end. The focus moves to the Next button after the callout has its place, because a hidden element
    cannot take the focus.
  - Finished or closed, the tour saves `onboarding.tourSeen = TOUR_VERSION`. `TourOffer` asks one time ("Take a
    short tour of ShipWarden?") when the welcome page is done or skipped and `tourSeen` is lower than
    `TOUR_VERSION`. So current users get the offer, and new users get it after the welcome page.
- **Empty states.** `EmptyState` (`components/EmptyState.tsx`) gives each empty view an icon, a title, one sentence
  and one action, so all views look the same:
  - Worktree area: no repositories (Add or Clone a repository), no selected worktree (Create a worktree, ⌘N), and a
    worktree without tabs (Start the agent, with a hint for ⌘T and ⌘N).
  - Agents: "Start an agent in a worktree". `startAgentAction` shows the selected worktree, opens the New worktree
    dialog, or adds a repository first.
  - Tasks: no task manager (Open Settings › Task managers).
  - Review and Pipelines: no code review account (Open Settings › Code review). The Dashboard shows the same fix in a
    card at the top, because its task comments work without an account. The hint names `gh auth login`.
  - Pipelines: a repository without workflows gets one sentence about GitHub Actions.
- **Keyboard Shortcuts.** `ShortcutsDialog` (Help › Keyboard Shortcuts) shows `shortcutRows(keymap)` from
  `src/shared/shortcuts.ts`, with the keys of the user (see "Keybindings"). `SHORTCUT_INFO` is a `Record<ShortcutAction, …>`, so a new action does not compile
  without its text. Tests send each listed key through `shortcutAction`, `appKeyAction` and the terminal key
  functions, and check that each menu accelerator is in the list. So the page cannot get out of date.
- **Checklist.** `ChecklistCard` at the top of the Dashboard. `updatedChecklist` (`src/shared/checklist.ts`) marks a
  step done from the state of the app: a repository, a worktree that is not the main worktree, a running agent, the
  Agents view, and a worktree branch with a pull request. A step stays done. The close button saves
  `checklistClosed`. A current user gets `checklistClosed` at the first start, so only new users see the card.
- **Saves.** `saveOnboarding` runs the saves one after the other, and each save reads the newest state first. Two
  changes at the same time (for example "No thanks" and a checklist step) then both stay.
- **Tips.** The tip text and the pure rules are in `src/shared/tips.ts`. The state is in `settings.onboarding`:
  `tipsOff`, `tipsClosed` (the inline tips that the user closed), `recentTips` (the last 9 notice tips), and
  `tipClosedAt` (the time of the last close of the notice). The tips are on by default.
  - `TipNotice` (`components/Tips.tsx`) shows one tip of `NOTICE_TIPS` in the bottom-right corner. It has no "next"
    button. `useTips` (`app/use-tips.ts`) shows a tip at each start of the app. While the app stays open, it shows a new
    tip 12 hours after the user closed the last one (`shouldShowTipNotice`). It checks when the settings load, when
    the window gets the focus, and each 5 minutes. `pickTip` picks a random tip that is not in `recentTips`, so a tip
    does not show again within 10 notices.
    It does not show while the welcome page, the tour, the tour offer, or a dialog shows.
  - The corner notices (the update notice, the result of ⇧⌘U, and the tip) go into one container through `CornerNotice`
    (`components/CornerNotice.tsx`), a portal to `.corner-notices`. They stack in a column. The CSS `order` puts the
    update notice at the bottom and the tip above it.
  - `InlineTip` shows a tip of `INLINE_TIPS` in its view (Dashboard, Agents, Tasks, Review, and Automations). It reads the
    tip state from a small store that App.tsx fills (`useProvideTips`), so the views need no new props. Its close button
    adds its ID to `tipsClosed`.
  - The tip buttons open a view, a settings section, the New worktree dialog, or the Keyboard Shortcuts page
    (`TipAction`).
- **Help menu.** Show Welcome, Take the Tour and Keyboard Shortcuts send `app:help` to the page. ShipWarden on GitHub
  opens the README page.
- **Test data folder.** `SHIPWARDEN_USER_DATA_DIR` calls `app.setPath('userData', …)` before the app reads data. The app
  then does not run the legacy migration and does not connect to the PTY hosts of the old name.

### Pipelines

- The sidebar item "Pipelines" (below "Review") shows the GitHub Actions workflows of one repository. The name is
  neutral, because GitLab and Azure DevOps (planned providers) call these pipelines. The repositories come from the
  GitHub providers of Settings › Code review, the same as the Review view.
- Columns: the workflows (with a run button when the workflow has a `workflow_dispatch` trigger), the newest 40 runs
  (of all workflows or one), and the selected run: its actions, its jobs (latest attempt) and the log of a job.
- Run dialog: a branch (from `/branches`, the default branch first) and the inputs of the trigger. GitHub has no API
  for the inputs, so `parseWorkflowFile` reads the workflow YAML (js-yaml) of the chosen branch.
  `dispatchInputs` uses the defaults and refuses an empty required input.
- Actions: cancel a run that waits or runs, re-run failed jobs, re-run all jobs, open on GitHub. Each asks first.
- The runs refresh every 8 seconds while a run waits or runs, else every minute.

### Prompt templates

The user guide and the file format are in [prompt-templates.md](prompt-templates.md).

- **Files.** `PromptStore` (`src/main/prompts/prompt-store.ts`) keeps one JSON file for each template in
  `~/.shipwarden/prompts`, and watches the folder (`prompts:changed`), the same as `AutomationStore`.
  `normalizePromptTemplate` (`src/shared/prompt-templates.ts`) checks a file.
- **Variables.** `promptValues` makes a manual worktree event (`manualWorktreeEvent`) and reads its values with
  `eventVariables`, so the values are the same as in a manual automation. It adds `file`. `missingVariables` lists the
  variables without a value. The page asks for them in `PromptFillDialog`.
- **Insert.** `runPromptTemplate` (`src/renderer/src/prompts/prompt-runner.ts`) writes the text as a bracketed paste.
  It presses Enter only for a template with `send`, or after "Send" in the dialog. App.tsx gives the target resolver:
  the focused terminal, else an agent in a pane of the active tab, else an agent of the worktree. The branch summary
  comes from the TanStack Query cache, so an insert sends no request.
- **Shortcuts.** `usePromptShortcuts` reads the keys in the capture phase of the page. `shortcutConflict` rejects the
  keys of `allShortcuts`, `shortcutAction`, `appKeyAction`, a few macOS keys, the text keybinds of the terminal config,
  and the other templates. So the main process never takes a template key.

### Keybindings

The user guide and the file format are in [keybindings.md](keybindings.md).

- **Chords.** `src/shared/key-chords.ts` reads and writes a key combination in two forms: the UI form ("⇧⌘P") and the
  Electron accelerator form ("CmdOrCtrl+Shift+P"). The file uses the accelerator form. `keyNamesOf` gives the key
  names of a key event: the code first (Option and Shift change the character), then the character (other keyboard
  layouts).
- **Commands and keymaps.** `KEY_COMMANDS` (`src/shared/shortcuts.ts`) lists each command that can get a new key, with
  its scope and its default keys from `SHORTCUT_INFO`, `APP_KEY_INFO`, and `OTHER_KEY_INFO`. A `Keymap` has the keys of
  each command and the commands of each key. `shortcutAction`, `appKeyAction`, `isClearKey`, `isCommentKey`, and
  `pullRequestKeyAction` take a keymap (the default keymap when there is none). ⌘Q and ⌘H are fixed.
- **File.** `KeybindingStore` (`src/main/keybindings/keybinding-store.ts`) reads `~/.shipwarden/keybindings.json` at the
  start and watches its folder. `parseKeybindingsFile` (`src/shared/keybindings.ts`) never throws. It keeps the valid
  entries and gives a message for each other entry. `applyKeybindingChanges` writes only the changed commands and keeps
  the other entries of the file. A file that is not valid JSON blocks the changes until the user corrects it or clicks
  "Reset all".
- **Main process.** `before-input-event` and the browser view keys read `keybindings.keymap()`. A new state builds the
  menu again (`menuTemplate(actions, keymap)`) and goes to all pages (`keybindings:changed`).
- **Page.** `startKeybindings` (`src/renderer/src/keyboard/keymap.ts`) loads the state into the TanStack Query cache and
  puts each new state from the main process in the cache. Key handlers outside React read `currentKeymap()`. Components
  use `useKeymap`, `useKeyLabel`, or `useKeyText`. `remapKeyText` replaces the default keys in a help text (tooltips,
  tips, the tour, and the checklist), so these texts keep their default keys in the source.
- **Monaco.** `addKeyedAction` (`src/renderer/src/editor/monaco-keys.ts`) adds an editor action with the keys of the
  keymap, and adds it again after a change.
- **Record mode.** While Settings › Keyboard records a key, `keybindings:record` stops the shortcuts in the main
  process for that page, and `recordingKeys()` stops them in the page. ⌘Q and ⌘H still work.
- **Conflicts.** `findConflicts` and `commandsWithKey` compare the commands that can get the same key event: a global
  command and any other command, or two commands of the same scope. The first command of `KEY_COMMANDS` gets a shared
  key. In Settings › Keyboard, a recorded key of another command asks first, and "Replace" removes it from the other
  command (`assignKey`). `reservedKey` blocks the keys of macOS and the Edit menu, and warns for the find, zoom, and
  terminal keys.

### Automations

The user guide and the file format are in [automations.md](automations.md).

- **Files.** `AutomationStore` (main process) keeps one JSON file for each automation in `~/.shipwarden/automations`,
  and watches the folder (`automations:changed`). `normalizeAutomation` (`src/shared/automations.ts`) checks a file. A
  file that is not valid goes into `problems`. The portable part (the definition) and the local part (the status and
  the binding: repository folders, task connection, collection) are in the same file. `exportAutomation` writes only
  the definition. An import gets a free ID, an empty binding and the status "off".
- **Runs.** `automation-runs.json` in the app data folder keeps the run history (at most 500 runs), the fired event
  keys (45 days), the times of the last schedule runs and the task automations that recorded their first list.
  `claim` records a run only when its key (`<automation>|<event key>`) did not fire before. The check and the write
  are one step, so an event runs one time only, also after a restart.
- **Engine.** `AutomationEngine` (`src/renderer/src/automations/engine.ts`) runs in the page, because the page owns the
  agent tabs. `useAutomationEngine` gives it the state of the app at each render. It makes events from data that the
  app loads already (`src/shared/automation-events.ts`), so a rule adds few requests:
  - `ci.failed` and `pr.merged`: the branch summaries (`ciChanges`, and a pull request that left the open list). The
    summaries of the active project load each minute already. The engine also watches the repositories with an agent
    and the repositories of the rules, only while a pull request rule is on. A pull request that left the list costs one
    `github.status` request, which tells merged from closed.
  - `pr.comment` and `pr.conflict`: the news of each Dashboard refresh (`onDashboardNews`), the same news as the
    notifications. The "origin" remote of each folder comes from the cache (`repoOf`).
  - `agent.done`: the agent hooks.
  - `agent.needsInput`: the agent hooks. `NeedsInputTimers` (`src/shared/automation-events.ts`) starts one wait for
    each agent that goes to "waiting", with one timer for each `idleFor` of the active rules. A different state cancels
    the timers. The event key has the session, the start of the wait, and `idleFor`, so a wait runs one time only.
  - `worktree.overlap`: `git.worktreeFiles` of each watched repository (local git only), in the one-minute cycle of the
    summaries and after `gitChanged`. `findOverlaps` (`src/shared/worktree-overlap.ts`) finds the shared files, and
    `overlapEvents` makes one event for each worktree. The key has a hash of the peers and the files.
  - `task.new`: `tasks/list` of the bound collection every 5 minutes, with the query key of the Tasks view, so the
    view shows the same list. The first list of a new or re-enabled rule only records its tasks (`seed`).
  - `schedule`: a timer every 30 seconds. A time before the start of the app or before the rule was turned on does not run.
- **Run flow.** A matching rule makes a run: a dry run, a skip (the limit for the target, or the plan usage at or
  above `settings.automations.pauseAtUsage`), a pending run ("ask first"), or a run that starts at once. A run with
  `sendToAgent` waits ("held") while the agent works, starts or waits for an answer. The engine tries held runs again
  when an agent becomes done or idle, and every 30 seconds. A held run fails after 12 hours
  (`holdRun`, from `AutomationRun.heldSince`). At start, a run that was
  "running" fails, because the app closed during it.
- **Actions.** The app gives the engine quiet versions of its actions: `promptAgent`, `startTaskQuietly`,
  `startInNewWorktree`, `removeWorktreeQuietly` and `moveTaskToStatus`. They show no dialog and no banner, and they do
  not change the selected worktree. `promptAgent` reads the screen of an agent that the page does not show from the
  main process (`terminals.screenText`, a headless terminal from the replay), so it can wait for a folder trust dialog.
- **Tokens.** `agentStateFromHook` keeps `transcript_path` of the Claude Code and Codex hooks, and the PTY host sends it with each
  agent state (`agentTranscript`). A run that sends a prompt records its turn (`turn`: session, start, end). The engine
  counts the tokens of the turn with `automations.countTokens`, at each tick and at the end of the turn.
  `TokenCounter` (main process) reads only the new end of a transcript, takes one usage for each message ID (Claude
  Code writes one line for each content block), and adds `<session>/subagents/*.jsonl`. It reads only files in
  ~/.claude or `CLAUDE_CONFIG_DIR`, and Codex session files (`rollout-*.jsonl`) in ~/.codex or `CODEX_HOME`. Codex writes
  the total of the session in each `token_count` event, so each larger total is one response with the change
  (`addCodexResponses`). Its input tokens include the cache reads, so the count is input minus cache reads, plus output.
  `transcriptAgentOf` tells the two kinds apart by the file name. Both kinds get the chat. Only a Claude Code transcript
  gets the pins and the resume. `countedTokens` counts input, cache writes and output, not cache reads. "Ask an agent"
  runs use `claude -p --output-format json`. `tokenLimitReached` checks the limit of the automation and the limit of all
  automations (`settings.automations.dailyTokens`) before a run, and before a held run continues.
- **Notifications.** The event "Automations" in Settings › Notifications: a run waits for approval, or a run failed.
  A click opens the Automations view. A `notify` action needs only the main switch.
- **Shared decisions.** `src/shared/automation-engine.ts` has the parts that the page engine and the helper engine
  share: `decideRun` (dry run, skip, pending, or run), `scheduleEvent`, `runHttpAction`, `checksVariable`,
  `describeActions`, and `StopRun`. The queue runners share `observeQueueAgent` (`src/shared/task-queue.ts`).
- **Lock.** `EngineLock` (`src/main/automations/engine-lock.ts`) is a file in the app data folder
  (`automation-engine.lock`): the owner (`app` or `helper`), the process ID, a token, and a heartbeat. `tryAcquire` makes
  the file with the `wx` flag, so only one process gets it. The owner writes a heartbeat every 5 seconds. A lock whose
  process exited, or whose heartbeat is older than 30 seconds, is stale, and another process can take it. The removal of
  a stale lock renames the file first and checks the token, so two processes cannot both take it. `EngineLockKeeper`
  runs the checks. The app wants the lock while a window is open. It writes `automation-engine.lock.handover` when the
  helper holds the lock. The helper sees the request at its next heartbeat, stops its engine (it waits for the actions
  that run), and releases the lock. When the app gets the lock, the main process reads the run file, the queue file,
  and the task links again, and the page loads them again before its engine and its queue runner start
  (`useEngineOwned`). The page engine and the queue runner run only while the app holds the lock.
- **Helper engine.** `HeadlessEngine` (`src/main/automations/headless-engine.ts`) runs in the background helper while it
  holds the lock, when `settings.automations.runWhenClosed` is on. It uses no Electron API and no renderer code.
  - Triggers: `schedule` (a timer every 30 seconds) and `ci.failed` (the branch summaries of `SummaryPoller`). The other
    triggers need the page, the Dashboard data, or the agent hooks, so they do not run while the app is closed.
  - Actions: `startAgent`, `sendToAgent`, `notify` (`osascript`), `http`, `if`, and `stop`. A run with another action,
    or with the `{{task.*}}` variables, gets the status "held" with the text "Waiting for ShipWarden to open." The page
    engine runs it when the app gets the lock (its held runs retry at each tick).
  - Agents: `HelperAgents` (`src/main/helper/headless-agents.ts`) makes the worktree with `GitWorktreeService` and the
    worktree settings, starts the setup script, and starts the agent in the PTY host with the agent hooks. The hooks
    cannot reach the app while it is closed, so the helper sees the state of an agent from its output only
    (`sessionBusy`). For an agent on an SSH host, the runtime of the host keeps the hook state, so the helper sees it.
    The agents of the helper do not get the ShipWarden MCP server. The helper does not answer an agent dialog.
    It cannot change the mode of a running agent.
  - Approvals: a pending run waits. The phone can approve or skip it (see "Mobile").
  - Not in the helper: the usage limits (the helper has no usage data), the usage budget, `pr.merged`, the setting
    "Remove merged worktrees", and the token counts of the turns. The page counts the tokens of a turn later.
- **Poller.** `SummaryPoller` (`src/main/automations/summary-poller.ts`) loads the branch summaries in the helper once a
  minute, only for the repositories with a worktree that a `ci.failed` rule watches, and for the repositories of the
  running queue items in the "pull request" mode. While the app holds the lock, the page polls with TanStack Query and
  the helper does not poll. So only one process polls at a time. The helper uses `GitHubService` with the token of
  `GITHUB_TOKEN` or the GitHub CLI and the trusted certificates of Settings › Network. The saved tokens of
  Settings › Code review use Electron `safeStorage`, so the helper cannot read them. Only GitHub repositories give CI
  events in the helper.

### Task queue

- **Scheduler.** `src/shared/task-queue.ts` has pure functions only, so the unit tests need no Electron. Each function
  takes a `QueueState` and returns a new one: `addToQueue`, `moveInQueue`, `nextStarts`, `markStarting`, `markStarted`,
  `markStartFailed`, `markFinished`, `finishReason`, and `recoverQueue`. The queue is global. Each item keeps its task
  (a copy), its connection, and its repository.
- **Limit.** `nextStarts` returns the queued items that can start now: at most `maxRunning` minus the items that start
  or run. An item that waits after a failed start (`retryAt`) is skipped. A `StartCheck` runs before each start. It
  returns a reason to wait, or undefined. `QueueRunner.canStart` is the one place for it. It checks the usage budget
  (see [Usage budget](#usage-budget)).
- **Finished.** `finishReason` reads an `AgentObservation`: the agent is alive, busy, the time it stopped its work, and a
  pull request on its branch (the branch summaries). With `finishWhen: 'pullRequest'`, a pull request finishes the item.
  With `'idle'`, `idleMinutes` without work finishes it. An agent that exits finishes the item in both modes, after
  `START_GRACE_MS` for a new session.
- **Failures.** A failed start goes to the end of the queue with its error and waits `RETRY_DELAY_MS`. After
  `MAX_START_ATTEMPTS`, the item gets the status "failed". When the worktree is ready and only the agent fails, the
  start throws an `AgentStartError`. The item then keeps the branch, and the next start uses the same worktree.
- **Store.** `QueueStore` (main process) keeps `task-queue.json` in the app data folder (`queue:get`, `queue:save`). The
  page is the only writer while the app holds the automation lock. The background helper writes it while it holds the
  lock. `changeQueue` (`src/renderer/src/queue/queue-queries.ts`) applies a scheduler function to the
  cached state, puts the result in the TanStack Query cache in the same step, and saves it.
- **Runner.** `QueueRunner` (`src/renderer/src/queue/queue-runner.ts`) runs in the page, because the page owns the agent
  tabs. `useQueueRunner` gives it the sessions and the branch summaries at each render, and runs a round every 30
  seconds, at each change of the queue, and 2 seconds after an agent of the queue stops its work. A round finishes the
  items whose agents finished, then starts the next items one after the other with `startTaskQuietly`, the start code
  of "Start in worktree". At the first round after a start of the app, `recoverQueue` puts a start that did not end at
  the end of the queue. Running items stay: their agents keep working in the PTY host.
- **Automations.** The `queueTask` action calls `queueTask` with the task of the event and the name of the automation.
- **Helper.** `HeadlessQueue` (`src/main/queue/headless-queue.ts`) runs the same scheduler in the background helper
  while it holds the automation lock (see [Automations](#automations)). It starts an item with
  `HelperAgents.startTask`: the task branch from the branch template (the `{taskShortDescription}` variable comes from
  the title), the worktree, the task link in `task-links.json`, and the agent with the task prompt. It does not move the
  task to its start status, and it does not check the usage budget.

### Checkpoints

- **Save.** `src/main/git/checkpoints.ts` saves the files of a worktree without a change to the index, the files, or the
  stash list. It copies the real index to a temporary file (`GIT_INDEX_FILE`), runs `git add -A` and `git write-tree` on
  the copy, and makes a commit with `git commit-tree`. The parent is HEAD. The commit message holds the
  `CheckpointMeta` as JSON (worktree, session, turn, kind, time, prompt, agent). The ref is
  `refs/shipwarden/checkpoints/<session>/<turn>`. A checkpoint with the same tree and the same HEAD as the last one of
  its session is skipped. `git stash create` is not used, because one tree with the new files is enough.
- **When.** `CheckpointRecorder` (`src/main/git/checkpoint-recorder.ts`) gets the agent states and the terminal output
  in the main process. A prompt hook (`UserPromptSubmit` or Gemini's `BeforeAgent`) sets `newTurn` on the state change,
  and the recorder saves a "prompt" checkpoint. The hook server answers before the event goes on, so the save never
  delays the agent. An agent tab or a shell tab with an agent program, but without hook states (Codex), gets an "idle"
  checkpoint after 15 seconds without output. The saves of one folder run one after the other, and a failure only logs
  a warning. The app sends `checkpoints:changed` with the folder after each save.
- **Rewind.** `previewRewind` makes a tree of the current files and compares it with the checkpoint tree
  (`git diff-tree`). `rewindToCheckpoint` first saves a "rewind" checkpoint of the current files. It deletes the files
  that are not in the checkpoint, and removes the empty folders. Then it reads the checkpoint tree into a temporary index
  and runs `git checkout-index -f --stdin` for the changed files. With `reset`, it runs `git reset --mixed` to the HEAD of
  the checkpoint. A reset is possible only when HEAD moved forward from that commit.
- **Cleanup.** `GitWorktreeService.remove` deletes the checkpoints of the removed worktree. At start, `pruneCheckpoints`
  deletes, in each project repository, the checkpoints older than 7 days and the checkpoints of a missing folder.
- **Page.** The Checkpoints tab (`src/renderer/src/checkpoints/`) loads `checkpoints:list` with TanStack Query. A
  `checkpoints:changed` event marks only the list of its worktree as stale. `RewindDialog` shows the preview, the reset
  choice, and the "Tell the agent about the rewind" choice (off by default). The main process sends the note to the
  agent terminal as a bracketed paste.

### Operations (CLI and MCP parity)

The CLI commands and the app tools of the MCP server come from one list, so they always match. The rules for a change
are in `CLAUDE.md` ("CLI and MCP parity").

- **Specs.** `OPS` (`src/shared/ops.ts`) has one `OpSpec` for each operation: the name (`plan.step.add`), the title,
  the description, the params (type, required, positional, enum), and the kind (`read`, `write`, or `confirm`). The CLI
  words are the parts of the name. The MCP tool name has `_` in place of `.`. `checkOpInput` checks the input for both,
  and converts the texts of the CLI flags to numbers, booleans, and JSON. `mcp: false` keeps an operation out of the
  MCP tools when an older tool does the same (`status` and `worktree.list`).
- **Runner.** `OpsRunner` (`src/main/ops/ops-runner.ts`) checks the input and calls the handler with an `OpCall`. The
  call selects the current worktree (the worktree of the agent token, else the working folder of the CLI), asks for the
  approval, and sends page requests. `OP_HANDLERS` (`src/main/ops/index.ts`) has the handlers of each area:
  `core-ops.ts` (status, projects, worktrees, agents, and the automation runs), `plan-ops.ts`, `automation-ops.ts`,
  `pr-ops.ts`, and `task-ops.ts`. `OpsService` gives the services. `services.ts` gives the real ones.
- **CLI.** `CliActions` sends each request to the runner. `parseArgs` (`src/cli/args.ts`) makes the commands, the
  flags, and the help from `OPS`. `resolveArgs` (`src/cli/input.ts`) reads `-` (stdin), `@<file>` (JSON values), and
  `--input`. The protocol stays 1: the command of a request is the operation name, and the first CLI commands have the
  same names and values.
- **MCP.** `McpTools.setOps` adds `OP_TOOL_DEFINITIONS` to the tool list. A call goes to the runner with the worktree of
  the token as the caller. The result is `{ message, ...data }` as JSON.
- **Approvals.** A `write` operation uses the gate of the MCP server with the approval ID of the spec (the name, or the
  old ID of a first CLI command, for example `cli_agent_send`). The key is the worktree of the agent, else the target
  of the operation, else the current worktree, else the home folder. A `confirm` operation sends `once: true`, so the
  gate asks at each call and saves nothing. The dialog text comes from `source` (`cli` or `agent`).
- **Page.** Plans, agent stops, worktrees, and automation runs go to the page (`CliPageRequest`). The page applies a
  plan edit with `applyPlanEdit` (`src/shared/plan-edits.ts`) in the queue of plan saves (`updatePlan`), and it calls
  `planRunner` for run, pause, resume, continue, done, and skip. The main process applies the edit to the saved plan
  first, so a wrong edit fails before the approval.
- **Caches.** A review and a merge send `mcp:pullRequestChanged` (`reviewed`, `merged`). A task change sends
  `tasks:taskChanged`. An automation change writes the file, and the folder watch tells the page.
- **Automations from a description.** `draftAutomation` (`src/main/automations/automation-drafter.ts`) runs the agent
  of the repository in print mode in an empty temporary folder. The prompt (`automationDraftPrompt`,
  `src/shared/automation-draft.ts`) has `docs/automations.md` (bundled with `?raw`), the repositories, the task
  managers, and the taken IDs. `normalizeAutomation` checks the answer, and the agent gets the error for one more try.
  The operation `automation.create` and "Describe it…" of the Automations view (`automations:draft`) use it.
- **Tests.** `src/main/ops/ops.test.ts` fails when a spec has no handler, or a handler has no spec.
  `src/shared/ops.test.ts` fails when an operation is not in `docs/cli.md` and `docs/mcp-server.md`.

### MCP server

- **Server.** `src/main/mcp/server.ts` runs the MCP Streamable HTTP transport on 127.0.0.1, at `/mcp`. It takes one
  JSON-RPC message for each POST and answers a request with `application/json`. A notification gets 202. GET and DELETE
  get 405, because the server has no SSE stream and no MCP session. A page of another site (an `Origin` that is not
  local) gets 403. `protocol.ts` handles `initialize` (version negotiation: 2025-11-25, 2025-06-18, and 2025-03-26),
  `ping`, `tools/list`, and `tools/call`. It has no dependency on the MCP SDK.
- **Tokens.** `McpTokens` (`tokens.ts`) makes a random token for each agent tab at `terminals:create`. The token
  identifies the worktree of the tab. `mcp-tokens.json` keeps only the SHA-256 hashes and the port, so the agents in the
  PTY host keep their access after an app restart. `McpHost.issue` selects the config of the agent, and
  `withAgentHooks` (`src/shared/agents.ts`) adds it to the command:
  - Claude Code: a private MCP config file (`<userData>/mcp/<id>.json`, mode 0600) with `--mcp-config`. No
    `--strict-mcp-config`, so the servers of the user stay.
  - Gemini CLI: a private copy of the hook settings file with `mcpServers.shipwarden` (`geminiMcpSettings`). It replaces
    the hook settings file in `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` for that session.
  - Codex: `-c mcp_servers.shipwarden.url=…` and `-c mcp_servers.shipwarden.bearer_token_env_var=…` (`codexMcpArgs`).
  - opencode: `mcp.shipwarden` in `OPENCODE_CONFIG_CONTENT` (`opencodeHookConfig`), with `{env:SHIPWARDEN_MCP_TOKEN}`
    in the header. opencode 2 also gets `--standalone` (`OpencodeVersions` in `src/main/agents/opencode-version.ts`),
    because its shared background service does not read the config of the tab.
  Codex and opencode get no file. `terminals:create` puts the token in `SHIPWARDEN_MCP_TOKEN` of the tab, so the token
  is not in the command line. A token ends when its terminal exits, or after 30 days. The config file goes away with
  the token. No token or a wrong token gets 401.
- **Tools.** `tools.ts` has the tools of the worktree of the agent and uses a `McpToolService` interface. The app tools
  come from the operations (see [Operations](#operations-cli-and-mcp-parity)). `services.ts` gives the real
  services: the phone snapshot (`RemoteSnapshotBuilder`) for `list_worktrees`, `GitChangesService.worktreeFiles` and
  `findOverlaps` for `get_overlaps`, `AskAgentRunner` for `ask_agent`, and the task plugins for `get_task` and
  `set_task_status`. After `set_task_status`, the main process sends `tasks:taskChanged`, and the page patches its
  cached task lists and details (`patchCachedTask`).
- **Pull request tools.** `get_pull_request`, `get_checks`, `create_pull_request`, `update_pull_request`, and
  `reply_to_comment` use the `SourceHost` of the worktree (`ReviewProviders.for`), so they work on all code hosts. After
  a write, the main process sends `mcp:pullRequestChanged` (`AgentPullRequestChange`). The page puts the change into its
  cache with the same patches as the change of the user (`applyAgentPullRequestChange`). `create_pull_request` loads the
  branch status one time and sends it, because the host returns only the number.
- **Watches.** `watch_pull_request` saves a watch (worktree, session, pull request number, and events) in
  `mcp-watches.json` (`McpWatches`). The tool context has the session of the token (`McpTokens.identify`), so the
  messages go to the agent that called the tool. The page gets the watches (`mcp:watches`, `mcp:watchesChanged`). The
  automation engine finds the `ci.failed`, `pr.conflict`, and `pr.comment` events also without an automation while a
  watch needs them, and gives each event to `PullRequestWatcher`. It types `watchMessage` into the session with
  `promptAgent`. A message that does not go through (for example while the agent asks a question) gets 10 tries, one
  each minute. A pull request that leaves the open list ends its watches with a last message. A closed agent tab ends
  its watches (`McpHost.revokeSession`).
- **Browser tools.** `AgentBrowser` (`src/main/browser/agent-browser.ts`) acts on the newest browser tab of the worktree.
  The page sends the worktree of each tab at `browser:create`. Without a tab, `open_page` sends `browser:agentOpen`, and
  the page adds a tab to the worktree without a change of the selected worktree. The page scripts of `read_page`,
  `click`, and `type` are in `src/shared/agent-page.ts`. They give each interactive element a `data-shipwarden-ref`
  attribute, and the ref stays while the page stays. `type` sets the value with the value setter of the prototype and an
  `input` event, so React and other frameworks see it. `screenshot` uses `capturePage` on a tab that showed one time or
  more. A tab that never showed has no size, so it falls back to `BrowserViews.capture` of the address in a hidden window.
- **Approvals.** `McpApprovalGate` (`approvals.ts`) asks the user before the first call of each write tool in a worktree
  (`MCP_WRITE_TOOLS`). It uses the confirm dialog of the page (`ConfirmDialogs`) with an `AbortSignal`. After 2 minutes,
  the signal closes the dialog (`app:confirmCancel`), and the tool call gets an error result. `mcp-approvals.json` keeps
  the allowed tools of each worktree. Settings › Agents lists them and can revoke them (`mcp:approvals`, `mcp:revoke`,
  `mcp:approvalsChanged`).
- **Coordinator runs.** `Coordinators` (`src/main/coordinator/coordinators.ts`) runs `start_worker`, `list_workers`,
  `wait_for_worker`, and `report_result`. A run is a `Plan` with `coordinator` (the worktree, the session, and the
  depth), and each worker is a step with `depth`, `report`, and `noticeKey`. The pure rules (depth, observations, and
  notices) are in `src/shared/coordinator.ts`. `prepare` checks the depth limit (`workerMaxDepth`), the repository, the
  agent, the usage budget, and the queue limit (open workers plus active queue items). `launch` sends `worker.start` to
  the page through `CliPageBridge`. The page makes the worktree, starts the agent, and then sends the prompt. A timer
  (30 seconds) and the terminal `exit` event check the open workers: an exited agent or an agent that waits for 10
  minutes. Each change goes into `plans.json` with `PlanStore.change` and to the page with `plans:changed`. The page
  patches its cache, and `PlanRunner` skips the coordinator runs (`runnablePlans`). Each notice has a key, so it goes
  out one time: to a waiting `wait_for_worker` call, else into the coordinator session with `agent.send`.
- **Setting.** `mcpServer` (default on) starts and stops the server. New agent tabs then get the config or not.
  `workerMaxDepth` (1 to 5, default 2) limits the levels of workers.

### The shipwarden CLI

The user guide is in [cli.md](cli.md).

- **Program.** `src/cli/main.ts` is a fourth entry of the main build (`out/main/cli.js`). `bin/shipwarden` runs it with
  the Electron binary and `ELECTRON_RUN_AS_NODE`, from the app (`Contents/Resources/bin`, an `extraResources` entry) or
  from a development checkout. `parseArgs` (`args.ts`) maps the words to a `CliCommand` and its values. The CLI uses
  no Electron API.
- **Socket.** `CliHost` (`src/main/cli/cli-host.ts`) starts `CliServer` at each app start, on
  `<userData>/cli-v1.sock` (mode 0600), with a new random token. It writes the socket path and the token to
  `~/.shipwarden/cli.json` (mode 0600). A separate data folder keeps the file in that folder.
  `SHIPWARDEN_CLI_CONFIG` selects another file. Each connection carries one request line (`CliRequest`: protocol,
  token, command, values, and the working folder) and one answer line (`CliResponse`). The server checks the token with
  `timingSafeEqual` before all other values. A closed connection aborts the command, for example a wait.
- **Commands.** Each command is an operation (see [Operations](#operations-cli-and-mcp-parity)). `CliActions`
  (`cli-actions.ts`) sends the request to `OpsRunner` with the working folder. The runner resolves the worktree from
  `--worktree` (`findWorktree` of the MCP tools) or from the working folder (`worktreeAt`). It reads the worktrees from
  the phone snapshot, as `list_worktrees` does. `agent wait` and `--wait` poll the terminal sessions each second
  (`waitForAgent`). After a prompt, an idle agent counts as busy until it changes its state, or for 15 seconds.
- **Approvals.** The write commands go through `McpHost.approve`, the same gate and the same `mcp-approvals.json` as
  the MCP write tools. The dialog tells that a command asks, not an agent. The first commands keep their IDs
  (`CLI_WRITE_ACTIONS` in `src/shared/mcp.ts`), so old approvals stay valid.
- **Page.** `CliPageBridge` (`page-bridge.ts`) sends `cli:pageRequest` to the window that had the focus last and waits
  for `cli:pageAnswer`, at most 5 minutes. Without a window, the command fails with exit code 4. `useCliBridge`
  (`src/renderer/src/app/use-cli-bridge.ts`) runs the request with the functions of the UI: `promptAgent` (with
  `newSession` for `agent start`), `prepareWorktree`, `refreshWorktrees`, `removeWorktreeQuietly`, `closeSession`,
  `automationEngine.runNow`, the plan queries (`createPlan`, `updatePlan`, `removePlan`), and `planRunner`. So the
  sidebar, the tabs, and the caches change as for a click.
- **Link.** `CliInstaller` (`cli-install.ts`) adds a symbolic link to the launcher in `/usr/local/bin`, else in
  `~/.local/bin`. It replaces only a link that goes to a `bin/shipwarden` file, and it removes only its own link. The
  page reads the state with `cli:installState` and patches its cache after `cli:install` and `cli:remove`.
- **Helper.** The background helper does not run the socket yet. It runs the automations while the app is closed (plan
  2.1), but the CLI commands use the MCP tools and the page. A `CliHandler` of the helper is a later step.

### Repository scripts

- Each repository can have saved scripts (`repos[path].scripts`: ID, name, command, and `notify: false` for no notification). The ▷ button of the workspace
  header, left of the side panel button, opens their menu (`ScriptsMenu`): run a script, edit or delete it, or add one.
- A script runs in a new terminal tab of the selected worktree, titled with its name, in the login shell, with the
  variables of the setup script (`setupCommand`). After the script, the tab keeps a shell, so the output stays.
- **End of a script.** The shell continues after the script, so the exit of the process does not show the end. With
  `reportsCommandEnd`, the PTY host adds a `printf` after the command (`terminal/command-end.ts`). It prints a private
  OSC sequence with the session ID and the exit code, and terminals ignore it. `CommandEndWatcher` finds it in the
  output and sends `commandEnd` to the app. A script that ends its shell (`exit 1`, `set -e`) reports the exit code of
  the shell.
- **Servers.** A dev server sends nothing while it runs. When the user stops it, no notification shows: after Ctrl+C in
  the tab, after a close of the tab, or after a stop signal (exit code 129, 130, 137, or 143). A server that fails
  alone shows a "failed" notification.
- The operations `script.list`, `script.add`, and `script.update` give the list and the script dialog to the CLI and
  the MCP server.

### Scratch Pad

- The sidebar item "Scratch Pad" (below "Review") opens notes that all projects share, like the scratch files of JetBrains IDEs.
- A note is a file with any extension in `~/.shipwarden/notes`, or in a folder there. Folders are optional, and they
  can be in other folders (up to 10 levels). The user and agents can open the files directly.
- The ID of a note is its path in the notes folder: "todo.md" or "work/2026/plan.md". `NotesService` (main) refuses a
  path part with a leading dot or a backslash, so no path leaves the notes folder.
- Tags are in `.shipwarden-notes.json` in the notes folder, by the path of the note (`normalizeTags`: no "#", no spaces,
  no duplicates). A move or a folder rename moves the tags with the notes.
- The list shows the folders as a tree. A note or a folder moves by drag and drop, and a note also with the folder
  menu in its header. A folder goes to the Trash with all its notes.
  A rename keeps the tags. Delete moves the file to the Trash.
- The editor is Monaco with a `note:` URI, so the language comes from the extension and the language servers of the
  worktrees ignore notes. Changes save 0.5 s after typing stops, with ⌘S, and when the note closes.
- The folder is watched. A change from another app or an agent updates the list, and the open note when it has no
  unsaved changes.

### Network (trusted certificates)

- For a network that inspects TLS traffic (for example a company VPN), Settings › Network has a CA certificates file
  (PEM) and a switch for the macOS keychain. An empty file setting uses `NODE_EXTRA_CA_CERTS` of the login shell
  (`loginShellCaFile`, read with `PATH`). The idea comes from the CA setting of the ClickUp plugin for Orca.
- Chromium (the renderer) uses the macOS keychain already. The settings are for the Node parts and for the in-app browser.
- Main process: `TrustedCertificates.apply` reads the certificates and calls `tls.setDefaultCACertificates` with the
  default certificates plus the extra ones. It runs before the first request (`networkReady`: the GitHub client and the
  usage bar wait for it) and again when the setting changes. New connections use the new certificates.
- Task plugins are other processes. `apply` writes the extra certificates to `trusted-ca.pem` in the user data folder,
  and the task host starts each plugin with `NODE_EXTRA_CA_CERTS` set to it. A change of the setting stops the plugins.
  They start again at the next request.
- A failed fetch shows its cause (`networkErrorDetail`, and `networkDetail` in the plugin SDK). A certificate error
  such as `SELF_SIGNED_CERT_IN_CHAIN` also tells the user to go to Settings › Network. "Test" connects to GitHub and ClickUp.

### Slack

- See [slack.md](slack.md) for the setup, the app manifest, and the security choices.
- `SlackBridge` (`src/main/slack/slack-bridge.ts`) runs in the app and in the background helper. Only the owner of the
  automation lock connects (`setActive` from `EngineLockKeeper.onOwnedChanged` in the app, and from
  `HelperAutomations` in the helper). The app also applies a change of `settings.slack` and of the tokens.
- `SocketModeClient` (`src/main/slack/socket-mode.ts`) calls `apps.connections.open`, opens the WebSocket, and
  acknowledges each envelope ID before it handles the event. It connects again after a close or a "disconnect"
  envelope, with a wait of 1, 2, 4, … seconds (at most 1 minute). A token error stops it.
- `slackAction` (`src/main/slack/slack-messages.ts`) maps an event to an action: a reply in an agent thread (the
  "message" event), a start (the "app_mention" event outside an agent thread), a refusal (a member that is not on the
  allow list), or nothing. Events of other channels, bots, and edits do nothing. The bridge ignores an event ID that it
  saw.
- The question posts after the agent waits for 10 seconds, the same wait as the push notifications. The thread of each
  session is in `slack-threads.json` (the newest 500), so the app and the helper find the same threads.
- A reply with one digit goes to the terminal as a key press. Other text goes as a bracketed paste, then Enter after
  200 ms.
- A start uses `RemoteStarter` (the checks and the usage budget of a phone start). The app starts the agent in the page.
  The helper starts it with `HelperAgents`.
- `SlackApi` (`src/main/slack/slack-api.ts`) waits for `networkReady`, so the requests use the trusted certificates.
  The channel list loads only when the channel picker opens (TanStack Query, 5 minutes).

### In-app browser
- A browser tab is a tab of the worktree ("b:<view ID>"), next to the terminal, file, diff and log tabs. It can go
  into a split. The "+" menu of the tab strip has "Browser". Browser tabs do not stay after a restart.
- `BrowserViews` (main) makes one `WebContentsView` for each browser tab and adds it to the main window. The page
  (`BrowserView`) shows the toolbar and sends the place of its content element in each frame. The view hides when the
  tab does not show, while a dialog or a menu of the page is above it, and while the user drags a tab.
- The views have no preload script, no Node integration, context isolation and the sandbox. They use their own
  session (`persist:shipwarden-browser`), so they do not share cookies or storage with the app. Only http, https
  and `about:blank` load. All permission requests are refused, except the clipboard write.
- A page that opens a new window gets a new browser tab. A "mailto:" link opens the mail app.
- Links: `openLink` (renderer, `links.ts`) opens all links of the app. ⇧⌘-click opens the in-app browser. ⌘-click,
  and a plain click outside the terminal, open the default browser. In the terminal, a plain click does nothing.
  ghostty-web 0.4 does not give the modifier keys to `window.open`, so `TerminalPool` wraps the link providers of
  the terminal. When a program in the terminal uses the mouse, ⌘-click and ⇧⌘-click still open links. The program
  does not get these clicks.
- File links: a click on a file path in the output of a worktree terminal or in the agent chat opens the file in a
  file tab, at the line of the path (":12", ":12:5" or "#L12"). `findFilePaths` (`shared/file-paths.ts`) finds the
  paths, and `file-links.ts` (renderer) checks with `files:info` that the file is in the worktree. The result of a
  check stays valid for a few seconds. A click that ends a text selection does not open the file. The terminal gets its own link provider (`terminal/file-link-provider.ts`).
  The chat reads the text under the pointer with `caretPositionFromPoint`. Opening a tab is view state, so it has no
  operation in `ops.ts`.
- Keys in a page: the workspace keys and the app keys work. ⌘R loads the page again, ⌘L selects the address bar and
  ⌥⌘I opens the developer tools of the page.
- Element picker: the "Pick element" button calls `browser:pickElement`. `BrowserViews.pickElement` runs
  `PICK_SCRIPT` (`shared/element-pick.ts`) in an isolated world (`PICK_WORLD_ID`), so the page cannot see the
  picker. The script shows a box above the element under the pointer. It blocks the press, the release, and the click
  for the page. It resolves with the element data (`describeElement`: a unique selector, the outer HTML up to 6000
  characters, the text, the computed styles that are not defaults, and the box) or with null on Escape. A navigation, a
  closed view, or `browser:cancelPick` also ends the pick. The main process then crops `capturePage` to the visible part
  of the element (`visibleCrop`), writes the PNG to `<tmp>/shipwarden-elements/`, and returns its path and a data URL.
  `ElementPickBar` shows the preview, a note, and the agent list of code notes (`noteTargetOptions`). `elementPrompt`
  makes the prompt, and `sendToAgent` sends it. The prompt names the PNG path. The clipboard is not used, so the user's
  clipboard stays.
- Certificates: Chromium uses the macOS keychain. When Chromium refuses a chain with `ERR_CERT_AUTHORITY_INVALID`,
  `setCertificateVerifyProc` checks the chain again with the extra CA certificates of Settings › Network
  (`verifyWithExtraCas`: the host name, the dates, each signature, and a CA of the setting at the top).
### Screenshots
- `RepoSettings.screenshots` keeps the preview URL, the page paths, the wait, and the width
  (`validateScreenshotSettings` in `shared/screenshots.ts`).
- `BrowserViews.capture` loads a page in a hidden `BrowserWindow` with the browser session, waits, measures the page
  height (at most 8000 px), and calls `capturePage`. The image gets the CSS width of the page.
- `ScreenshotService` (main) captures one side at a time. "branch" records the branch and HEAD of the worktree.
  "base" records the branch and HEAD of the main worktree. It never starts or stops a dev server.
- `ScreenshotStore` keeps `<app data>/screenshots/<repo>/<branch>/screenshots.json` and one PNG for each side and page.
- `SourceHost.postScreenshots` uploads the images and adds one comment with `screenshotCommentMarkdown`. GitHub: a
  commit to `shipwarden-screenshots` with the git data API, with links to the blob at that commit. Azure DevOps: the
  pull request attachments API. GitLab: `POST /projects/:id/uploads`.
- The Screenshots tab (`ScreenshotsPanel`) keeps the state in TanStack Query. A capture writes its result into the
  cache. After a comment, only that pull request loads again.

### Ghostty config import

- If Ghostty is installed, ShipWarden runs `ghostty +show-config`. Ghostty then resolves themes and included files.
- If not, ShipWarden reads the config files directly.
- ShipWarden imports colors, the 16-color palette, the font family and size, the cursor style, and `text:` keybinds (for example `shift+enter=text:\n`).
- ShipWarden includes JetBrains Mono, because that is Ghostty's default font.

### Known problems in ghostty-web 0.4

- An empty `write()` throws "offset is out of bounds". `TerminalPool` skips empty writes.
- ghostty-web frees WASM memory and uses it again without clearing it. With one shared WASM instance, a new terminal
  showed old text and garbled characters of a closed terminal, also at a different width. Spare terminals with a reset
  (`ESC c` and a clear) did not stop it. Probably a clear frees the old pages, and the next output uses them again.
  Now each terminal gets its own Ghostty instance (`loadGhostty`), so a terminal can show only its own memory. The
  instance goes away with the terminal. Upstream issues: coder/ghostty-web#138, #141, #210.
- ghostty-web pastes only text, and it sends nothing for Ctrl+V. `TerminalPool` sends Ctrl+V (`\x16`) for Ctrl+V and
  for a ⌘V with only an image. Claude Code and Codex then read the image from the clipboard.
- ghostty-web keeps the mouse modes of a program (for example `ESC [ ? 1000 h` and `ESC [ ? 1006 h` of lazygit and
  opencode), but it sends no mouse events to the program. A click selects text, and on the alternate screen the wheel
  always sends the up and down arrow keys. `terminal/mouse-reporting.ts` sends the clicks, the drags and the wheel to
  the program in the format that the program asks for (X10, UTF-8, SGR, urxvt or SGR-Pixels), as Ghostty does.
  - A press with Shift or ⌘ stays in the terminal: Shift-drag selects text, and ⌘-click opens a link.
  - While a press goes to the program, the terminal shows the arrow cursor, as Ghostty does. With Shift or ⌘, it
    shows the text cursor, or the hand over a link. The cursor changes on a mouse move and on a key press.
  - When the user scrolled up into the scrollback, the mouse selects text and the wheel scrolls, as before.
  - Without a mouse mode, the wheel sends the arrow keys on the alternate screen only while the alternate scroll mode
    (1007) is on. This mode is on by default.
  - The X10 format gives positions only up to 95, because the PTY gets UTF-8 text. Programs use the SGR format.
  - While a press goes to the program, the canvas has `pointer-events: none`. Thus the listeners of ghostty-web on
    the canvas (selection, links, context menu) do not run, and the events continue through the page: a click in the
    terminal still closes a menu and selects the pane of a split. Only the click stops at the host, because the link
    listener of ghostty-web is on the host.
  - Its listeners must run before the listeners of ghostty-web on the host, so `TerminalPool` adds them before
    `Terminal.open()`. Check lazygit after an update of ghostty-web: a click must not also select text.

### Remote hosts (SSH)

A repository can live on a Linux host that the user reaches with SSH. Phase 1 added the terminals and the worktrees,
phase 2 added git and the checkpoints, phase 5 added the ShipWarden tools and the chat view for the agents on the host,
phase 3 added the files, phase 4 added the language servers, and phase 6 added the automations, the task queue, the
phone, and the connections of the background helper. The user guide is [remote-hosts.md](remote-hosts.md), and the full design is
[ssh-hosts-design.md](ssh-hosts-design.md).

```
┌──────────── Main process (Mac) ─────────────┐          ┌──────────────── Linux host ────────────────┐
│ WorkspaceHostRegistry  resolve(path or URI) │          │ swr connect   bridge: stdio ↔ daemon socket │
│  ├ LocalWorkspaceHost  PtyHostClient + git  │   ssh    │ swr daemon    (systemd user unit or setsid) │
│  └ SshWorkspaceHost    PtyHostClient over ──┼─ stdio ──┼─▶ PtyHostServer + worktrees/*, git/*,      │
│ TerminalRouter         the host of each tab │          │   checkpoints/*, files/* methods            │
│ SshHosts, HostSettings  Settings › Hosts    │          │   TerminalManager, HookServer, git          │
│                                             │          │ ~/.shipwarden/host/  runtime, run/, bulk/   │
└─────────────────────────────────────────────┘          └─────────────────────────────────────────────┘
```

**The runtime** (`src/main/host-runtime/`) is a separate bundle entry. It imports the code of today and runs it on the
host.

- `swr daemon` is the PTY host server (`PtyHostServer`, `TerminalManager`, `HookServer`) with the `worktrees/` methods
  of `GitWorktreeService`, the `git/` methods of `GitChangesService`, the `checkpoints/` functions of `checkpointApi`,
  and the `files/` methods of `FileService`. The allow lists of the methods are in `host-runtime/protocol.ts`. A test
  compares each list with the class. It writes the agent hook files into `~/.shipwarden/host/agents/`. It gives each
  session the environment of the host (`remoteSessionEnv`), not the environment of the Mac.
- `swr connect` copies bytes between its stdin and stdout and the daemon socket. When no daemon listens, it starts one
  (`launch.ts`): a transient systemd user unit when linger is on, else `setsid nohup`.
- The daemon checks a token of `~/.shipwarden/host/token` (mode 0600) in `hello`. The sockets are in a 0700 folder.
- The package is `shipwarden-runtime-<version>-linux-<arch>.tar.gz`: `bin/node`, `bin/swr`, `runtime.js`, node-pty,
  and `manifest.json` with the SHA-256 of each file. `.github/workflows/host-runtime.yml` builds it, and the release
  attaches it. See [RELEASING.md](RELEASING.md).
- The build ID is the SHA-256 of `runtime.js` and `pty.node`. Each build has its own folder and sockets on the host.
  An older daemon keeps its sessions, as an outdated PTY host does on the Mac.

**The app side** (`src/main/hosts/`):

- `HostRuntimeStore` downloads the package of the app version from the GitHub release, through
  `TrustedCertificates`, and keeps it in `<app data>/host-runtime/`. A file with the same name in that folder replaces
  the download.
- `installRuntime` compares the manifest and the hashes on the host, and sends only what is missing through
  `ssh … tar -xzf -`. A rename of the temporary folder makes the install atomic. Old builds go after 14 days.
- `runPreflight` sends one `sh` script and parses its sections: the system, the CPU, glibc, git, curl, logind, linger,
  and the agents. Errors stop the connection. Warnings and notes show in Settings › Hosts.
- `ssh-args.ts` builds the `ssh` options: `ControlMaster=auto`, a short `ControlPath` (12 hex characters of the alias
  hash), `ControlPersist=10m`, `ServerAliveInterval=15`, `BatchMode=yes`, and `ForwardAgent`. `ssh-errors.ts` turns
  the `ssh` errors into a reason and the "Connect in terminal" flag.
- `SshWorkspaceHost` opens the channel (`ssh-channel.ts`), gives the streams to `PtyHostClient`, and changes the paths
  between `sw-ssh://` URIs and paths on the host. It pings each 30 seconds. After a drop, it tries again after 1, 2, 4,
  8, and 16 seconds, then each 30 seconds, and at once after `resume` or a network change (`network-watch.ts`). After a
  reconnect, the replay of each session goes to the page (`terminals:replayed`), with the agent states that the app
  missed.
- `SshHosts` keeps one `SshWorkspaceHost` for each host of `hosts.json`. The background helper uses the same class while the
  app is closed (see [Background helper](#background-helper)). `hostInstaller` is the install function of both. `HostSettings` is the backend of Settings ›
  Hosts. Hosts are a setup screen, so they have no operation.

**`WorkspaceHost`** (`workspace-host.ts`) has these groups:

| Group | Type | Local | SSH host |
|---|---|---|---|
| `terminals` | `HostTerminals` | `PtyHostClient` of the PTY host | `PtyHostClient` over the SSH channel |
| `worktrees` | `Remote<GitWorktreeService>` | `GitWorktreeService`, with `clone` | `worktrees/<method>` |
| `changes` | `Remote<GitChangesService>` | `GitChangesService` | `git/<method>` (`changesProxy`) |
| `checkpoints` | `Remote<CheckpointApi>` | `checkpointApi` (`git/checkpoints.ts`) | `checkpoints/<method>` (`checkpointProxy`) |
| `files` | `Remote<FileService>` with `watch` and `unwatch` | `FileService` and `FileWatcher` | `files/<method>` |
| `lsp` | `LspTransport` | `LocalLspTransport` (`spawn` and stdio) | `lsp/<method>` (`SshLspTransport`) |

`LocalWorkspaceHost` refuses a `sw-ssh://` path before it gets to git or to the disk.
The methods of `git/`, `checkpoints/`, and `files/` answer `{ value }`, or `{ bulk: { id, bytes } }` for a result larger
than 256 KiB. The app reads a bulk file of `~/.shipwarden/host/bulk` with a second `ssh` command (`remoteValue`), so a
large diff does not block terminal output. The limit is 64 MiB. `REMOTE_PROTOCOL` is 2, and the app also finds the
daemons of protocol 1 (`MIN_TERMINAL_PROTOCOL`).

`WorkspaceHostRegistry.resolve`
parses a path with `parseWorkspacePath` (`src/shared/workspace-path.ts`): a local path goes to `LocalWorkspaceHost`
with the services of today, and a `sw-ssh://<host id>/<path>` URI goes to its `SshWorkspaceHost`. `TerminalRouter`
knows the host of each session ID. `uriWorktrees` wraps the worktree methods, so the page and the stores keep one key
for each repository and worktree.

- `chat.send` refuses a plan whose repositories are all remote before the approval. The error is "Not available for
  remote worktrees yet".
- The code host services read the branch and the remote URL of a worktree with `hostGit` (`src/main/git/repo-git.ts`):
  `git/repoCommand` on the host, with an allow list of commands. The GitHub API calls stay on the Mac.
- The git IPC handlers, the checkpoint IPC, the checkpoint cleanup, the draft prompts, and the overlap check call
  `hosts.resolve(path).host.changes` or `.checkpoints`. The `CheckpointRecorder` reads only the local sessions, so an
  agent turn on a host makes no checkpoint yet.
- Git on a host runs without a terminal. `withHostGitLogin` (`src/main/git/host-git-login.ts`) adds the fix to a login
  error of push, pull, fetch, or rebase on a host. With agent forwarding on, the app sends its agent key in `hello`,
  and the daemon runs the requests of that connection with `SSH_AUTH_SOCK` set to the agent link (`gitAgentSocket`).
- `discard` on a host moves the files to `~/.shipwarden/host/trash`. The daemon removes them after 7 days.
- The `files` group (phase 3) runs the same `FileService` on the host. The allow list is `FILE_METHODS`. Each call has an
  absolute root. The host does not run `readExternal` and `copyIn`. A deleted file goes to the trash of `discard`. The
  group is not the `agentFiles/` group, which reads only the data folders of the agents.
  - **Path check.** The `confined` `FileService` checks the real path of each file (`resolveRealInside`), so a call cannot
    leave the root or use its `.git` folder, also through a symbolic link. `confined` is off by default. A `FileService`
    for a host must set it. The `file.*` operations also use a `confined` service for local worktrees. The editor of a
    local worktree does not, so the user can open a link to a file outside the worktree.
  - **Watch.** `files/watch` starts a `FileWatchService` watch (`host-runtime/file-watch.ts`), and the app gets
    `files/changed` notifications. `SshWorkspaceHost` sends them to the page on `files:changed` with the `sw-ssh://` root.
    The first watch of a root ends with an event with `full`. After a reconnect, it watches the roots again and sends an
    event with `full`. When the watch cannot get more inotify watches, the event has a `warning`, and the Files tab shows
    it.
  - **Cache.** `renderer/src/files/file-queries.ts` keeps the folders and the file information of a remote worktree in
    the TanStack Query cache. An event reads only the folders that changed and patches the cache.
  - **Save.** `DocumentStore` saves a remote file with `files/saveFile` and the hash of the text that it read. A conflict
    shows in `SaveConflictBanner`. While the host is not connected, ShipWarden does not save.
  - **Media.** The `shipwarden-file:` handler reads a remote file in parts with `files/readRange`.
  - **Operations.** `file.*` (`src/main/ops/file-ops.ts`) uses the same group, for local and remote worktrees. A request
    from an SSH host can use only the worktrees of that host.
- `project.repo.clone` with a host calls `cloneRepoOnHost` (`src/main/repo-clone.ts`). It runs
  `worktrees.clone` on the host and returns a `sw-ssh://` URI. The clone runs in the main process, not through the page
  bridge, because a clone can take longer than the 5-minute limit of the bridge.
- `checkRemoteAgent` refuses an agent when the host is not connected, or when the last check did not find the agent.
- A remote session gets the hook files of the host (`remoteSessionCommand`), the stdio MCP server, and the folder of
  the `shipwarden` script at the start of its `PATH`. The process list, the stale shell closer, and the checkpoint
  recorder use only the local sessions.
- Tests: unit tests next to the code, and `npm run test:remote` against a Docker sshd host (`test/remote-host/`), with
  and without systemd.

**The relay (phase 5)** carries the MCP messages and the CLI requests of the agents on a host to the app. Nothing listens
on a TCP port.

```
┌──────────────── Linux host ─────────────────┐          ┌──────────── Main process (Mac) ──────────────┐
│ agent ─ stdio ─▶ swr mcp ──┐                │          │ SshWorkspaceHost                             │
│ shipwarden ─▶ swr cli ─────┤ one JSON line  │          │  ├ relay/mcp ─▶ McpHost.relay                │
│                            ▼                │   ssh    │  │             └ McpHttpServer.handleRelayed │
│ swr daemon: RelayServer (relay-<id>.sock) ──┼─ stdio ──┼─▶└ relay/cli ─▶ CliHost.relay ─▶ OpsRunner   │
│   token check, cancel, "not connected"      │          │                                              │
└─────────────────────────────────────────────┘          └──────────────────────────────────────────────┘
```

- `RelayServer` (`src/main/host-runtime/relay.ts`) reads one JSON request line on each connection and writes one answer
  line, as `CliServer` does. A line with `relay: "mcp"` goes as `relay/mcp` to the app that issued its token
  (`mcpFiles.appOf`). A token without a record goes to the newest connected app. Each other line is a `CliRequest`. The
  daemon checks its token and sends it without the token as `relay/cli` to the app of `SHIPWARDEN_APP_ID`, which the
  daemon sets in each session that an app starts. Without it, or when that app is not connected, the request goes to the
  newest connected app. When the agent closes the connection, the daemon cancels the request in the app. Without an app,
  or when the link drops, the answer is the `noWindow` error `RELAY_NOT_CONNECTED`.
- `swr mcp` (`mcp-shim.ts`) is the stdio MCP server. It sends each message with `SHIPWARDEN_MCP_TOKEN` on its own
  connection, so a long tool call does not block the other calls.
- Before an agent starts, the app gets a token from `McpTokens.issueStdio` and calls `mcp/writeConfig` of the runtime
  (`mcp-config.ts`). Claude Code and Gemini CLI get a 0600 file in `~/.shipwarden/host/mcp`. Codex and opencode get the
  token from the environment of the session. `mcp/removeConfig` runs when the agent exits. The worktree of the token is
  the `sw-ssh://` worktree path, so the tools and the approvals use the remote key.
- `HostCliConfig` (`cli-config.ts`) writes `~/.shipwarden/cli.json` and `~/.shipwarden/host/bin/shipwarden` on the
  host. `SshWorkspaceHost` changes the `cwd` of a relayed CLI request to a `sw-ssh://` path (`relayedCliRequest`).
- The outdated daemons answer the relay too (`outdated-daemon.ts`), so the agents of an older build keep their tools
  while the app connects to them.
- The transcript readers use the `agentFiles/` group (`host-runtime/agent-files.ts`). `agentFileHostsOf`
  (`src/main/agents/agent-files.ts`) sends a `sw-ssh://` transcript to its host. The chat reader, the chat watcher, the
  token counter, the stats, the search index, and the pinned and recent sessions use it. A watch goes again to the
  daemon after a reconnect.
- `WorkspaceHost.ask` runs `ask_agent` and `ask.run` on the host of the target worktree (`hostAsk` in
  `ssh-workspace-host.ts`).
- The automation engine and the task queue use the repositories on hosts, in the app and in the helper. Both use
  `hostWaits` (`src/shared/host-wait.ts`): a run becomes "held" and a queue item stays "queued" while the host is not
  connected. Before a start on a host, `checkNewBranch` refuses a branch that has a worktree, and then the
  run or the item saves `startBranch`. After a drop of the link, the next try
  finds the worktree of that branch. `HostSettle.releases` gives the place of a running queue item to other tasks after its
  host is away for `HOST_PLACE_MS`. While the app is open without a window, it has the hosts, and the helper has the
  automation lock. The runs on hosts then wait with their own reason (`HostLink.appWithoutWindow`). When
  `connectHosts` is off, the reason is `HostLink.notPermitted`. These two waits have no time limit
  (`isHostWaitForUser`). After a failed call, `hostWaits.down` sends a ping to the host (`SshWorkspaceHost.answers`). When
  the host answers, the error is a real error, and there is no wait. In the helper, `helperTerminals` and
  `helperSessionHost` (`src/main/helper/helper-workspaces.ts`) send the sessions to the hosts of `HelperHosts`. Slack in
  the helper uses only the repositories on the Mac.
- The phone shows the worktrees and the agents on hosts, and it can start an agent on a host. See "SSH hosts" in
  [Mobile](#mobile-goal-5).
- The plan runner waits while the host of a step is not connected (`hostWait` in `src/shared/host-wait.ts`). The PR group
  agents look for the head branch in each clone of the repository (`findRepoPaths`).

## Planned parts

### Task plugins (goal 1)

The protocol is in [task-plugin-protocol.md](task-plugin-protocol.md). It does not depend on Electron,
so that the mobile app and a CLI can use the same plugins.

- A plugin is a separate process with a `shipwarden-plugin.json` manifest. It speaks JSON-RPC on stdio with
  `Content-Length` headers, like an LSP server.
- `initialize` returns the capabilities and the UI as data: extra fields, actions and list filters.
  The manifest lists the settings. ShipWarden encrypts secret settings with the macOS keychain (Electron safeStorage).
- `TaskHost` (main process) finds the plugins in `plugins/` (built-in) and `~/.shipwarden/plugins/` (installed by the user).
  It starts one process for each connection, and all projects use it. The process gets the repositories of all projects
  and starts again when they change, except for a plugin with `"usesRepositories": false` (ClickUp, Linear).
  A plugin with `"command": "node"` runs on ShipWarden's own Node runtime.
- `plugins/sdk` is a JavaScript SDK with no dependencies and TypeScript declarations.
- Built-in plugins: GitHub Issues (each repository is a collection, the scope is users and organizations, uses the
  GitHub CLI login or its own token) and ClickUp (each list is a collection, the scope is workspaces, needs a personal
  API token).
- Jira (`plugins/jira`): Jira Cloud only, with the REST API v3 and Basic auth (site URL, email, and API token).
  Each project is a collection and a scope. The task list uses the enhanced JQL search (`POST /search/jql`) and its
  `nextPageToken` as the cursor. A status change uses a workflow transition, so `tasks/statuses` returns the current
  status and the targets of its transitions. `adf.js` converts the Atlassian Document Format to Markdown and back. The
  description is editable only when the Markdown keeps all parts of the ADF (no attachments, mentions, panels, or
  colors).
- Task managers (connections): Settings > Task managers lists the connections. Each one has its own settings and an
  optional scope, and can be off. All projects use the connections that are on. The main process keeps this in
  `task-managers.json`, and the secrets by connection ID in `plugin-settings.json`.
  At the first start, the ClickUp token and GitHub Issues of version 2 become the connections "ClickUp" and "GitHub".
- The Tasks view shows the connections that are on, one collection at a time, with the details, the status,
  comments and plugin actions. It has no repository picker: "Start in worktree" asks for the repository when the
  project has more than one. The query keys of the view do not contain the project, so a project switch shows the
  cached tasks and sends no requests. The selected task manager is the same in all projects (`task-selected-connections.json`).
- "Start in worktree" makes a branch from the task (for example `abc-1684-fix-the-login-page`), links the worktree
  to the task and sends the task to a new agent. A new branch starts from the newest default branch of "origin".
- Next: a Linear plugin, Markdown for descriptions, and an option that moves the task to "in progress" at start.
- Open question: a plugin can wrap the MCP server of a tracker.

#### Worktree and task links

- "Start in worktree" saves a `TaskLink` for the new worktree (`task-links.json`). The task card shows a worktree
  button, and the task details have "Open worktree".
- The sidebar shows the task under the worktree as text. A click on the row opens the worktree. The task chip in the
  workspace header, the worktree menu, and the palette open the Tasks view with the task manager of the task and the
  task in the details (`openTask`), also when the task is in another collection.
- `linkMatchesTask` matches a link by the task ID, or by the URL for links of older plugin versions.
- The right-click menu of a worktree (a native menu, `app.contextMenu`) has "Open Task", "Remove Worktree…",
  "Remove Worktree and Delete Branch…" and "Force Remove Worktree and Delete Branch…". The branch delete uses
  `git branch -d`. For a branch that is not merged, ShipWarden asks before `git branch -D`. The remote branch stays.
- The force removal skips the check for uncommitted changes and runs `git worktree remove --force --force`. Git then
  removes a worktree with uncommitted changes, untracked files or a lock. Then it deletes the branch with
  `git branch -D` and asks no second question. The changes and the unmerged commits are lost, so the dialog says so.

#### Task and pull request links

- A task can have many pull requests, and a pull request can have many tasks. `src/shared/task-pull-requests.ts` has
  the model. The main process keeps the links in `task-pull-requests.json` (the newest 5000) and sends each change to
  the page (`tasks:pullRequestLinksChanged`). The page puts the change in its cache and does not load the links again.
- A link does not need a worktree. It stays after ShipWarden removes the worktree.
- Sources of the links:
  - worktree: `useAutoPullRequestLinks` (in App) links the pull request of each worktree branch to the task of the
    worktree. The pull request comes from the branch summaries of the sidebar or from the cached state of the
    worktree, so a pull request from `gh pr create` in a terminal also gets a link. The hook sends no request to the
    code host.
  - plan: the same hook links the plan steps that have a task and a pull request.
  - manual: "Link pull request" in the task view (a search of the open pull requests of the projects, or a pasted
    address), "Link task" in the header of a pull request in the Review view (the tasks of the worktrees, and the open
    tasks of the collection that the Tasks view showed last), and `task.pr.link`.
  - stats log: work from before the links existed. `statsLinks` joins a "start" line of the agent stats log (the
    worktree and the task as "KEY title") with the "ci" and "merge" lines of the same worktree. A line counts only
    until the next start in the same folder. The text of a task does not give its connection, so the match runs when
    ShipWarden knows the task: when the task opens (`useStatsBackfill`), and in `task.progress` and `task.pr.list`. The
    log keeps 90 days.
  - agent: the MCP tool task_pr_link.
- The removal of a worktree also removes its task link. `forgetWorktree` first calls `linkMergedPullRequest`. It links
  a merged pull request that the page did not see open. A merged pull request of the branch name counts only when its
  head is the head of the worktree.
- An unlink puts the key in `removed`, so the automatic links do not add it again. A manual link of the same pair
  removes the key from `removed`.
- A "worktree" link keeps its worktree. When the user unlinks the worktree from its task, or links it to another task,
  `TaskHost.setLink` removes these links of the old task, without a mark in `removed`. The watcher then links the pull
  request to the new task. The removal of a worktree, and the move of a task to another worktree, keep the links
  (`keepPullRequests`), because the work on the task stays real.
- `RelatedLinks` lists all linked pull requests of a task and all linked tasks of a pull request.

#### Task progress

- The task details show a Progress card for a task with a worktree or a linked pull request: one node for each
  station of the factory line (Intake, Build, Pull request, CI, Review, Merge, and Cleanup). `taskProgress`
  (`src/shared/task-progress.ts`) gives the steps. `task.progress` (CLI and MCP) uses the same function.
- Each pull request has a lane with the steps Pull request, CI, Review, and Merge. The track of the task follows the
  lane that is furthest behind. On a tie, the worse state wins. A closed pull request does not hold the task back when
  another pull request is open or merged. While the worktree branch has no pull request and its agent works, the task
  stays on Build.
- The steps before the current step are done, and the steps after it are "todo". A robot marks each step where an
  automation of the repository's factory is on.
- The pull request of the worktree uses the cached worktree state. A linked pull request uses the query of the Review
  view. The CI state comes from the cached branch summaries. Else the checks of the head commit load, with the cache
  key of the Checks panel.

#### Start status

- Each connection can have a start status (`TaskConnection.startStatus`, Settings › Task managers), for example
  "in progress". When a worktree starts from a task, `applyStartStatus` reads the statuses of the task
  (`tasks/statuses`, because each ClickUp list has its own), finds the status with that name without case, and sends
  `tasks/update`. A task without such a status keeps its status. The worktree and the agent do not wait for it.
- The New worktree dialog of a task has a "Task status" field (`task-status-choice.ts`). It selects the start status
  first. The user can select another status of the task, or "Do not change". `NewWorktreeRequest.taskStatus` sends a
  status name, or null for no change. Undefined (for example while the statuses load) gives the start status.
  `worktree.create` has the same choice with `task`, `taskStatus`, and `keepTaskStatus`.
- A change of only the start status does not restart the plugin, because the plugin does not use it.

#### Collections, list and board

- Each task source has collections (protocol version 2): ClickUp lists, GitHub repositories, later Linear teams.
  The task view shows one collection at a time. The picker groups the collections by path.
- The main process keeps the last selected collection of each source (plugin) in `task-collections.json`, so a switch
  back to a source and the next start show the same collection. The choice applies in all repositories.
- The list groups the tasks of the collection by status, in the collection's workflow order.
- The board has a column for each status of the workflow, also without tasks. Done and canceled columns start collapsed.
- A drag to another column changes the status (`tasks/statuses` for the task, then `tasks/update`).
  The card moves at once and moves back when the change fails.

### File explorer and editor (goal 2)

Done:

- A right-side Files panel like Orca's. It shows the tree of the selected worktree.
  Git-ignored entries are dim and italic, with a ⊘ mark.
- "Names" filters all files that git does not ignore (`git ls-files`) with a fuzzy match.
  "Contents" searches with `git grep` and opens the file at the matching line.
- The tree updates itself when files change on disk. One recursive watch covers each worktree.
  A worktree on an SSH host has one watch for each folder. See "Remote hosts (SSH)".
- Files open in Monaco tabs next to the terminal tabs. Cmd+S saves.
  An open file without unsaved changes reloads when an agent changes it.
- The open files and the active tab of each worktree stay after a reload or a restart (`layout-store.ts`, in local
  storage). A file that does not exist now does not get a tab. Each file also keeps its cursor and scroll position
  (`editor/editor-positions.ts`). A closed tab or a removed worktree removes its positions.
- A handle on the left edge of the right panel changes its width (`ResizeHandle`). The width stays in local storage.
  The handle is a `separator` with `aria-valuenow`. Left and Right change the width, Shift makes bigger steps, End sets
  the largest width, and Enter or Home sets the default width.
- External editors (`shared/editors.ts`, `main/editors/editors.ts`). The main process finds the editor apps by name
  in `/Applications`, `/Applications/Setapp`, `~/Applications`, and `~/Applications/JetBrains Toolbox`. The setting
  `externalEditor` keeps the app path. `editors.open(root, file, line)` gets only a worktree and a relative file, and
  the main process selects the app, so the page cannot start other programs. VS Code and its forks get
  `<cli> <worktree> --goto <file>:<line>`, Zed gets `<cli> <worktree> <file>:<line>`, and a JetBrains IDE gets
  `open -na <app> --args <worktree> --line <line> <file>`. A file tab of the Terminal view has the home folder as its
  root. `ProjectWorktrees.locate` then finds the deepest project worktree that contains the file. Without the CLI in the app, the command is `open -a <app> <path>`.
  The command runs without the `ELECTRON_*` variables and `VSCODE_IPC_HOOK_CLI`. The line comes from the saved cursor
  position of the file (`editor-positions.ts`).
- File viewers (`FileView`). The main process tells the kind of a file (`files.info`): from the extension, else from
  the first bytes (`shared/file-types.ts`).
  - Images (png, jpg, gif, webp, svg, bmp, ico, avif): fit, 100% and zoom (also ⌘ and the scroll wheel), the size in
    pixels and in bytes, and a checkerboard behind transparent parts. An SVG shows in an `<img>`, so its scripts do not run.
  - PDF: the built-in PDF viewer of Chromium in an `<iframe>`. The window has `plugins: true` for this viewer.
  - Audio and video: the `<audio>` and `<video>` elements.
  - Binary files and text files larger than 5 MB: a panel with "Show in Finder", not the editor.
  - Markdown: Source (Monaco), Side by side, or Preview. The preview reads the Monaco model, so it shows unsaved
    changes and the changes of agents. Relative links and images resolve against the folder of the file. The last
    mode applies to the next Markdown file.
- The viewers load files through the `shipwarden-file:` protocol (`main/files/file-protocol.ts`). A URL has the form
  `shipwarden-file://root/<root as hex>/<relative path>`. The handler sends a file only when these conditions are true:
  - The root is a worktree of a project (`knownWorktree`).
  - The real path (after symbolic links) is in the real path of the root.
  - The file is an image, PDF, audio or video file. Source code and other text files are refused.
  For a root on an SSH host, the handler reads the file in parts with `files/readRange`, and only the parts that the
  page needs.
  It sends byte ranges for `<video>` and `<audio>`. An SVG gets a CSP with `sandbox`. The page CSP allows the protocol
  only in `img-src`, `media-src` and `frame-src`.

### Language servers

- `LspManager` (main process) starts one server for each worktree and language, with the worktree as `rootUri`.
  It answers the server's requests (configuration, workspace folders) and sends diagnostics to the UI.
  It sends `workspace/applyEdit` requests to the UI with an `id` and waits up to 30 seconds for `lsp.respond`.
- Servers:
  - TypeScript and JavaScript: `tsc --lsp --stdio` from TypeScript 7. ShipWarden uses the worktree's own TypeScript if it is version 7 or later. If not, it uses the TypeScript 7 that ShipWarden includes. The runtime of an SSH host includes no TypeScript, so `ServerInstaller` installs it there.
  - Rust: `rust-analyzer`. Python: `basedpyright-langserver` or `pyright-langserver`. Go: `gopls`.
  - The launcher looks first in `<userData>/language-servers`, and then in the PATH.
- Install of a missing server (`main/lsp/server-install.ts`):
  - The editor banner shows an Install button. A dialog shows the source and the folder. ShipWarden installs nothing without consent.
  - Rust: the `rust-analyzer-<target>.gz` file of the latest GitHub release. The installer checks its size and the SHA-256 that the GitHub API gives.
  - Python: the `basedpyright` npm package, with a check of its `integrity` value. Electron runs `langserver.index.js` with `ELECTRON_RUN_AS_NODE=1`.
  - Go: `go install golang.org/x/tools/gopls@latest` with `GOBIN` in the folder. Without `go` in the PATH, the banner tells the user to install Go.
  - Each install writes to a staging folder first, and then moves it into place.
  - Downloads wait for `networkReady`, so the CA certificates of Settings › Network apply. `go install` gets `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`.
  - The banner shows the step, the download progress and the error.
  - For an SSH host, `lsp.install(serverId, hostId)` uses the `ServerInstallTarget` of the host: the Mac downloads or
    compiles the Linux build and uploads it. `LspMissingServer.host` and `LspInstallState.hostId` name the host, so
    `MissingServerStore` keeps the install state and "Not now" of each machine separate.
- Remote worktrees (`docs/ssh-hosts-design.md`, sections 5 and 11). The bridge uses the same code for local and remote files:
  - `filePathOf` (`renderer/src/lsp/file-uris.ts`) changes the URI of a model to the path that the app uses. A
    `sw-ssh:/<host id>/<path>` URI becomes a `sw-ssh://<host id>/<path>` path, so `rootForPath` finds the worktree.
  - `isOnHostOf` limits a server to its own machine. The bridge ignores a location, a diagnostic, or a workspace edit of a
    server on a host for a file of the Mac or of another host.
  - When the link drops, `LspManager` sends `shipwarden/serverExited`. The bridge forgets the documents of the server and
    removes their markers. While the host is not connected, the bridge starts no server. When `hosts.onChanged` gives
    "connected" again, the bridge opens the models of the host on new servers.
  - A workspace edit of a file without a model uses `files.save` with the old text, not `files.write`. So it does not
    replace a change of an agent on the host.
- The main process reads the PATH of the login shell at start. An app that starts from Finder does not get it.
- `LspBridge` (renderer) syncs each Monaco model in a worktree with incremental changes.
  It registers Monaco providers for definition, type definition, implementation, references, hover, document highlights,
  completion, rename and code actions.
  It routes each request to the server of the worktree that contains the file.
- Rename: the bridge sends `textDocument/prepareRename` when the server supports it, then `textDocument/rename`.
- Code actions: the bridge sends `textDocument/codeAction` with the original LSP diagnostics. Each Monaco action runs the
  command `shipwarden.lsp.applyCodeAction`. This command sends `codeAction/resolve` when the action has no edit,
  applies the edit and sends `workspace/executeCommand` for the action's command.
- Workspace edits (`LspBridge.applyWorkspaceEdit`): the bridge checks all files first. Then it changes them.
  - A file in the document store gets the edit in its Monaco model, so undo works. A model without unsaved changes is saved.
  - Other files of a worktree get the edit on the disk (`files.read`, then `files.write`).
  - The bridge refuses the full edit for a file outside the worktrees, a file operation (create, rename, delete),
    overlapping edits, or a document version that changed.
- Diagnostics: the bridge pulls them (`textDocument/diagnostic`) after each change and also accepts pushed diagnostics.
- "Go to definition" into another file opens that file in a ShipWarden tab. Peek views load the models of the result files first.

Next:

- Signature help from the servers.
- File operations in workspace edits. An error message in the editor when a code action fails.

### GitHub (goals 3 and 4)

- `GitHubService` (main process) uses the GitHub REST and GraphQL APIs. The token comes from `gh auth token`. `GITHUB_TOKEN` has priority.
- The repository comes from the "origin" remote of the worktree. The pull request is the newest PR with the worktree's branch as its head.
- The right panel has three tabs: Files, Pull request and Checks.
- Pull request tab: state, branches, description, changed files, review threads (reply, resolve, send to agent),
  the review box (comment, approve, request changes) and merge with the methods that the repository allows.
  ShipWarden asks for confirmation before each action that changes GitHub.
- Diff tabs: Monaco's diff editor with the base and head versions from GitHub. Review threads show under their lines.
  A click on a line number adds a pending comment. Pending comments go out with the next review.
- Checks tab: the check runs and commit statuses of the PR head (or the local HEAD without a PR), re-run failed jobs,
  re-run one job, and start a workflow that has a `workflow_dispatch` trigger. It polls every 10 seconds while checks run.
- Log tabs: the log of a GitHub Actions job without timestamps and ANSI codes, with colors for errors and commands.
- "Send to agent": ShipWarden saves the job log in `~/.shipwarden/ci-logs/` and pastes a prompt into the agent of the
  worktree (a bracketed paste, then Enter). A review thread goes to the agent as a prompt with the comments.
- `RepoTarget`: each GitHub call takes a worktree root (the repository of its "origin") or `{owner, name}`.
  The review store keys its state with `targetKey(target)`.
- Suggested changes (`shared/suggestion.ts`, `CommentBody`):
  - A "```suggestion" block in a review comment shows as a diff: the old lines in red, the new lines in green.
    `splitSuggestions` finds the blocks. A suggestion fence in a different code block is text.
  - The old lines come from the `diffHunk` of the first comment of the thread (`threadSuggestionTarget`).
    The thread query also gets `startLine` and `originalStartLine`, so a comment on more than one line works.
  - "Suggest a change" in the comment box puts a suggestion block with the selected lines at the cursor. It shows
    only on the new side. A selection of more than one line sends `start_line` and `start_side` with the review.
  - "Apply suggestion" shows only in the worktree panel. It changes the file in the worktree, and the user commits.
    `applySuggestion` finds the old lines by their text, near the line of the thread, so lines that moved still work.
    When the old lines are not in the file, the suggestion is stale and the file does not change.
    A file with unsaved changes in the editor does not change.
  - The Review view shows suggestions, but it has no "Apply suggestion", because the PR has no worktree there.
- Reactions (`Reactions`, page):
  - Review comments, conversation comments and review texts show their reactions, and a button that adds a reaction.
    A click on a reaction adds the reaction of the user or removes it.
  - `PullRequest.reactionKinds` tells the page which reactions the host accepts. Undefined means the 8 reactions of
    GitHub. The picker shows only these reactions. With one reaction, the button adds it at once.
  - GitHub: `reactionGroups` in the pull request query, and `addReaction` or `removeReaction` with the node ID.
  - Azure DevOps: a comment has only likes (`usersLiked`). A like shows as a thumbs up. The like goes to
    `threads/{thread}/comments/{comment}/likes` (POST adds it, DELETE removes it). A vote has no reactions.
  - The change goes into the cache (`withReaction`). The pull request does not load again. A comment that exists only
    in the cache (a new reply) shows no reactions until the next load, because the host does not know its ID yet.
  - A reaction needs no confirmation. The user can remove it with one more click.
- Viewed files: `viewerViewedState` from GraphQL, changed with `markFileAsViewed` and `unmarkFileAsViewed`.
  The file list shows "x of y viewed". The diff header has a "Viewed" box. The change shows at once and goes back on an error.

#### PR groups

- A PR group (`shared/pr-groups.ts`) is a saved list of pull requests from any repository and host, with a name and a
  note for the agent. `PrGroupStore` (`main/pr-groups/`) keeps the groups in `pr-groups.json`. The page reads them
  with one TanStack query, and each change patches the cache (`renderer/src/github/pr-group-store.ts`).
- The page of a group is the page `group:<id>` of the Review view (`groupPage` in `app/review-page.ts`).
- A group review loads each pull request and its files, and builds one prompt (`groupReviewPrompt`). The main process
  (`main/ipc/pr-groups.ts`) makes a review checkout of each pull request and runs the agent in print mode in the first
  checkout, with the other checkouts as extra folders (`exploreCommand`). The answer is JSON with a review for each
  pull request (`parseGroupReview`). `reviewStore.applyAgentReview` adds each review to the pending comments and the
  review text of its pull request, the same as a review of one pull request.
- The group keeps only the summary, the head commits, and the counts of the last review (`lastReview`). A head commit
  that is different now shows the pull request as changed.
- Stack actions: the group of a plan has "Rebase stack" and "Merge stack", also when the plan does not stack its steps.
  Then each pull request is the bottom of its own stack. `shared/stack-actions.ts`
  has the order and the stops (`stackEntries`, `rebaseStack`, and `mergeStack`). It gets the git calls and the host calls
  as arguments, so the tests use fakes. `renderer/src/plans/stack-actions.ts` gives it `api.git`, the review provider of
  each repository (through `api.github`), and the cache, and keeps the progress of each group. While a stack action
  runs, `planRunner.hold` stops the automatic restack of the plan. `release` then restacks the merged pull requests.
- "Rebase stack" uses agents. `git.rebaseCheck` fetches origin and tells whether a branch needs a rebase, and gives the
  old base for `git rebase --onto`. It changes no branch. A branch that needs a rebase gets `stackRebasePrompt` through
  `planRunner.followUp`. The run waits until the agent ends its turn ("done" after the prompt, or "exited"), at most one
  hour. Then it checks the branch again with `rebaseCheck` and `git.changes`: no rebase in progress, rebased, and pushed.

#### Azure DevOps (Azure Repos)

- `SourceHost` (`main/source-host.ts`) is the interface of a host of pull requests and pipelines. `GitHubHost` adapts
  `GitHubService` to it, and `AzureDevOpsService` (`main/azure/`) implements it.
- `ReviewProviders` (`main/review-providers.ts`) keeps the code review providers of Settings › Code review in
  `review-providers.json`. Each provider has a kind (`github` or `azure`), a name, an on/off switch, an optional scope
  (a list of organizations, else all) and, for GitHub, an optional GitHub CLI account. Each provider has its own client,
  token and caches. The user can add more than one provider of a kind, for example two GitHub accounts.
- Routing: a worktree whose "origin" remote is Azure Repos goes to an Azure DevOps provider. All other targets go to a
  GitHub provider. `pickProvider` (`shared/review-providers.ts`) selects the provider of the kind: first a provider whose
  scope has the organization of the remote, then a provider with all organizations, then the first provider of the kind.
  Calls that change a thread or a file take the target too, so they go to the same provider.
- A new user has no providers. The user adds each provider in Settings › Code review, as with the task managers.
  Without a provider of a kind, the worktrees of that kind show no pull requests.
- At the first start, a user of an older version keeps the setup of that version: a GitHub provider when
  `reviewOwners` is set (a list becomes its scope), and an Azure DevOps provider with the ID `azure-devops` when a token
  of that ID is saved, so it keeps the token.
- The IPC API keeps the name `github`, so the page did not change its calls. The models stay the GitHub models.
  `PullRequest.host`, `reviewEvents` and `hasAssignees`, and `BranchStatus.host` and `createUrl`, tell the page the
  differences.
- Remotes (`parseAzureRemote`): `https://[user@]dev.azure.com/{org}/{project}/_git/{repo}`,
  `git@ssh.dev.azure.com:v3/{org}/{project}/{repo}` and `https://{org}.visualstudio.com/[DefaultCollection/]{project}/_git/{repo}`.
  All REST calls go to `https://dev.azure.com/{org}` with `api-version=7.1`.
- Token (`AzureDevOpsClient`): the personal access token of the provider (encrypted with safeStorage in
  `source-host-secrets.json`, by provider ID), else `AZURE_DEVOPS_EXT_PAT`, else `az account get-access-token` for the
  Azure DevOps resource. The GitHub client uses the same order: the saved token, else `GITHUB_TOKEN`, else
  `gh auth token`. A GitHub provider with a GitHub CLI account skips `GITHUB_TOKEN` and runs `gh auth token --user`. The client uses the global fetch after `networkReady`, so the trusted certificates of Settings › Network apply.
- Mapping (`main/azure/azure-mapping.ts`):
  - Votes: 10 approve, 5 approve with suggestions, -5 wait for author, -10 reject. A negative vote gives "changes
    requested". A required reviewer without approval gives "review required".
  - Threads with a file are review threads. Threads without a file are the conversation. System threads stay out.
    "fixed", "wontFix", "closed" and "byDesign" are resolved. A reply goes to the thread (`databaseId` is the thread ID).
  - Files come from the changes of the newest iteration against the base. The diff base is the common commit of the
    iteration. Azure gives no line counts, so the counts are 0.
  - A build is one check, with its build ID as job ID and run ID. The log is the task logs in timeline order. The tasks
    are the steps. A pull request build tests a merge commit, so `checks` matches builds by `triggerInfo['pr.sourceSha']`.
    Statuses of other services on the commit are checks too.
  - Pipelines are build definitions. "Run" queues a build on the branch. Re-run failed jobs is a build retry.
- Complete (merge) sends the head commit, so Azure refuses it when the branch changed. Auto-merge is auto-complete.
- Not available for Azure: the Review view and the Pipelines view (they list GitHub repositories), the Dashboard,
  assignees, the label list, and a stored "viewed" state (it stays in memory until the app quits).

#### GitLab

- `GitLabService` (`main/gitlab/`) implements `SourceHost` for one GitLab server: gitlab.com or a self-hosted server.
  A provider of kind `gitlab` has an optional `baseUrl` (empty means `https://gitlab.com`). Its scope is a list of
  group paths. A group includes its subgroups (`inGroups`).
- References: the owner of a GitLab `RepoRef` is "server host/namespace", for example `gitlab.com/acme/platform`, and
  `host` is `gitlab`. The namespace has all subgroups. The API ID of a project is the full path, URL-encoded
  (`gitlabProjectId`). Repository IDs start with `gitlab:`.
- Remotes (`parseGitLabRemote`): `git@{host}:{path}.git`, `ssh://git@{host}[:port]/{path}.git` and
  `https://[user@]{host}[:port][/folder]/{path}.git`. gitlab.com is always a server. The other servers come from the
  `baseUrl` of the GitLab providers. SSH remotes match the server by its host name only.
- Routing: a worktree with a remote on a GitLab server goes to a GitLab provider of that server. `pickProvider` then
  selects by the top group, the same as an organization.
- Token (`GitLabClient`): the saved personal access token, else `GITLAB_TOKEN` (only for gitlab.com), else the glab
  CLI (`glab config get token --host`, then `glab auth token --hostname`). The client sends `Authorization: Bearer`, so
  a personal access token and an OAuth token of glab both work. It uses the global fetch after `networkReady`, so the
  trusted certificates of Settings › Network apply. `all` reads the pages with the `x-next-page` header.
- Mapping (`main/gitlab/gitlab-mapping.ts`):
  - A merge request is a pull request. `detailed_merge_status` gives the merge state (for example `need_rebase` is
    BEHIND, `not_approved` is BLOCKED). Older servers have only `merge_status`.
  - Approvals (`/approvals`) are the reviews. The decision is "approved" when no approvals are left, else "review
    required" when approvals are required or reviewers are set. The review buttons are Comment and Approve. After an
    approval, Approve becomes "Revoke approval" (`UNAPPROVE`, `POST /unapprove`). The cache swaps the button.
  - Discussions with a `DiffNote` position are review threads. A thread on an older head commit is outdated. Other
    notes are the conversation. System notes stay out. Each comment of a thread has the ID of its first note as
    `databaseId`. A reply finds the discussion of that note.
  - A new diff comment sends a position with the `base_sha`, `start_sha` and `head_sha` of `diff_refs`. A line without
    a change needs both `old_line` and `new_line` (`diffLinePosition` reads them from the patch).
  - Files come from `/diffs` (GitLab 15.7 and later), else from `/changes`. The patch gives the line counts.
  - Each job of the newest pipeline of the commit is one check, with the pipeline as its run. The name is
    "stage › job". A manual job is "skipped". A failed job that is allowed to fail is "neutral". The log is the job
    trace without the section markers. Retry of a job is `POST /jobs/:id/retry`. Re-run of a pipeline retries its failed
    jobs. The Pipelines view has one workflow ("Pipeline"), and "Run" starts a pipeline on the branch with the inputs
    as CI/CD variables.
  - Merge sends the head commit and the squash choice. Auto-merge is "merge when the pipeline succeeds". A change of
    the base is `PUT target_branch`. A new review request to a current reviewer is a note with the quick action
    `/request_review`. The draft state is the "Draft:" prefix of the title.
- Not available for GitLab yet: reactions (award emoji), "#" and "!" references in the comment box, comments on more
  than one line (they go on the last line), the review decision in the lists (the list API has no approvals), and a
  stored "viewed" state.

#### Bitbucket

- `BitbucketService` (`main/bitbucket/`) implements `SourceHost` for Bitbucket Cloud (REST API 2.0 on
  `api.bitbucket.org`). Bitbucket Data Center is not supported. A provider of kind `bitbucket` has an optional
  `username`. Its scope is a list of workspace slugs.
- References: the owner of a Bitbucket `RepoRef` is the workspace, the name is the repository slug, and `host` is
  `bitbucket`. Repository IDs start with `bitbucket:`. Pull request and thread IDs hold the workspace, the repository,
  the pull request, and the first comment (`encodeBitbucketId`).
- Remotes (`parseBitbucketRemote`): `git@bitbucket.org:{workspace}/{repo}.git`, `ssh://git@bitbucket.org/...`,
  `ssh://git@altssh.bitbucket.org:443/...`, and `https://[user@]bitbucket.org/{workspace}/{repo}.git`. Routing selects
  the provider by the workspace, the same as an organization.
- Token (`BitbucketClient`): the saved token, else `BITBUCKET_TOKEN`. With a username (the Atlassian account email for
  an API token, or the Bitbucket username for an app password), the client sends Basic auth. Without a username (a
  workspace, project, or repository access token), it sends `Authorization: Bearer`. It uses the global fetch after
  `networkReady`, so the trusted certificates of Settings › Network apply. `all` follows the `next` URL of each page,
  and it refuses a `next` URL of another server.
- Repositories: `/repositories/{workspace}?role=member` for each workspace of the scope. Without a scope, the
  workspaces come from `/user/workspaces` (at most 10). The cross-workspace APIs of Bitbucket are gone (CHANGE-2770).
- Mapping (`main/bitbucket/bitbucket-mapping.ts`):
  - Lists ask for the reviewers and the participants with the partial response `fields=+values.participants,+values.reviewers`.
    A 400 answer gives a second request without it.
  - Participants are the reviews. `approved` is an approval, and `state: changes_requested` is a request for changes.
    The review buttons are Comment, Request changes, and Approve. After an approval, Approve becomes "Revoke approval"
    (`DELETE /approve`). A request for changes removes the approval, so the cache swaps the button back.
  - Bitbucket gives no merge state. The diffstat shows the conflicts (for example `merge conflict`). A request for
    changes is BLOCKED. The merge strategies come from the destination branch (`merge_strategies` and
    `default_merge_strategy`). `merge_commit` is "merge", `squash` and `squash_fast_forward` are "squash", and the
    fast-forward and rebase strategies are "rebase".
  - The pull request gives short hashes. The newest commit of the pull request gives the full head hash.
  - Comments with `inline` are review threads. A reply to a reply belongs to the thread of the first comment. The
    first comment has `resolution` when the thread is resolved. Resolve is `POST .../comments/{id}/resolve`, and
    reopen is `DELETE` on the same path. Other comments are the conversation. Deleted comments stay out.
  - Files come from the diffstat. The hunks come from the one diff of the pull request (`splitUnifiedDiff`).
  - Checks: the steps of the newest pipeline of the commit, and the commit statuses of other CI services. The statuses
    of Bitbucket Pipelines stay out when the steps show. Pipelines and steps have UUIDs, so `NumericIds` gives them
    numbers for the UI while the app runs. A step log is `GET .../steps/{step}/log`. Bitbucket has no API that runs one
    step or only the failed steps again, so "run again" starts a new pipeline with the same target.
  - The Pipelines view has one workflow ("Pipeline"). "Run" starts a pipeline on the branch.
  - An update (`PUT`) always sends the title and the current reviewers, because an update without reviewers can remove
    them. A change of the base sets `destination.branch.name`. Draft is the `draft` field. Close is `decline`.
- Review checkouts: Bitbucket has no ref for a pull request. The fetch gets all branches of `origin`, so a pull request
  from a fork cannot have a checkout.
- Not available for Bitbucket: assignees, labels, reactions, auto-merge, opening a declined pull request again, a new
  review request to a user that reviewed already, review requests on the Dashboard (Bitbucket has no list of them across
  repositories), the Add to PR button of the screenshots (no API for images in comments), and a stored "viewed" state.

#### Gitea and Forgejo

- `GiteaService` (`main/gitea/`) implements `SourceHost` for one Gitea or Forgejo server (REST API v1). Forgejo has the
  same API as Gitea, so one provider kind (`gitea`) serves both. A provider has a `baseUrl` and no default server. Its
  scope is a list of owners (organizations or users).
- References: the owner of a Gitea `RepoRef` is "server host/owner" (for example `git.example.com:3000/acme`), and
  `host` is `gitea`. Repository IDs start with `gitea:`. Pull request and thread IDs hold the server, the owner, the
  repository, the pull request, and the first comment (`encodeGiteaId`). The web addresses use https, so the main
  process uses `html_url` of the API for a server on http or in a subfolder.
- Remotes (`parseGiteaRemote`): the SSH, SCP-like, and HTTPS forms, as for GitLab, with exactly `{owner}/{repo}`.
  Only the servers of the providers match. Routing selects the providers of the server, then the provider by the owner.
- Server detection: `ReviewProviders.add('gitea')` reads the `origin` remotes of the project repositories. A remote of
  no known host gives a possible server (`remoteServerGuess`). ShipWarden asks each one for `/api/v1/version` without a
  token, at most 5 servers for 3 seconds. The first that answers becomes the `baseUrl`.
- Token (`GiteaClient`): the saved token, else `GITEA_TOKEN`, in the `Authorization: token` header. It uses the global
  fetch after `networkReady`, so the trusted certificates of Settings › Network apply. `all` reads pages of 50 items
  (`limit` and `page`) and stops at a short page or at a page without a `rel="next"` link.
- Mapping (`main/gitea/gitea-mapping.ts`):
  - Reviews: the newest approval or request for changes of each user gives the review decision. Dismissed reviews do
    not count. Pending reviews and review requests are not reviews. The review buttons are Comment, Request changes,
    and Approve.
  - Threads: the line comments come from `GET .../pulls/{index}/reviews/{id}/comments`, one request for each review
    with comments (at most 30). The server keeps a conversation as the comments on the same file, side, and line, so
    ShipWarden groups them the same way. `position` is the line on the new side, and `original_position` is the line on
    the old side. A thread is resolved when a comment has a `resolver`. The API does not tell whether a comment is
    outdated.
  - A reply uses `POST .../pulls/{index}/comments/{id}/replies`. A server without it (404 or 405) gets a review with
    one comment on the line of the thread. Resolve is `POST .../pulls/comments/{id}/resolve` or `unresolve`. A server
    without it gives an error that tells the user to resolve on the web page.
  - Merge state: the API gives only `mergeable`. It is false for a conflict and also while the server checks the pull
    request, so false is "CONFLICTING". The draft state is the `draft` field, or the "WIP:" or "[WIP]" prefix of the
    title on older servers. A change of the draft state changes the prefix.
  - Merge sends `Do` (merge, squash, or rebase) and `head_commit_id`. The allowed methods come from
    `allow_merge_commits`, `allow_squash_merge`, and `allow_rebase`, and the default from `default_merge_style`. A
    change of the base is `PATCH base`. So the stack actions (Merge stack, Rebase stack) work.
  - Files come from the `.diff` of the pull request (`splitUnifiedDiff`). A binary file gets its status from its
    "new file mode" or "deleted file mode" line.
- Actions (the first answer stays for each repository, `actionsApi`):
  - "runs": the newer API (`/actions/runs`, `/actions/runs/{run}/jobs`, `/actions/jobs/{id}`, and
    `/actions/jobs/{id}/logs`). Checks are the jobs of the newest run of each workflow on the commit, with logs and
    steps. The commit statuses of other CI services are checks too. The statuses that Gitea Actions adds for its jobs
    stay out. Run again, run the failed jobs again, cancel, and run one job again use
    `/actions/runs/{run}/rerun`, `/rerun-failed-jobs`, `/cancel`, and `/jobs/{job}/rerun`. A server without one of these
    gives an error that tells the user to use the web page.
  - "tasks": the older API (`/actions/tasks`). A task is one job of a run. The Pipelines view groups the tasks into runs
    by their run number. Checks are the commit statuses, without logs.
  - "none": no runs. Checks are the commit statuses.
  - The lists (the review queue and the worktree list) get their CI state from one request for the newest 50 runs.
  - Workflows come from the repository contents: `.forgejo/workflows` on Forgejo, then `.gitea/workflows`, then
    `.github/workflows`. The first folder with YAML files wins, as on the server. A workflow with a
    `workflow_dispatch` trigger can start by hand (`POST /actions/workflows/{file}/dispatches`). When a server refuses
    the dispatch with 404 or 405, the workflows of the repository are not dispatchable for the rest of the session.
- Dashboard: `/repos/issues/search?type=pulls&review_requested=true` gives the review requests, and `created=true` gives
  the pull requests of the user. Each pull request of the user needs one more request for its merge state (at most 20).
- Screenshots: the images become attachments of the pull request (`POST .../issues/{index}/assets`), and one comment
  links to them.
- Not available for Gitea and Forgejo: reactions (one request for each comment), auto-merge (the API does not show a
  scheduled merge), pipeline approvals, "#" references in the comment box, comments on more than one line (they go on
  the last line), the review decision in the lists, and a stored "viewed" state.

#### Review view

- The sidebar item "Review" (below "Tasks") opens a main view for the pull requests of any repository, not only local ones.
- The repositories come from all GitHub providers that are on, each in its scope. Without a GitHub provider, the view
  shows a link to Settings › Code review.
- The view shows one repository at a time (from `/user/repos`, grouped by owner, without archived repositories).
  Filters: open, review requested, mine, assigned to me, closed. They become a GitHub search query (`pullRequestSearch`).
  The list refreshes every 60 seconds.
- A pull request has a header and the tabs of GitHub (`ReviewPullRequest`):
  - Overview: the description, the conversations, the review box and merge (`PullRequestPanel` with `variant="overview"`).
  - Commits: the newest 100 commits from the PR query, the newest first.
  - Checks: `ChecksPanel` on the left, the job log on the right.
  - Files changed: `PullRequestFileList` on the left. `PullRequestFilesStream` on the right shows all files in one stream, with `@pierre/diffs` (`PatchDiff` in a `Virtualizer`).
    - `shared/patch.ts` makes a full patch from the hunks that GitHub sends. A file without a patch loads both versions (`MultiFileDiff`).
    - Each file can collapse. Viewed files start collapsed, and a file collapses when the user marks it as viewed.
    - Review threads, pending comments and the comment box are line annotations. The "+" in the gutter starts a comment.
    - A click in the file list opens the file and scrolls to it. The Unified/Split choice is in localStorage.
    - The worktree panel still uses `DiffView` (Monaco) for one file.
  The counts come from the PR query (`commitCount`, `checkCount`, `changedFiles`). The selected tab is kept in localStorage.
- Code navigation (`ReviewCheckouts`, main, and `review-checkout-store`, page):
  - The page asks for a local copy of the PR only when the user needs it: ⌘-click on a name in a diff, the file
    button in a file header, or "All files" above the file list.
  - The copy is a detached git worktree at the head commit: `~/.shipwarden/review/<owner>/<name>/pr-<number>`.
    It belongs to the project repository whose "origin" is the GitHub repository (`localClone`). The user's clone
    gets no branch. A fetch of `refs/pull/<number>/head` gets the commit, also for a PR from a fork.
  - Without such a project, the page asks first. Then ShipWarden clones to `~/.shipwarden/review/<owner>/<name>/repo`
    with `--filter=blob:none`, so git gets file contents only for the commits that the user opens.
  - Git runs with no hooks, with no Git LFS downloads and with no password prompt. A new head commit moves the
    worktree with `checkout --force`. Untracked files (for example `node_modules`) stay.
  - `review-checkouts.json` (user data) keeps the copies. A copy that the user did not open for 7 days goes away
    at the next start. A clone of ShipWarden goes away with its last copy.
  - The sidebar and the phone do not show these worktrees. `knownWorktree` accepts them, so the file, watch and
    protocol calls work.
  - The page adds the copy as an extra root of `LspBridge` with its own opener (`addRoot`). "Go to definition" into
    another file of the copy opens it in the code pane of the review, not in a worktree tab.
  - ⌘-click uses `onTokenClick` of `@pierre/diffs`. Only the new side works, because the copy has only the head
    commit. The code pane opens the file at the name and runs Monaco's "Go to Definition" after the server has the file.
  - The code pane is a read-only Monaco editor with a "Back" list. "All files" shows `FileExplorer` on the copy.
  - When the review closes the PR, the page closes the models of the copy and stops its language servers. The copy stays.
- Merge shows only for the user's own PRs. "Send to agent" is not available, because the PR has no worktree.
- Images: an image of a private repository is a `github.com/user-attachments` link that works only with a GitHub login
  session. The PR query also gets `bodyHTML`, which has signed `private-user-images` URLs (valid for a few minutes).
  `signedImageUrls` and `withSignedImages` put these URLs into the description, reviews and comments.

#### Dashboard

- The app starts on the Dashboard (the sidebar item above "Agents"). Its badge counts the items that need the user.
  `dashboard-store` loads the items for the whole app every 5 minutes, so the badge is correct in all views.
- GitHub (`dashboardPullRequests` first, then the slow `dashboardComments`), from each GitHub provider in its scope.
  The results of all providers merge, without duplicates:
  - Review requests: `is:open draft:false review-requested:@me`.
  - The user's open PRs with an action: changes requested, CI failing, merge conflicts, or ready to merge (`myPullRequestReasons`).
  - New comments: light searches (`author:@me`, `commenter:@me`, `reviewed-by:@me`, updated in the last 7 days) give the PRs.
    The comments come from `nodes(ids:)` in batches of 10, only for PRs whose `updatedAt` changed. The service keeps the
    rest in memory. Heavy searches with comments made GitHub fail with 502 and the secondary rate limit.
  - `newComments`: from other people, not bots, in the last 7 days, and after the user's own last comment on the PR.
- Task managers with the `activity` capability answer `activity/list` (see the protocol). ClickUp reads the comments of
  the assigned tasks that changed, and keeps them by the task's `date_updated`. ClickUp has no inbox API, so mentions
  on other tasks are not found.
- Seen comments: `seen.json` in the user data folder (`SeenStore`), keys `gh:<node id>` and `task:<connection>:<id>`.
  Nothing goes to GitHub or ClickUp. A comment is seen when it shows in the PR panel or a diff, when its task opens,
  when it opens on the Dashboard, or with "Mark as seen".
- Settings › Dashboard: hidden authors (`dashboardHiddenAuthors`), for example accounts of automations, and hiding
  rules (`dashboardHiddenRules`): an optional author and a text match ("starts with", "contains" or a regular expression
  with the "i" flag). `isHiddenComment` applies both. The filter button on a Dashboard comment fills in a new rule with
  the fixed start of the comment (`fixedStart`: the words before the first word with a digit). The form shows which
  comments on the Dashboard the rule hides before the user adds it.

Next:

- Markdown for PR descriptions and comments.
- PR and CI state in the worktree list.

### Mobile (goal 5)

The iPhone app is in `ios/` (SwiftUI, iOS 17). It connects to the main process of the desktop app. The API types
are in `src/shared/remote.ts` and again in `ios/ShipWarden/Models.swift`. Change both together. A contract check
finds a difference: the unit tests write sample JSON from the TypeScript types to `ios/ContractFixtures`, and
`npm run check:ios-contract` decodes the samples with `Models.swift` and encodes them again. After a change to
`remote.ts`, run `UPDATE_CONTRACT_FIXTURES=1 npm test` and then the check.

- **Server.** `RemoteServer` (`src/main/remote/`) is an HTTPS server on all interfaces, port 7429 by default. It runs
  only while Settings › Mobile has it on (`settings.remote`). It runs in the main process, or in the background helper
  when that setting is on (see "Background helper"). Only one process listens on the port.
- **Certificate.** At the first start, `ensureTlsIdentity` makes a P-256 key and a self-signed certificate with
  `/usr/bin/openssl` (`remote-key.pem`, `remote-cert.pem` in the app data folder). The phone accepts only the
  certificate with the SHA-256 fingerprint from the pairing code. A new certificate needs a new pairing.
- **Pairing.** "Pair a phone" makes a random code for 10 minutes. The QR code contains
  `shipwarden://pair?name=…&h=<hosts>&p=<port>&fp=<fingerprint>&c=<code>`. The hosts are the `.local` name and the IPv4
  addresses, so a VPN such as Tailscale also works. The phone sends the code to `POST /v1/pair` and gets a random
  token. The code works one time and stops after 5 wrong codes. `remote-devices.json` keeps only the SHA-256 hash of
  each token. "Remove" stops the token at once and closes the streams of that phone.
- **API.** All requests except the pairing need `Authorization: Bearer <token>`.
  - `GET /v1/state`: the projects, repositories, worktrees (with task links and pull requests) and agents.
    The pull requests of a repository stay for 60 seconds (`RemoteSnapshotBuilder`).
  - `GET /v1/events`: server-sent events. `agents` sends the agent list after each change (200 ms debounce).
    `snapshot` sends the full state after each connect of an SSH host.
  - `GET /v1/sessions/<id>/screen`: server-sent events. `screen` sends the screen, `exit` the end of the agent.
  - `POST /v1/sessions/<id>/input`: `{ text, key, submit }`. Only agent sessions accept input. A phone cannot type
    in a shell.
  - `POST /v1/pull-requests/approve`: `{ worktreePath, number, headSha, body }`. The worktree must be in a project.
    The head SHA makes GitHub refuse the approval when the branch has newer commits.
  - `GET /v1/automations/pending`: `{ runs }`, the automation runs that are waiting for approval (`pendingRemoteRuns`).
    The process reads the run file.
  - `POST /v1/automations/runs/<id>/approve` and `.../skip`: the answer goes to the owner of the automation lock. The
    helper engine answers at once. The app sends it to the page (`automations:answerRun`). A run that is not pending
    gets 409. Without a window and without the helper engine, the answer gets 503.
  - `GET /v1/start/options`: `RemoteStartOptions`, the choices of the start screen: the repositories of the projects,
    the agents (with the model, `canSetModel`, and the budget wait), and the open tasks without a worktree of the
    list that the Tasks view selected last. The page reads the tasks from its cache (`phone.tasks`).
  - `POST /v1/agents/start`: `RemoteStartRequest` (`repoPath`, a `task` or a `prompt`, and optional `branch`,
    `agentId`, and `model`). `RemoteStarter` (`src/main/remote/remote-start.ts`) checks the values, the repository,
    the agent, and the usage budget (409 with the wait text). The app sends the start to the page (`phone.start`
    through `CliPageBridge`), which uses the start code of "Start in worktree" (`startTaskQuietly`,
    `startInNewWorktree`). The answer comes when the agent session runs. The prompt goes to the agent after that, so a
    question of the new agent (for example folder trust) does not block the answer. The answer has the new agent and
    the new worktree (`RemoteStartResult`). The phone adds both to its lists and does not load them again.
  - Each stream gets a comment every 15 seconds, so the phone finds a dead connection.
- **SSH hosts.** The snapshot has the repositories on SSH hosts, with their `sw-ssh://` paths. `RemoteRepo.host` and
  `RemoteRepoChoice.host` have the name of the host.
  - The snapshot waits at most 5 seconds for a host. A host that does not answer shows its last known worktrees.
  - The helper remembers the worktrees of the hosts from each snapshot of the app (`RemoteSnapshotBuilder.merge`). It uses
    them after the app closes, and also when a new app is not connected to the hosts yet.
  - A start on a host that is not connected gets 409 with the state of the host. Input for an agent on such a host also
    gets 409 (`checkInput`), because the host drops the input without an error.
  - After each connect of a host, `RemoteServer.hostConnected` loads the open screens of the host again, because the
    process can miss output. It also ends the screens of the agents that stopped, and starts the wait of 10 seconds for
    each agent that began to wait after the start of the phone server.
- **Permissions.** A paired phone has `canStartAgents` in `remote-devices.json`. A new phone does not. The switch
  "Start agents" in Settings › Mobile changes it (`remote:setDevicePermissions`, through `RemoteControl` to the owner
  of the server). Without it, the two start routes answer 403.
- **Screen.** `ScreenMirror` runs the output of a session through a headless xterm.js (`@xterm/headless`): first the
  replay, then the live chunks with a larger sequence number. A snapshot has 150 lines of scrollback and the screen,
  as runs of text with colors and styles. It goes out at most every 150 ms, and only when it changed. A mirror
  exists only while a phone shows the agent, and 30 seconds after.
- **Size.** The mirror needs the size of the terminal. The PTY host keeps `cols` and `rows` in each session. For a
  session of an older host, the main process uses the last size from the page.
- **Input.** The text and Enter go in separate writes, 120 ms apart. Claude Code takes text and Enter in one chunk
  as a paste, and Enter in a paste adds a new line. Text with a new line goes in a bracketed paste when the program
  turned it on. The arrow keys follow the application cursor mode.
- **Phone.** The app tries all hosts at the same time and uses the first that answers with the pinned certificate.
  It connects again after a failure (1 s, then up to 15 s) and when it comes to the foreground. The token is in the
  keychain (`AfterFirstUnlockThisDeviceOnly`). The system Camera opens pairing links through the `shipwarden` URL
  scheme.
- **Push notifications.** iOS stops the connections of an app in the background, so the phone gets a push notification
  through the push relay (`relay/`, see [relay/README.md](../relay/README.md)). Settings › Mobile has the switch "Send
  push notifications" (`settings.remote.notifications`, off by default) and the relay address
  (`settings.remote.relayUrl`). The default address is the placeholder `DEFAULT_PUSH_RELAY_URL`
  (`https://shipwarden-relay.invalid`), and ShipWarden sends nothing to it (`activeRelayUrl`).
  - `GET /v1/push/config`: `RemotePushConfig`, `{ enabled, relayUrl }`. The phone registers only when `enabled` is true.
  - `POST /v1/push/register`: `RemotePushRegistration` (`relayUrl`, `ticket`, `key`). The phone got the ticket and the
    push key from the relay (`POST /v1/register` of the relay) with its device token. `remote-devices.json` keeps them
    with the device. The Mac never gets the device token. `DELETE /v1/push/register` removes them, for example when the
    user does not allow notifications on the phone.
  - **Agent needs input.** `NeedsInputPush` (`src/main/push/push-notifier.ts`) watches the agent states in the process
    that runs the phone server (the app or the helper), so a phone gets each notification one time. An agent that
    waits for 10 seconds (`NEEDS_INPUT_DELAY_MS`) sends one notification for each wait. A different state ends the wait.
  - **Approvals.** The process that runs the automations sends "Automation is waiting for approval" for a new pending
    run: the app in the `automations:claim` handler, the helper through `HeadlessEngine.onPending`.
  - **Sender.** `PushSender` reads the settings and `remote-devices.json` for each notification, because the app and the
    helper both write the file. It sends to each phone with a ticket of the current relay (`relay-client.ts`). The
    request waits for the trusted certificates of Settings › Network (`networkReady`). A `410` answer of the relay
    removes the ticket of the phone. "Send test" in Settings › Mobile sends the kind `test` (`remote:testPush`).
  - **Payload.** The relay makes the title from the kind. The notification has the folder name of the worktree, the
    kind, and the agent ID or the run ID. A tap on "Agent needs input" opens the agent. A tap on an approval opens the
    Agents tab, which shows the pending runs at the top.

#### Background helper

The setting "Keep agents and phone access running when ShipWarden is closed" (`settings.remote.keepRunning`, off by
default) runs the phone server in a background helper. The page asks before it turns the setting on.

- **Program.** `src/main/helper/main.ts` is a third entry of the main build (`out/main/helper.js`), next to the PTY host.
  Electron's Node runtime runs it (`ELECTRON_RUN_AS_NODE=1`). It does not load Electron.
- **Launch agent.** The setting writes `~/Library/LaunchAgents/dev.shipwarden.helper.plist` and loads it with
  `launchctl bootstrap gui/<uid>`. launchd starts the helper at login (`RunAtLoad`) and after a stop (`KeepAlive`).
  `AbandonProcessGroup` keeps the PTY host alive when launchd stops the helper. The arguments are the app data folder
  and the app version. Off: `launchctl bootout` and the app removes the plist. The app does not change the launch agent
  for any other reason. At each start with the setting on, the app writes the plist again when the app path or the
  version changed.
- **Agents.** The agents already run in the PTY host, outside the app. The helper connects to the PTY host as a
  second client, with the same `PtyHostClient`. While the helper is connected, the PTY host does not stop. The helper
  has its own `ShellAgents` scan.
- **Handoff.** `RemoteControl` (main process) selects the owner of the server (`remoteOwner`): the helper when the
  setting is on and the app has a connection to the helper socket, else the app. Before the helper gets the settings,
  the server of the app stops, so the port is free. When the helper stops, the app runs the server again and tries to
  connect each 3 seconds. Each server of the app is new and reads `remote-devices.json` again.
- **Versions.** The helper sends a hash of its script (`hello`). When the hash is not the hash of the app's
  `helper.js` (for example after an update), the app restarts the helper one time (`launchctl kickstart -k`).
- **Data.** While the app is open, the helper asks the app for the snapshot, for approvals, and for the starts of the
  phone (`startOptions`, `startAgent`), so the phone gets the pull requests and the tasks. The app sends the HTTP
  status of an error as the JSON-RPC error code.
- **Starts.** When no app is connected, or the app has no window (status 503), the helper starts the agent itself:
  `HelperAgents.startInNewWorktree` with the agent and the model. It checks the usage budget with its own
  `UsageService`, which loads only for a start screen or a start and only when Settings › Agents has a budget. A start
  on a task needs the app, because only the page has the task lists. While the app is closed, the helper reads `projects.json`, `settings.json` and `task-links.json`
  again for each snapshot, and runs `git worktree list`. It shows no pull requests then, and an approval gets 503.
- **SSH hosts.** `HelperHosts` (`src/main/helper/helper-hosts.ts`) has a `WorkspaceHostRegistry` with the local host and an
  `SshWorkspaceHost` for each host of `hosts.json` with a known CPU type. The phone, the automations, and the task queue use
  the SSH hosts. Slack sees only the repositories of this Mac.
  - **Permission.** The helper connects only when `settings.remote.connectHosts` is on. It reads the setting before each
    connect. The dialog of `keepRunning` names the SSH connections and turns both settings on. A user who turned
    `keepRunning` on before this setting existed did not agree, so the setting is off for that user. Settings › Mobile
    then shows it as a switch with its own dialog.
  - **Owner.** `hostOwner` selects the process with the connection: the app while it is connected to the helper socket,
    else the helper. The helper closes its connections at the `hello` of the app, before it answers. It connects 30
    seconds after its start, or after the last app disconnects (`HOST_HANDOVER_MS`), and reads `hosts.json` again.
  - **App start.** `HostSettings.start` waits for `releaseHelperHosts` before the first connection. Else the app sees the
    helper as another app on a runtime of an older build, and does not show the sessions of that runtime. Without a
    helper, there is no wait. With a helper that does not answer, the wait is 2 seconds. When the helper closes its links
    during the search for older runtimes, it also closes the link to the runtime that it is checking (`discoverOutdated`).
  - **Both connected.** Both processes can be connected to one runtime for a short time. Both then get the output and can
    send input. The helper sends `background` in `hello`, so the runtime sends the MCP messages and the CLI requests only
    to the app. While only the helper is connected, the agents get the "not connected" error.
  - **One login.** Both processes use the same `ControlPath` in `<app data>/ssh`, so one ControlMaster serves both. The
    master stays open for 10 minutes without a channel, which is longer than the handover. A host with agent forwarding
    on is the exception (see the next item).
  - **No agent forwarding.** The helper connects with `ForwardAgent=no`, also when the host setting is on
    (`withoutAgent`). It starts at login, so root on the host could else use the keys of the Mac all day. While the app
    is closed, `git push` over SSH with the keys of the Mac does not work on the host. A session that the helper starts
    has no SSH agent, also after the app opens. The helper sends no agent key to `swr connect`, so a late connect of
    the helper cannot remove the agent link of the app. The `ControlPath` includes the forwarding, so the helper makes its own
    master for such a host. When the host needs a password or a one-time code, the helper cannot connect to it, because
    "Connect in terminal" makes only the master of the app.
  - **Phone.** `HostSessions` (`src/main/helper/host-sessions.ts`) gives the sessions on the hosts to the phone server.
    While the app is open, the list, the replay, and the input go through the app (`hostSessions`, `hostReplay`, and
    `hostWrite`). The app sends the events of these sessions to the helper (`RemoteControl.hosts`), so the screens and
    "Agent needs input" work. While the app is closed, the helper uses its own connections. While a
    host is not connected, the phone shows its last known sessions, and input gets 409. `markAwaySessions`
    (`src/main/remote/remote-hosts.ts`) marks these sessions in both processes: the phone gets no agent state, and the
    message of the agent is the reason, for example the missing permission. The input and a new screen find their session
    with `findSession`, which reads the sessions of the Mac first. So a slow host does not delay an agent on the Mac.
  - **Prompt of a new agent.** `PhonePrompts` (`src/main/helper/phone-prompts.ts`) keeps the prompt of an agent that the
    helper started for the phone. It waits for up to 30 minutes while the agent asks a question or the host is not
    connected. Each try uses the process that has the hosts, so the prompt also arrives after the app opens. The phone
    shows the wait as the message of the agent. After a failure, the phone gets "Agent needs input", and the Mac shows a
    notification when the "Automations" notifications are on. A stop of the helper loses a prompt that is waiting.
  - **App without a window.** The app then has the hosts, but no page can start an agent. A start on a host gets 503. A
    start on this Mac runs in the helper. The helper also has the automation lock then, because the app wants the lock
    only while a window is open. `HelperHosts.links` gives "offline" for each host, so the runs and the queue items on a
    host wait until the app quits or opens a window.
  - **Reconnect.** The helper has no `powerMonitor`. It uses the ping, the network watch, and the retry times of the app.
    After a sleep without a network change, the ping finds a dead link in about 40 seconds.
- **Automations.** `HelperAutomations` (`src/main/helper/helper-automations.ts`) runs the automations and the task queue
  while the helper holds the automation lock (see [Automations](#automations)). Only these requests go out: the
  branch summaries and the checks of GitHub, and the HTTP actions. They use the trusted certificates of
  Settings › Network, which the helper applies at its start.
- **Security.** The pairing, the tokens, the certificate and the bind address do not change. The helper uses the same
  `RemoteDevices` file and TLS identity in the app data folder. The helper socket is a Unix socket with mode 0600,
  like the PTY host socket. Only processes of the user can connect.
- **Logs.** The helper writes to `<app data>/helper.log`.
- **Push.** While the helper runs the phone server, it sends "Agent needs input". While it runs the automations, it
  sends the approvals. See "Push notifications" in [Mobile](#mobile-goal-5).
- **Next steps.** Pull requests and approvals while the app is closed (the helper needs the review providers and the
  tokens without Electron `safeStorage`). The CLI socket in the helper.
