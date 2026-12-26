# Design: remote worktrees on SSH hosts

Plan item 2.4. Status: phase 1 is done (pull requests #348 to #357). Phase 2 is done (pull requests #363 to #367, and
the docs). Phase 5 is done (pull requests #369 to #373, and the docs). Phase 3 is done (pull requests #382 to #384, and
the docs). Phase 4 is done (pull requests #386 to #388). Phase 6 is done (pull requests #389 to #391, and the docs). So
all phases are done. Each phase in "Phased delivery" is a separate set of pull requests. The user guide is
[remote-hosts.md](remote-hosts.md).

## 1. Summary

A repository can live on an SSH host, for example a large Linux server. ShipWarden copies a small runtime to the host.
The runtime runs the terminals, the agent hooks, git, the file access, and the language servers on the host. The app
on the Mac talks to the runtime through one SSH connection. The runtime uses the JSON-RPC protocol of the PTY host
today, with more methods.

The main decisions:

- The runtime is a single-file Node bundle, a pinned Node binary, and a node-pty addon that ShipWarden builds for Linux
  x64 and arm64. The host needs no Node, no npm, and no compiler.
- The app uses the system `ssh` with a ControlMaster. It reads `~/.ssh/config`, the SSH agent, and the known hosts as
  the user's own `ssh` does. ShipWarden adds no SSH library.
- The app and the runtime talk through the stdin and stdout of one `ssh` command. Nothing listens on a TCP port, on
  the host or on the Mac.
- On Linux, a transient systemd user unit keeps the runtime alive. A `setsid` process is the fallback.
- A `WorkspaceHost` interface hides the place of a worktree. The local code implements it with the classes of today.
  The SSH code implements it with a JSON-RPC proxy to the same classes on the host.
- Agents on the host reach the MCP server and the `shipwarden` CLI through stdio shims and Unix sockets of the runtime.
  The runtime sends the calls to the app.
- The first useful slice is terminal-only remote worktrees: create a worktree on the host, run agents in it, and see
  their state.

## 2. Goals, non-goals, and user stories

### Goals

- Run agents in git worktrees on a Linux machine with more CPU, memory, or disk than the Mac.
- Keep the agents alive when the Mac sleeps, the link drops, or the app quits.
- Show remote worktrees in the same sidebar, tabs, and views as local worktrees. A remote worktree has a host badge.
- Use the SSH setup that the user has today: keys, the SSH agent, `~/.ssh/config` (with `ProxyJump`), and the known
  hosts.
- Install nothing as root. Open no port on the host.

### Non-goals (for this plan item)

- macOS or Windows hosts. A macOS host can reuse the launchd code later.
- Hosts with musl (Alpine) or a glibc older than 2.28 (for example CentOS 7).
- A shared host where more users share one ShipWarden runtime. Each SSH user gets a separate runtime.
- Copy of the user's agent logins, API keys, or GitHub token from the Mac to the host.
- Sync of a local worktree to a remote worktree. A repository is local or remote, not both.
- Cloud VMs that ShipWarden makes itself. That is the "Cloud worktrees" idea of the plan, after 2.4.
- A password store in ShipWarden. The user types a password or a one-time code in a terminal tab (see "Authentication and known hosts" in section 5).

### User stories

1. As a user with a Linux build server, I add the host `build-1` from my `~/.ssh/config` in Settings › Hosts.
   ShipWarden checks the host and shows "Ready".
2. I add the repository `/home/me/src/api` on `build-1` to a project. The sidebar shows it with a host badge.
3. I start a Claude Code agent in a new worktree of that repository. The worktree is on the host. The agent runs on the
   host, and its tab shows "Agent is working".
4. I close the laptop and go home. The agent continues to work. When I open the laptop, the tab connects again and
   shows the output that I did not see.
5. The agent asks for a permission. The tab shows "Waiting for approval", as for a local agent.
6. I open the Changes tab of the remote worktree, read the diff, and commit. (Phase 2.)
7. I open a file in the editor, change it, and use go to definition. (Phases 3 and 4.)
8. The agent calls the ShipWarden MCP tool `get_task`. The tool works, as for a local agent. (Phase 5.)

## 3. The code today

This section lists the facts that the design builds on.

### PTY host (`src/main/pty-host/`)

- `main.ts` is a separate bundle entry (`pty-host` in `electron.vite.config.ts`). Electron runs it as Node with
  `ELECTRON_RUN_AS_NODE=1`.
- `PtyHostServer` listens on a Unix socket (mode 0600) and speaks JSON-RPC with `vscode-jsonrpc`
  (`SocketMessageReader` and `SocketMessageWriter`). Methods: `hello`, `create`, `list`, `replay`, `kill`,
  `killWorktree`, `shutdown`, `write`, and `resize`. Events: `data` (with a sequence number), `exit`, and `agentState`.
- `PTY_HOST_PROTOCOL` and a `buildId` (a hash of the host script) version the host. Each build has its own socket. An
  outdated host keeps its running sessions, gets no new sessions, and stops when it has no running sessions.
- The host stops after 10 seconds with no app and no running session (`checkIdle`).
- `TerminalManager` runs `node-pty`. `OutputBuffer` keeps the last 1 MiB of each session, so `replay` can send it again.
- `host-launch.ts` starts the host through a launchd job, so a force quit of the app does not stop it. This is macOS
  only.
- The PTY host also runs the agent `HookServer` on a second Unix socket (`.hook`).

### Background helper (`src/main/helper/`)

- `helper/main.ts` is a second bundle entry. A launch agent (`launch-agent.ts`, `helperPlist`) starts it at login.
- `headless-agents.ts` (PR #257) already has small interfaces for the services that it uses: `HelperTerminals` (the
  shape of `PtyHostClient`) and `HelperWorktrees` (the shape of `GitWorktreeService`). These interfaces are the model
  for `WorkspaceHost`.

### Worktrees, git, and files

- `GitWorktreeService` (`worktrees/git-worktree-service.ts`, 650 lines) has one private `git()` runner with
  `execFile('git', …)`, plus `fs.stat`, `fs.access`, and `fs.realpath`.
- `GitChangesService` (`git/git-changes-service.ts`, 852 lines) has one `spawn('git', …)` runner and about 30 public
  methods. Each method takes the worktree path as its first argument.
- `git/checkpoints.ts` has free functions with their own `spawn('git', …)` runner.
- `FileService` (`files/file-service.ts`) uses `fs` and `git grep`. `FileWatcher` uses a recursive `fs.watch`.
  `createFileProtocolHandler` serves media files to the `shipwarden-file:` protocol.
- All of these classes take paths as arguments and use no Electron API. They can run in a plain Node process.

### LSP (`src/main/lsp/`)

- `LspManager` starts each language server with `spawn` and stdio, and speaks JSON-RPC with
  `StreamMessageReader` and `StreamMessageWriter`. It forwards some notifications to the page.
- `ServerInstaller` installs rust-analyzer, basedpyright, and gopls into a folder of the app.

### Agent hooks (`src/main/agents/`)

- `HookServer` listens only on a Unix socket, with a random token. The comment in the file explains why: security
  tools read plain HTTP on 127.0.0.1.
- The hook commands (`src/shared/agents.ts`) run `curl --unix-socket "$SHIPWARDEN_HOOK_SOCKET"`. So the host needs
  `curl`.
- `writeAgentHookFiles` writes the Claude Code, Codex, Gemini CLI, and opencode hook files, and the zsh and bash
  integration. It uses only `fs`.

### MCP server (`src/main/mcp/`)

- `McpHttpServer` uses the Streamable HTTP transport on `127.0.0.1`. `McpTokens` gives each agent session a token that
  identifies its worktree. The token file keeps only hashes.
- The MCP config file of a session is in the app data folder on the Mac. An agent on the host cannot read it, and it
  cannot reach `127.0.0.1` of the Mac.

### CLI (`src/main/cli/`, PR #256)

- `CliServer` reads one JSON line from a Unix socket (mode 0600) and checks a token. `CliHost` writes the socket path
  and the token to `~/.shipwarden/cli.json`.
- `CliServer` and `CliActions` use no Electron API.

### How many call sites move

A rough count with grep in `src/main` (files without tests):

| Area | Count |
|---|---|
| Files that import `child_process` | 38 |
| Files that import `fs` | 64 |
| Files that run `git` with `execFile` or `spawn` | 13 |
| Calls to `gitChanges.*` from IPC, services, MCP, CLI, review, compare, plans, PR groups, automations, and remote | 27 |
| Calls to `worktrees.*` from the same folders | 31 |
| Calls to `terminals.*` | 25 |
| Calls to `files.*` and `fileWatcher.*` | 16 |
| Calls to `lsp.*` | 7 |
| Calls to the checkpoint functions | 3 |

So about **110 call sites** must go through `WorkspaceHost`. Most `fs` users (stores for settings, tasks, notes, and
automations) stay local and do not move. The 13 files that run `git` are the worktree, changes, checkpoint, file,
review checkout, and project services, plus five review providers that read the remote URL. Each of them moves behind
`WorkspaceHost` or gets its git output from it.

## 4. The runtime on the host

### What it contains

The runtime is one new bundle entry, `src/main/host-runtime/main.ts`. It imports the code of today and runs it on the
host:

| Part | Code that it reuses |
|---|---|
| Terminals | `TerminalManager`, `OutputBuffer` |
| Agent hooks | `HookServer`, `agentStateFromHook`, `writeAgentHookFiles`, shell integration |
| Worktrees | `GitWorktreeService` |
| Git changes and checkpoints | `GitChangesService`, `git/checkpoints.ts` |
| Files | `FileService`, `FileWatcher`, a range read for media files |
| LSP proxy | The `spawn` and stdio part of `LspManager`, and `ServerInstaller` |
| MCP and CLI relay | New: a Unix socket for the stdio shims, see section 7 |

The runtime has three commands:

- `swr daemon <socket>`: the long-lived process. It is the PTY host server with more methods.
- `swr connect <socket>`: a bridge. It connects to the daemon socket and copies bytes between the socket and its own
  stdin and stdout. When no daemon listens, it starts one first. The app runs this command through SSH.
- `swr mcp` and `swr cli`: the stdio shims for agents (section 7).

### How ShipWarden packs it

Options:

| Option | For | Against |
|---|---|---|
| A. Use the Node of the host | Small upload | Many servers have no Node, or an old Node. node-pty needs a compiler and Python on the host. |
| B. Node single executable application (SEA) | One file | node-pty is a native addon. SEA cannot load it from the blob, so a second file is still necessary. The SEA build is experimental. |
| **C. A pinned Node binary, the bundle, and a prebuilt node-pty** | No compiler and no Node on the host. The same Node version everywhere. | About 30 MB to upload one time per Node version |

**Decision: option C.** The package for each architecture is a `.tar.gz` file with this content:

```text
shipwarden-runtime-<version>-linux-<arch>/
  bin/node              Node 24 LTS, the official linux-<arch> binary
  bin/swr               a sh script: exec "$(dirname "$0")/node" "$(dirname "$0")/../runtime.js" "$@"
  runtime.js            the bundle (vscode-jsonrpc and the shared code inside)
  node_modules/node-pty/  lib/ and build/Release/pty.node for this arch
  manifest.json         version, buildId, Node version, protocol, SHA-256 of each file
```

node-pty 1.1 has prebuilds only for macOS and Windows (`node_modules/node-pty/prebuilds` has `darwin-*` and
`win32-*`). So a CI job builds `pty.node` for Linux:

- It runs in a container with glibc 2.28 (for example `almalinux:8`), so the addon loads on Debian 10, Ubuntu 20.04,
  RHEL 8, and newer.
- It builds against the headers of the pinned Node version (`node-gyp rebuild --target=<version>`).
- It runs on `ubuntu-24.04` for x64 and on `ubuntu-24.04-arm` for arm64. Both are GitHub hosted runners, so no
  emulation is necessary.
- The job also runs a smoke test: it starts `node -e "require('node-pty').spawn('sh', ['-c', 'echo ok'])"`.

The Release workflow attaches the two packages to the GitHub release, with their SHA-256 in `shipwarden-update.json`.
`scripts/host-runtime/package.sh` and `.github/workflows/host-runtime.yml` do this work. `docs/RELEASING.md` tells how.

### How the app gets it

- The DMG does not contain the packages. They add about 60 MB, and most users never add a host.
- When the user adds the first host of an architecture, the app downloads the package of its own version from the
  GitHub release. The download uses the CA certificates of Settings › Network (`TrustedCertificates`), because a work
  VPN can inspect TLS. The app checks the SHA-256 and keeps the package in `<app data>/host-runtime/`.
- The app checks the full package one time, and keeps a trust record next to it (`<package>.manifest.json`): the
  SHA-256 and the size of the file, where the trust comes from, and the manifest. A connect compares only the manifest
  with the host. The app reads the full package (with the Node binary, about 100 MB) only
  when it sends a build. The unzip and the zip run in the thread pool of Node, so the window and the terminals do not
  stop.
- A development build (`npm run dev`, `app.isPackaged` is false) does not download. It uses the package in
  `dist/host-runtime/` of the checkout, so the host gets the runtime code of the checkout. A release does not change
  the version in `package.json`, so a download would get an older runtime. Run `npm run runtime:package -- <x64|arm64>`
  to make the package. The script needs Docker, and it keeps the node-pty addon in a local cache
  (`~/.cache/shipwarden/host-runtime/`). After a new package, check the host again. The app uses the new file.
  `HostRuntimeStore` gets the folder as `localFolder`.
- The host downloads nothing. Many build servers cannot reach GitHub, but SSH from the Mac always works.
- When the download fails, the error names the package file, the release page, and the folder
  `<app data>/host-runtime/`. The user downloads the file in a browser, puts it into that folder, and then checks the
  host again. The app sends the package to each host and runs it as the daemon, so it uses a copied file only when it
  can trust it:
  1. The app checks the version, the CPU type, and the SHA-256 of each file against the `manifest.json` of the
     package. This check finds a damaged file. It does not prove where the file comes from, because a changed package
     can have a matching manifest.
  2. The app compares the SHA-256 of the file with `shipwarden-update.json` of the release. When it is another file,
     the app deletes it and downloads the package of the release.
  3. When the app cannot reach the release, it shows the SHA-256 and the build ID of the file
     (`RuntimeUnverifiedError`). The user compares the SHA-256 with the release page, and then confirms the package
     (`HostRuntimeStore.trust`). The app uses the file only after this confirmation.

  The app has no button to install a package from a file. Settings › Hosts must show the SHA-256 and the confirmation.
  Until it does, the app cannot use a copied file when it cannot reach GitHub.
- `HostRuntimeStore` (`src/main/hosts/runtime-store.ts`) does this work.

### Where it lives on the host

```text
~/.shipwarden/host/
  node/<node version>/bin/node           shared by the builds with the same Node version
  language-servers/<server>/             the language servers that the app uploads
  runtime/<buildId>/                     runtime.js, bin/swr, node_modules/node-pty, manifest.json
    bin/node                             a link to ../../../node/<node version>/bin/node
  run/                                   sockets (mode 0700 folder)
    runtime-v<protocol>-<buildId>.sock
    runtime-v<protocol>-<buildId>.hook
    relay-<buildId>.sock                 MCP and CLI shims
  agents/                                hook files and shell integration of the runtime
  token                                  the token that each app sends in `hello` (mode 0600)
  logs/runtime-<buildId>.log
~/.shipwarden/worktrees/                 the default worktree folder, as on the Mac
```

Linux accepts a socket path of at most 108 bytes. When `~/.shipwarden/host/run` makes a path too long, the runtime uses
`/tmp/sw-<uid>-<hash>/` with mode 0700. This is the same rule as `ptyHostSocketFolder`. The runtime does not use
`$XDG_RUNTIME_DIR`, because systemd removes that folder when the last session of the user ends without linger.

`swr daemon` and `swr connect` can run without a socket argument. They then use the socket of their own build in this
folder. The daemon reads the `token` file at each `hello` and refuses each other call before a correct `hello`. It
sends no events to an app before a correct `hello`, and it closes a connection with no correct `hello` after 10 seconds.

### Versions and upgrades

- `REMOTE_PROTOCOL` is a number, as `PTY_HOST_PROTOCOL`. The `buildId` is the SHA-256 of `runtime.js` and `pty.node`.
- The folder name of a build is the short build ID (16 hex characters), as in the socket names.
- The install is idempotent (`installRuntime` in `src/main/hosts/runtime-install.ts`):
  1. The app reads `~/.shipwarden/host/runtime/<buildId>/manifest.json` and the `sha256sum` of each file. If the
     manifest is the manifest of the package and the hashes match, the app sends nothing.
  2. If not, the app sends the package through `ssh host 'sh -c "… tar -xzf - -C <tmp>"'`. It sends `bin/node` only when
     `node/<node version>/bin/node` is missing or has a wrong hash. The host moves `bin/node` to the shared folder,
     links it, checks each file with `sha256sum -c`, and renames the temporary folder to `<buildId>`. The rename makes
     the install atomic.
  3. The app makes the `token` file (mode 0600) when it is missing, and sets the time of the build folder to now.
- An upgrade follows the PTY host rule. A new app connects to the runtime of its own build. A runtime of an older build
  keeps its running sessions, and the app shows them with `hostOutdated`. It stops when it has no running session.
- At each connect, `SshWorkspaceHost` lists the `runtime-v<protocol>-*.sock` files in the socket folder of the host.
  The list has each protocol from `MIN_TERMINAL_PROTOCOL` to `REMOTE_PROTOCOL`, because these protocols have the same
  terminal methods. Protocol 2 added the `git/` and `checkpoints/` groups. So a daemon of protocol 1 keeps its running
  sessions after an upgrade. For each socket of another build, it runs `swr connect <socket>` of that build (`OutdatedDaemon` in
  `src/main/hosts/outdated-daemon.ts`). Input, resize, replay, and kill of a session go to the daemon that has it.
- Two apps of different builds can use the same host login, for example a release and `npm run dev`. So the app never
  stops a daemon that another app uses:
  - The `hello` answer has `apps`, the number of connected apps. The app does not show the sessions of a daemon that
    another app uses.
  - A daemon without running sessions gets no `shutdown`. The app only closes its link, and the daemon stops after its
    idle time when no app is connected.
  - After the last session of a daemon ends, the app closes its link in the same way.
  - "Stop" in an outdated tab sends `shutdown` with `onlyIfAlone`. The daemon refuses it while another app is
    connected. A daemon that does not tell `apps` gets no `shutdown`.
- The app removes the folders of old builds when no daemon of that build runs and the folder is older than 14 days.
  The time of a folder is the time of its last install. A process of a build has the path of its `runtime.js` in
  `/proc/<pid>/cmdline`, so the app looks there. The app also removes a Node version that no remaining build links to,
  and the temporary folders of a failed install after one day.

## 5. Transport

### The SSH connection

Options:

| Option | For | Against |
|---|---|---|
| **A. The system `ssh` with ControlMaster** | It reads `~/.ssh/config`, `ProxyJump`, `Match`, the SSH agent, hardware keys, Kerberos, and `known_hosts`. One login serves many channels. No new dependency. | ShipWarden must parse the errors of a process. The ControlMaster socket path has a length limit. |
| B. An SSH library (`ssh2`) | Full control of channels and errors | A new dependency. ShipWarden must read `~/.ssh/config`, `ProxyJump`, and the agent itself, and it cannot match the user's `ssh` in all cases. |

**Decision: option A.** The app runs `/usr/bin/ssh` with these options, after the user's own config:

```text
ssh -o ControlMaster=auto
    -o ControlPath=<app data>/ssh/<hash>    (12 hex characters of the SHA-256 of the alias and the agent forwarding)
    -o ControlPersist=10m
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3
    -o ConnectTimeout=15
    -o BatchMode=yes
    -o ForwardAgent=no                     (yes when the host setting turns it on)
    -T <host alias> <command>
```

- The ControlPath does not use `%C`. `%C` has 40 characters, and `ssh` adds 17 characters while it makes the master. With
  `~/Library/Application Support/ShipWarden/ssh/`, the path is then longer than the 104 bytes of macOS. When the app data
  folder is too long for the short name too, the folder is `/tmp/sw-<uid>-ssh-<hash>` with mode 0700.
- A master keeps the agent forwarding of its first connection, and sshd gives its agent socket to each later session
  of that connection. So the hash includes the agent forwarding, and a host with agent forwarding gets its own master.
  When the user changes the setting, the app connects through the new master and stops the old master.
- `user@host:port` becomes `ssh://user@host:port`, because `ssh` does not read a port after a colon.

- `BatchMode=yes` stops each prompt for a password, a passphrase, or an unknown host key. The app never types into
  `ssh`. "Authentication and known hosts" tells what happens when a prompt is necessary.
- The user's `~/.ssh/config` stays the source of truth. ShipWarden does not write to it.
- One ControlMaster serves the main channel, the uploads, and the short commands (preflight, install). So a host with a
  second factor asks for it one time, not one time per channel.

### Stdio framing, not port forwarding

Options:

| Option | For | Against |
|---|---|---|
| **A. JSON-RPC on the stdin and stdout of `ssh host swr connect`** | Works when the admin turns off forwarding (`AllowTcpForwarding no`, `AllowStreamLocalForwarding no`). No socket file on the Mac. One process to watch. | All traffic shares one channel. |
| B. `ssh -L <local socket>:<remote socket>` | The app connects to a local socket, as for the PTY host today. | The server can forbid it. A stale socket file stays after a crash. |

**Decision: option A.** `vscode-jsonrpc` has `StreamMessageReader` and `StreamMessageWriter`, which frame messages
with `Content-Length` headers on any stream. `LspManager` already uses them. The `connect` bridge copies raw bytes,
so the daemon sees the same socket protocol as a local PTY host.

Large transfers (the runtime package, files that the user drops in, a large file read) use a second, short `ssh`
command on the same ControlMaster. So they do not block terminal output.

The methods of the `git/` and `checkpoints/` groups answer with `{ value }`. A method without a result answers `{}`, so
`undefined` and `null` stay different. When the JSON of a result is larger than 256 KiB (a big diff or the contents of
a big file), the daemon writes it to a 0600 file in `~/.shipwarden/host/bulk` and answers `{ bulk: { id, bytes } }`.
The app reads the file with a second `ssh` command (`cat` and then `rm`) and checks the size. The limit for one result
is 64 MiB. The daemon refuses a larger result, and it removes a bulk file that the app did not read in 10 minutes.

Large params go the same way. When the JSON of the params is larger than 256 KiB (a save of a big file), the app writes
it to a file in the bulk folder with a second `ssh` command. The app then sends `{ bulk: { id, bytes } }` as the only
param. The daemon checks the size, reads the file, and removes it. So a large save does not stop the terminal input and
the `hello` ping. A later save of the same file waits for the upload.

### Reuse of the PTY host protocol

`PtyHostServer` and `PtyHostClient` speak the same methods over a Unix socket today. The runtime keeps these methods
without change and adds new groups with a prefix:

| Group | Methods (examples) |
|---|---|
| (none) | `hello`, `create`, `list`, `replay`, `kill`, `killWorktree`, `shutdown`, `write`, `resize` (today) |
| `worktrees/` | `list`, `create`, `remove`, `branches`, `copyIgnored`, … (the `GitWorktreeService` methods) |
| `git/` | `status`, `contents`, `branchDiff`, `commit`, `push`, `rebase`, … (the `GitChangesService` methods) |
| `checkpoints/` | `create`, `list`, `preview`, `rewind`, `removeWorktree`, `prune` (the functions of `checkpointApi`) |
| `files/` | `listDirectory`, `readFile`, `writeFile`, `searchContents`, `watch`, `unwatch`, `readRange`, … |
| `lsp/` | `resolve`, `start`, `send`, `stop`, and the event `lsp/message` |
| `relay/` | events from the runtime to the app: `mcp`, `cli` (section 7) |
| `exec/` | `run` for a short command with an allow list (for example `uname`, `git --version`) |

To change `PtyHostClient` as little as possible, the app makes a `MessageConnection` from the `ssh` streams and gives
it to the same `HostLink` code that a socket gives today. `PtyHostClient` gets a `connect()` option. Tests already
replace `spawnHost`, so this is a small change.

`hello` gets two more fields: `platform` (`linux-x64`) and `home` (the home folder on the host).

The `lsp/` group (`LspService` in `src/main/host-runtime/lsp-service.ts`) carries the messages of the language servers:

- The app sends a language and a worktree root, never a command. The runtime finds the command in its fixed list
  (`SERVER_DEFINITIONS`). It looks in `~/.shipwarden/host/language-servers`, and then in the `PATH` of the login shell.
  `lsp/resolve` gives this command to the app, or null when the server is not installed.
- `lsp/message` has one JSON-RPC message, a part of the stderr, or the exit of a server. A message larger than 256 KiB
  goes through a bulk file, in both directions. The messages of a server stay in order.
- A server belongs to the connection that started it. When the link drops, the runtime stops the server. The app then
  reports no crash, because the server had no fault.
- When a bulk file fails, a message is lost, and the server can have old text. So the app stops the server. If the host
  answers the `lsp/stop` request, the link is up, and the app reports a crash with the reason. If not, the link is
  dropping, and the server starts again after the reconnect. A request that the app cannot send only gives an error.
- The runtime changes the `processId` of `initialize` to its own process ID. A server can stop when that process does not
  exist, and the process of the app is on the Mac.
- `SshLspTransport` (`src/main/hosts/ssh-lsp-transport.ts`) changes the URIs of the messages. The host uses
  `file:///<path>`. The app uses `sw-ssh:/<host id>/<path>`, which is the URI of the Monaco model of the file.
- `ServerInstaller` makes the Linux build on the Mac and uploads it with a second `ssh` command. The host checks the
  SHA-256 and replaces the old server. rust-analyzer comes from GitHub, and basedpyright comes from the npm registry. The
  Node of the runtime runs basedpyright. TypeScript 7 and `typescript-language-server` come from the npm registry too. gopls has no release builds, so Go on the Mac compiles it for the host.

### Authentication and known hosts

- **Keys and the SSH agent**: `ssh` reads them as usual. The app runs `ssh` with the environment of the login shell
  (`loadLoginShellPath`), so `SSH_AUTH_SOCK` is the user's agent (also 1Password or Secretive).
- **`~/.ssh/config`**: the host list in Settings › Hosts reads the `Host` lines (without patterns) of
  `~/.ssh/config` and its `Include` files, as suggestions. The user can also type any alias or `user@host:port`.
- **Known hosts**: the app does not change `StrictHostKeyChecking`. With `BatchMode=yes`, an unknown or changed host
  key fails with "Host key verification failed". The app then shows the reason and the button "Connect in terminal".
- **Passwords and one-time codes**: when `BatchMode` fails with "Permission denied", the app shows "Connect in
  terminal" too.
- **Connect in terminal** opens a local terminal tab with `ssh -o ControlMaster=yes -o ControlPersist=10m … -N <host>`.
  The user accepts the host key or types the password or the code in that tab. When the master socket exists, the app
  continues with `BatchMode=yes` through it. The tab closes when the master is ready.
- **Agent forwarding** is off (`-o ForwardAgent=no`). A setting per host can turn it on, with a warning: the agents and
  the shells in remote tabs, and each program that they start, can use the forwarded agent, and root on the host can
  use it too. Git on the host can need it for `git fetch` and `git push` over SSH. With forwarding on, the app sends
  its agent key in each `hello`. The daemon runs each request of that connection with `SSH_AUTH_SOCK` set to the agent
  link of the key (`gitAgentSocket` in `git-changes-service.ts`), so the push of the Changes tab uses the agent too.
  When git on the host cannot log in, the error tells the fix (`hostGitErrorMessage`). The background helper never
  forwards the agent, also when the setting is on (`withoutAgent` in `src/main/helper/helper-hosts.ts`).
- **Settings › Hosts** (`HostSettings` in `src/main/hosts/host-settings.ts`) adds a host to `hosts.json` and runs the
  preflight check. The page shows "Ready", or the reason and the fix, and the `loginctl enable-linger` command when
  linger is off. The connection starts only after a good check, when the app knows the CPU type of the host. "Connect in
  terminal" runs `exec /usr/bin/ssh -o ControlMaster=yes … -N <host>` in a local terminal session under the host row.
  The app runs `ssh -O check` each second. When the master is ready, the app checks the host again and connects. Remove
  stops the connection and the master (`ssh -O exit`), and removes the entry from `hosts.json`. The files on the host
  stay.
- Hosts are a setup screen, as the connections of the task managers. So they have no CLI command and no MCP tool.

### Reconnect

- The app watches the `ssh` process. When it exits, or when a `hello` ping (each 30 seconds) gets no answer in 10
  seconds, the link is down.
- The app tries again after 1, 2, 4, 8, 16, and then each 30 seconds. It tries at once after `powerMonitor` sends
  `resume` and when the network changes.
- `ServerAliveInterval=15` and `ServerAliveCountMax=3` let `ssh` find a dead link in about 45 seconds.
- After a reconnect, the app calls `list`, then `replay` for each open tab. `replay` returns the buffer and its last
  sequence number, so the tab drops the chunks that it already has. This is the same code as a window reload today.
- Each remote worktree, tab, and the host row show the state: "Connecting", "Connected", "Reconnecting", or
  "Offline". The tabs of an offline host keep their last screen and do not take input.
- A host is "Connecting" until its first connection works, and "Reconnecting" after a drop. When the 5 quick retries
  fail, the host is "Offline", and the app tries again each 30 seconds.
- `SshWorkspaceHost` (`src/main/hosts/ssh-workspace-host.ts`) does this work. `SshHosts` keeps one for each host of
  `hosts.json`, and watches the network addresses only while the app has hosts. Electron has no network event in the
  main process, so the app reads the addresses each 5 seconds.
- After each connect, also the first, the host records its sessions in the `TerminalRouter` and gives them to
  `onSessions`. The main process sends them to the page (`terminals:hostSessions`), and the page adds the sessions that
  it does not have. After an app restart or a window reload, the start list of the page does not have the remote
  sessions, because the host is still connecting. This event brings their tabs back.
- After a reconnect, the host gives the replay of each session with new output to a callback. The main process sends
  it to the page (`terminals:replayed`), and the tab shows the replay in place of its screen. Until the replay of a
  session is out, the host holds the live chunks of the session. Then the tab gets the replay first, and the chunks
  after it.
- While the host is not connected, a tab of the host shows a notice, keeps its last screen, and takes no input. The
  host also drops the input that comes from other places, for example a prompt from an automation.

## 6. Keep the agents alive on Linux

launchd is macOS only. On the host, `swr connect` starts the daemon when no daemon listens. It tries these ways in
order:

1. **A transient systemd user unit.** It works when `systemctl --user is-system-running` answers, and
   `loginctl show-user "$USER" -p Linger` says `Linger=yes`:

   ```sh
   systemd-run --user --unit=shipwarden-runtime-<buildId> --collect \
     --property=KillMode=process --setenv=… ~/.shipwarden/host/runtime/<buildId>/bin/swr daemon <socket>
   ```

   The unit is not a process of the SSH session. So the end of the SSH session does not stop it. `KillMode=process`
   lets the terminal processes live when systemd stops the unit, as `AbandonProcessGroup` does on macOS. The unit
   writes no file, so nothing stays after a reboot.
2. **`setsid` and `nohup`.** When systemd has no user manager, or linger is off, the bridge starts
   `setsid nohup swr daemon <socket> >> <log> 2>&1 < /dev/null &`. The daemon is not in the session of the SSH login,
   so it gets no SIGHUP.
   - The daemon gets the same environment as the systemd unit: `HOME`, `USER`, `LOGNAME`, and `SHELL` of the login,
     plus `PATH`, `LANG`, and `SHIPWARDEN_WORKTREES_DIR`. It does not get `SSH_AUTH_SOCK` or other variables of one SSH
     session. Else each later app on the host uses the agent of the first SSH session.
   - With logind `KillUserProcesses=yes` (the default on some distributions), the end of the last session stops this
     process. The preflight check reads the logind setting and warns: "Agents stop when you log out of the host. Run
     `loginctl enable-linger` on the host to keep them alive."

When linger is off and logind does not stop the processes, the check gives a note with the same command: without
linger, systemd does not keep the runtime.

The app does not run `loginctl enable-linger` itself. The command changes the system state, and on some hosts it needs
the password. The preflight warning tells the user the command.

tmux is not necessary. The runtime already keeps the terminals and their output buffers, as the PTY host does on the
Mac. tmux adds a dependency and a second terminal emulator in the output path.

### When the Mac sleeps or the link drops

- The daemon and the agents continue to run. The output goes to the 1 MiB buffer of each session.
- Hook events continue to arrive at the hook server of the runtime. The runtime keeps the agent state of each session.
  The `list` answer after the reconnect has the last state, so a "Waiting for approval" from the night shows at once.
- A session that outputs more than 1 MiB while the Mac sleeps loses its oldest output. The tab shows the last 1 MiB.
  The same limit applies to a local session after a window reload.
- MCP and CLI calls from agents fail while no app is connected (section 7).
- The daemon stops only when no app is connected and no session runs, after the idle time of today (10 seconds).
- Notifications: the runtime cannot send a macOS notification. When the link comes back, the app compares the old and
  the new states and sends the notifications that it missed, once per session. It sends the last agent state of each
  changed session as one agent state event, so the page shows the notification as for a live change. A session that
  ended while the link was down gets its exit event.

## 7. Agent hooks, MCP, and the CLI on the host

### Hooks

The hook server runs in the runtime, as in the PTY host today. Nothing changes for the agents:

- `writeAgentHookFiles` runs on the host at the daemon start, into `~/.shipwarden/host/agents/`.
- New sessions get `SHIPWARDEN_HOOK_SOCKET`, `SHIPWARDEN_HOOK_TOKEN`, and the shell integration variables with paths
  on the host.
- `curl --unix-socket` sends the events to the runtime. The runtime turns them into `agentState` events.
- The preflight check fails when the host has no `curl`, because no agent state shows without it.
- The app does not send the environment of the Mac to the host. The runtime gives each new session its own environment
  (`PATH`, `HOME`, and `SHELL` of the host) and the shell integration of the host (`remoteSessionEnv` in
  `src/main/host-runtime/daemon.ts`).
- The daemon can live longer than the SSH session that started it. So a session does not get the `SSH_AUTH_SOCK` of
  the daemon. Each host entry of each app install has its own agent link, `ssh-agent-<hash of the key>.sock` in the
  folder of the daemon socket (`agentSocketLink` in `src/main/host-runtime/protocol.ts`). The key is
  `<install ID>:<entry ID>` (`agentKeyOf` in `src/main/hosts/install-id.ts`). The install ID is random, and the app
  keeps it in `<app data>/install-id`. The entry ID comes from the alias, so it alone is not unique.
  - The app runs `env SHIPWARDEN_AGENT_KEY=<key> swr connect`. At each connect, the bridge points the link of the key
    to its own `SSH_AUTH_SOCK` (`updateAgentLink` in `src/main/host-runtime/bridge.ts`). Without agent forwarding, it
    removes the link of the key. The background helper sends no key here, so its connect changes no link.
  - Only when the entry forwards the agent, `SshWorkspaceHost` sends the key with each new session. The daemon gives
    the session the link of the key as `SSH_AUTH_SOCK`, and removes the key from the environment. A session without a
    key gets no `SSH_AUTH_SOCK`.
  - So `git fetch` and `git push` in a remote tab use the agent of the newest connection of its entry, also in a tab
    that is older than that connection. Two entries with the same login on the host (for example `devbox` and
    `me@devbox:22`), two Macs, and two installs on one Mac (for example `npm run dev:fresh`) have different links. An
    entry without forwarding never gets the agent of another entry, and its connect does not remove the agent of
    another entry.
- An agent command gets the hook settings files in `~/.shipwarden/host/agents/` on the host (`remoteSessionCommand` in
  `src/main/hosts/remote-sessions.ts`). It also gets the stdio MCP server (see "MCP" below).
- The "+" menu of a remote worktree shows only the agents that the last preflight check found on the host, and the
  agents that the check does not know. Without a check result, it shows all agents. The app refuses to start an agent
  that the check did not find, and the error gives the agents on the host.
- `SshWorkspaceHost` gives the sessions to the app with `sw-ssh://` paths (`cwd` and `worktreePath`), as the worktrees.
  So the tabs, `agent list`, `agent wait`, and the other operations find them with the worktree key. The runtime gets
  the paths on the host.
- The PIDs of a remote session are PIDs of the host. The process list, the agents in shell tabs, the stale shell
  closer, and the checkpoints of the app use only the local sessions.

### MCP

The MCP server stays in the app, because its tools use the app state (tasks, pull requests, the browser tab, and
approvals). An agent on the host cannot reach `127.0.0.1` of the Mac. A port on `127.0.0.1` of the host is not safe
either: on a shared host, each local user can connect to the loopback interface.

So the agent gets a **stdio MCP server** in place of the HTTP URL:

```json
{ "mcpServers": { "shipwarden": { "type": "stdio", "command": "~/.shipwarden/host/runtime/<buildId>/bin/swr",
  "args": ["mcp"], "env": { "SHIPWARDEN_MCP_TOKEN": "<token>" } } } }
```

(The app writes the full path, not `~`.)

1. `swr mcp` reads JSON-RPC lines on stdin and sends each message with the token to the relay socket of the runtime.
2. The runtime sends a `relay/mcp` request to the connected app.
3. The app gives the message to `McpHttpServer` with the token, as for an HTTP request, and sends the answer back.

Claude Code, Codex, Gemini CLI, and opencode all support stdio MCP servers. `McpTokens.issueStdio` is the stdio form
of `issue`. The token file on the Mac keeps only the hash, as today. The worktree key of a token is the `sw-ssh://`
worktree path (section 8).

Before an agent starts in a remote worktree, the app calls `mcp/writeConfig` of the runtime with the agent and the
token (`McpConfigFiles` in `src/main/host-runtime/mcp-config.ts`):

- Claude Code gets a config file for `--mcp-config`. Gemini CLI gets a copy of the hook settings file of the host with
  the server. Each file is in `~/.shipwarden/host/mcp/` (mode 0700), with mode 0600 and the full path of `swr`.
- Codex and opencode get no file. They give `SHIPWARDEN_MCP_TOKEN` from the environment of the session to `swr mcp`
  (`env_vars` of Codex, `{env:...}` of opencode). So the token is not in the command line.
- The app calls `mcp/removeConfig` when the agent exits. The runtime removes the files that are older than the maximum
  age of a token (30 days), for example when the host was not connected at the exit.

A token is valid only in the app that issued it, because `McpTokens` keeps the hashes in the data folder of that
app. Two Macs can connect to the same daemon. So the relay must send each message to the app that issued its token:

- Each host entry of an app sends `<install ID>:<entry ID>` as `appId` in `hello`. Two entries of one app can connect
  to the same daemon (the same login), so the ID names the entry too. The ID stays the same after a reconnect and after
  a restart of the app. The link to an outdated daemon sends the same ID, so the agents of an older daemon keep their
  tools after an update of the app.
- `mcp/writeConfig` records the SHA-256 hash of the token with the `appId` of the app that sent the request. The record
  file `~/.shipwarden/host/mcp/token-apps.json` has mode 0600, so the record stays after a restart of the daemon. The
  daemon removes the records that are older than the maximum age of a token.
- The relay sends a `relay: "mcp"` line to the entry of the token (`PtyHostServer.appById`). When that app is not
  connected, the agent gets the "not connected" error, not a token error of another app. A token without a record, for
  example from an older app, goes to the newest app.
- A `relay/cli` request goes to the newest app, because the daemon checks the CLI token itself.

The app gives each relayed message to `McpHttpServer.handleRelayed` with the host ID of the link and the token. The
worktree of the token must be on that host. So the token of a local session or of another host is not valid through
the relay. The tools then act on the `sw-ssh://` worktree of the token. When the agent goes away, the runtime cancels
the request, and the tool stops. This also applies when the agent crashes and only its stdin closes: at the end of
stdin, `swr mcp` closes its open relay connections, so a tool that is waiting for an approval makes no change.

The MCP tools use the same approval rule as the `shipwarden` command of the host. The key of an approval is the
`sw-ssh://` worktree of the agent. The dialog shows at each call in these cases:

- An app tool acts on a worktree that is not on the host of the agent, for example `agent_send` to a local agent.
- An app tool has no worktree, for example `automation_save` or `plan_run`. Such a tool changes the data of the app on
  the Mac.
- `ask_agent` asks an agent outside the host, or `start_worker` starts a worker in a repository outside the host.
- `open_page`, `click`, or `type` acts in the browser of the Mac. The browser can reach addresses that the host cannot
  reach, for example `localhost` of the Mac.
- `create_pull_request`, `update_pull_request`, or `reply_to_comment` uses the code host token of the Mac. The app
  finds the repository from the `origin` remote on the host, and the host can change it. So the dialog names the
  repository (`owner/name`).

Before a tool uses the code host token of the Mac for a worktree on a host, the app checks the repository of the
`origin` remote (`HostRepoRefs.check` in `src/main/hosts/host-repo-refs.ts`). This applies to the read tools too:
`get_pull_request`, `get_checks`, and `watch_pull_request`, and to the pull request write tools. The app saves the
`owner/name` of each repository on a host in `host-repo-refs.json` in the data folder of the app when the user adds the
repository to a project (see "The `shipwarden` CLI" below). The key is the project repository of the worktree, so a
new worktree and a restart of the app use the same value. When the app has no saved value, or when the remote gives a
different repository, the tool fails before it reads from the code host. It shows no dialog, so the host cannot get a
new repository with one approval. The check and the provider services use one read of the remote: for a worktree on a
host, `ReviewProviders` gives each service the cached remote of `remoteOf`. So the host cannot change the remote
between the check and the call, also for `create_pull_request`. After the check, `update_pull_request`,
`reply_to_comment`, and `get_checks` send their calls to the checked repository, not to the path. The `pr.*`
operations and the other commands of a host use the same saved value (`projectRepoRef`).

`read_page` and `screenshot` need no approval for a page of an approved origin. A page can redirect or navigate to
another origin, for example `localhost` of the Mac or a page of the internal network. So for an agent on a host, the
app keeps the origins that the user approved for the tab of the worktree: the origin of each `open_page` address, and
each origin that the user approved later. When a browser tool (`open_page`, `click`, `type`, `read_page`, or
`screenshot`) gets a page of another origin, it asks before it gives the page to the agent. The dialog shows the new
origin and the full address. **Deny** gives the agent no content. The blank page has no origin and needs no approval.

So an approval in a worktree on a host never applies to work on the Mac.

**Merge rule:** do not release a build that has this change without #371. Until #371, an agent on a host can use the read
app tools without approval, and `automation_get` gives the values of the automation secrets. #371 adds the mask of the
secrets and the limit of the `pr.*` operations to the repositories of the projects for a request from a host.

`get_checks` with `include_logs` cannot give the path of a log file on the Mac to an agent on a host. For a `sw-ssh://`
worktree, `logTail` in the result gives the last 16,000 characters of each log, and `logTruncated` is true when the
log is longer.

When no app is connected, `swr mcp` answers each tool call with the error "ShipWarden is not connected to this host.
Try again later." A write tool that waits for an approval waits on the Mac, so the link must stay up during the wait.
If the link drops, the call fails with the same error. The app then stops the tool call, so the change does not occur
after the agent got the error, also when the user approves later.

### The `shipwarden` CLI

- The runtime writes `~/.shipwarden/cli.json` on the host with the path of its relay socket and a new token. It uses
  the same `CliConfig` shape, so the CLI code reads it without change. The file has mode 0600. The daemon writes it at
  its start and each time an app connects with `cli: true` in its first `hello`, so the CLI uses the daemon of the newest
  app. The app sends `cli: true` only to its current daemon. Its link to an outdated daemon (`OutdatedDaemon`) does not
  send it, so an outdated daemon never takes the file from the current daemon. At its stop, the daemon removes the file
  only when the file still has its token (`HostCliConfig` in `src/main/host-runtime/cli-config.ts`).
- At each `hello` with `cli: true`, also a ping, the daemon checks the file (`HostCliConfig.ensure`). It writes the
  file again when the file is missing, or when the file names the relay socket of a different daemon that has no
  connected app. The daemon asks the other relay with the line `{ "relay": "apps" }` (`relayHasApp`). So the command
  works again a short time after the daemon of a different build stops or loses its app.
- One app can have two host entries with the same login, so two links of one app go to the same daemon. Each session
  gets the app ID of the entry that started it in `SHIPWARDEN_APP_ID`. The CLI sends it as `app`, and the relay sends
  the request to that entry (`appById`). When that entry is not connected, or when the shell has no `app` (for example
  an SSH login of the user), the request goes to the newest app.
- The `shipwarden` command on the host is `swr cli`. The daemon writes the script `~/.shipwarden/host/bin/shipwarden`,
  which runs `swr cli` with the full path. This folder has no other command. Each new session gets it at the start of
  its `PATH` (`remoteSessionEnv`). A login profile that sets the `PATH` again can remove it. The full path then still
  works. `shipwarden skill install` works on the host too: it writes the skill into `~/.claude/skills` of the host.
- Each host has the setting `appTools` ("App tools" in Settings › Hosts). It controls each operation of `OPS` that the
  host requests: the relayed CLI requests and the MCP app tools of the agents on the host. `OpsRunner.run` checks it
  for each request with `requestHost`, and the `cli` callback of `SshHosts` checks it before the CLI handler.
  `list_worktrees` with "all" checks it too (`McpToolService.checkAppTools`). When it is off, the app answers `denied`
  with the reason (`appToolsOffText`). The tools of the own worktree of an agent stay. The read operations ask nothing
  and give the data of all projects,
  so a host that the user added before this version gets the value false (`normalizeHostConfig`). A new host gets true
  (`DEFAULT_HOST_SETTINGS`). The switch asks for a confirmation that names the data: the prompts and the messages of
  the agents, the tasks, the chats, the pull requests, and the automations.
- The runtime checks the token and sends the request without the token as `relay/cli` to the app. `CliHost.relay` in
  the app runs it with the same handler as a local request. `SshWorkspaceHost` changes the `cwd` of the request to the
  `sw-ssh://` path of the host (`relayedCliRequest`). A `cwd` that is not absolute becomes empty, so a host never gives
  a path of the Mac. When the CLI goes away or the link drops, the command stops.
- The request also gets the host that relayed it (`OpContext.host`). The host cannot change this value. An approval
  of the Mac does not apply to the CLI of a host. A write uses a saved approval only when its handler gives a key on
  the same host, for example the target worktree of `agent start`. Each other write asks the user at each call: a
  write on a worktree of the Mac or of another host, and a write without a key (for example `automation save` or
  `plan run`). The host selects the `cwd`, so the current worktree is not a safe key. The dialog names the host.
- An absolute path in each param with `path: true` in its spec (`worktree`, `repo`, `folder`, `addRepo`, and
  `removeRepo`, as a text or a list), and in the `repo` of each item in `steps`, becomes the `sw-ssh://` path of the
  host (`hostPaths` in `src/main/ops/host-paths.ts`). A param does not change when the input has `host`. This applies
  to the `shipwarden` command of a host and to the MCP tools of an agent on a host. `ask_agent` and the `repository`
  of `start_worker` use the same conversion. So
  `--worktree "$PWD"` on the host finds the remote worktree, and `project repo add /home/dev/api` adds the folder of
  the host, not a folder of the Mac.
- With `session`, `agent send` uses the worktree of the session for the checks and the approval. A `worktree` value
  that is not the worktree of the session fails before the approval.
- A "read" operation does not ask, also from a host. So a connected host can read the data of ShipWarden, for example
  the agents of all machines and the automations (`docs/remote-hosts.md`). A request from a host gets `•••` for the
  value of each secret of an automation. `automation save` keeps the saved value of a secret with `•••` only when the
  actions did not change. A check of only the HTTP requests that use the secret is not sufficient: a template filter
  (`{{secret.NAME|json}}`) and an address from the answer of an earlier request (`http.*`) can send the secret to a
  different address. For a request from a host, the dialog of `automation save` and `automation create` shows the
  trigger, the repositories, and all actions (`flattenActions`), with the start of each prompt and the address of each
  HTTP request. `automation create` from a host asks before the drafter agent starts on the Mac, also for a draft.
  `automation run` from a host asks at each call: its key is the target worktree, but the actions run on the Mac.
- The app uses the code host token of the Mac for the pull request calls. So a request from a host can use only a
  repository of a project. For a repository on a host, the app does not trust the "origin" remote: the host can change
  it. `HostRepoRefs` (`src/main/hosts/host-repo-refs.ts`) saves the repository on the code host when the user adds the
  repository to a project. `project.repo.add` reads the remote without the cache before the approval
  (`OpsService.hostRepoOf`), shows "owner/name" in the dialog, and sends exactly that value to the page and the store
  (`KnownRemote`). `project.repo.clone` and a clone of the Review view send the cloned repository. An add without a
  known value (the "Add a folder on an SSH host" dialog) reads the remote without the cache. A different value does
  not replace a saved value, except with `KnownRemote.replace`: `project.repo.add` sets it only after a dialog that
  shows the old and the new value, and that dialog asks at each call. When no project has the repository, the saved
  value goes, so the user can add it again with a new remote. Each add removes the cached remotes of the repository and
  its worktrees (`ReviewProviders.forgetRemotes`, also in each provider service). When `HostRepoRefs.check` finds a
  different repository, it reads the remote of that worktree again before it fails, so a remote that the user set back
  passes without a restart of the app. `projectRepoRef` gives this value
  for a request from a host. `placeOf` then sends the call to that `RepoRef`, not to the path, and its label is
  "owner/name", so each dialog names the repository that changes. With a worktree and no number, a branch status of a
  different repository fails. `checkHostRepo` applies the same rule to "owner/name" of `pr`, `group create`,
  `group pr add`, `task pr link`, and the pull requests of a plan. A repository without a saved value fails, and the
  user must remove it from all projects and add it again.
- Automations and factories support repositories on hosts (phase 6). The store removes a `sw-ssh://` path that is not
  valid without an error, and an automation without repositories acts on all repositories. So `automation.save` refuses
  a repository on a host that is in no project before the approval (`withBindingRepos`).
- A host with its own ShipWarden app (for example a Mac host later) is a non-goal. The file name clash is a reason that
  macOS hosts wait.

### ask_agent and the other cross-worktree tools

These tools run in the app, so they work for remote worktrees after the call sites move to `WorkspaceHost`. They
read terminal output through `terminals.replay` and write through `terminals.write`, which work for both kinds.

`ask_agent` starts the agent of the other worktree in print mode. For a worktree on a host, the agent must run on that
host, in the worktree, because the files are there. `WorkspaceHost.ask` (`hostAsk` in
`src/main/hosts/ssh-workspace-host.ts`) runs it on a second `ssh` process on the same ControlMaster, as the bulk reads
do:

- The script changes to the worktree and runs the print command in an interactive login shell of the host, so the
  `PATH` of the user applies. The prompt goes on stdin. The answer is the output after a marker, as on the Mac
  (`askAnswer` in `src/main/agents/ask-agent.ts`).
- `timeout` on the host stops the agent at the time limit of the call. `ssh` stops 30 seconds later. When the agent
  goes away, the signal of the call stops `ssh`.
- So a question works in the four directions: Mac to Mac, Mac to host, host to Mac, and host to host. The "Ask agent"
  box and the short description of a branch name (`ask.run` with a worktree) use the same path.

### Plans and PR groups

- A plan step can use a repository on a host. The plan runner uses the same calls as for a local step: the worktree,
  the start commit, the commits, the changes, the push, and the rebase go to the host through `uriWorktrees` and
  `host.changes`. The pull request opens from the Mac with the remote URL and the branch that `hostGit` reads on the
  host. A step stacks on the step before it in the same repository key, so a stack stays on one host.
- The runner waits while the host of a step is not connected (`hostWait` in `src/shared/host-wait.ts`). A pending step
  stays pending, and a running step keeps its state. The timer tries again each 30 seconds. So an offline host does
  not make a step fail.
- The last known state can be "connected" while the link is down, until the ping finds the problem, for example
  after the Mac wakes from sleep. So when a call to the host fails (the worktree list, the new worktree, the push, or
  a rebase), the runner lists the worktrees of the repository again. When the host does not answer, the step keeps
  its state with a wait text (`hostNoAnswer`). Only a list that loads and does not contain the worktree fails the
  step.
- The runtime on the host can make a new worktree after the link dropped. So a step that waits for the host after
  "make the worktree" keeps its branch name. The next try looks for a worktree with that branch in the list of the
  repository, and uses it. Only when no worktree has the branch does the runner make a new worktree.
- The link can also drop after the worktree exists, while the agent starts. Then the step waits with the "prompt"
  wait text (`isPromptHostWait`). After the connect, the timer uses the agent that runs in the worktree when that
  agent got the prompt. Else it sends the prompt again.
- The runner compares a wait text with the step in the cache, not with the copy from the start of the check. The
  runner changes the text during the check (for example to "pushing"), and the wait text must replace it.
- The timer also checks again the steps that "Continue" or "Try again" sent to an offline host, and the restacks
  that wait for a host (`isHostWait`). A host that is not in Settings › Hosts counts as a wait too, so the step
  continues when the user adds the host again.
- The plan page and `plan get` show the wait text of a pending step in a running plan. So the user sees why the plan
  does not continue.
- The plan store keeps a `sw-ssh://` repository of a step and a `sw-ssh://` worktree of a coordinator
  (`isWorkspacePathKey` in `normalizePlan`).
- The `hello` answer of the runtime gives the time of the host. `SshWorkspaceHost` keeps the difference to the clock
  of the Mac and corrects the time of each agent state of the host. The runner and `agent send --wait` compare these
  times with times of the Mac, so a host clock that is wrong does not hide the end of a turn.
- A PR group sends its prompts to the worktree of the head branch of each pull request. It looks for the branch in
  each clone of the repository, on the Mac and on the hosts, so the branch of a step on a host goes to its worktree on
  the host. A clone on a host that is not connected can have the branch. So ShipWarden makes a new worktree only
  when each clone answered. Else the error names the host.
- The page saves the last known "origin" remote of each repository on a host (`known-remotes.ts`, in the local
  storage of the page). A folder on a host that is not connected uses this remote. So a folder that is not a clone
  of the repository does not stop the prompt. Only a folder whose remote ShipWarden never read stays unchecked.
  `github:repoOf` rejects when a host does not answer, and gives null only when git says that the folder has no
  "origin" remote. So only a read that worked changes the saved remote, and a failed read uses the saved remote.
- `promptAgent` and `submitPrompt` throw an error when the host of the worktree is not connected, before the paste
  and before each Enter. A host ignores input while it is not connected, so without the error a prompt is lost and
  ShipWarden shows that the agent is working. With the error, the runner waits for the host, and a watch tries again.
- Before the push of a step on a host, the runner calls `github:checkHostRepo`. The "origin" remote of the worktree
  must give the saved repository of the project repository (`HostRepoRefs.checkTarget`). Else the step needs
  attention, and the text gives both repositories. The main process also checks each pull request write from the
  window for a `sw-ssh://` path (create, change, set the target, review, reply, react, resolve a
  thread, mark a file as viewed, and merge), each write to a CI run (rerun, cancel, and start), and an approval from the phone, as the MCP tools and the CLI do.
- An agent on a host cannot read a file on the Mac. So "Send to agent" for a failed check gives an agent in a worktree
  on a host the end of the job log in the prompt (`failedCheckLine` in `check-prompts.ts`), not the path of the saved
  log. `get_checks` does the same with `logTail`. The Review view first finds the clone where it opens the worktree of
  the pull request, and uses the path of that clone to select the form of the log.
- The plan chat still gets only the repositories of the Mac (`localPromptRepos`). The chat agent runs on the Mac and
  reads the files of its folders. It cannot read the files on a host, also after phase 3. `chat_send` for a project with
  only remote repositories refuses before the approval, as in phase 1.
- `plan.step.add` and `plan.step.update` accept the `sw-ssh://` key of a repository. A folder name that two
  repositories of the project have (for example a clone on the Mac and a clone on a host) gives an error with the full
  paths. The plan text names the host of a step, for example "api (host build-1)". The plan page also names the
  host in the repository list, the step details, and "What will run", for example "api (host Build 1)".

## 8. The abstraction in the app

### Remote paths

Today a repository and a worktree are a path string. `Project.repos` is `string[]`. Paths are keys in many stores:
MCP tokens, task links, checkpoints, the branch summaries cache, and the page state.

A remote repository gets a URI with a fixed form:

```text
sw-ssh://<host id>/<absolute path on the host>
```

- `<host id>` is the ID of an entry in `<app data>/hosts.json` (alias, display name, architecture, settings). The ID
  does not change when the user edits the alias.
- A local path never starts with `sw-ssh://`, so all stores keep their string keys. Old data stays valid.
- A helper in `src/shared/workspace-path.ts` parses the URI: `{ host: 'local' | string, path: string }`.
- The page shows the path on the host and a host badge. The page never gives a `sw-ssh://` path to `path.join` of the
  Mac.
- `uriWorktrees` (`src/main/hosts/uri-worktrees.ts`) wraps the worktree methods of all hosts. A method finds the host
  of its first path and sends the paths on the host. For an SSH host, it changes the paths of the result (`list`,
  `withDates`, `create`, and `branchDetails`) to `sw-ssh://` URIs. So the page, the stores, and the operations keep one
  key for each repository and worktree.
- The user adds a folder on a host with "Add a folder on an SSH host" in the sidebar (the button shows only when
  Settings › Hosts has a host), or with `shipwarden project repo add <path> --host <host>`. The host runs `git worktree
  list` to find the main worktree, as `mainWorktreeRoot` does for a local folder.
- The sidebar shows a host chip on a remote repository, with the state when the host is not connected. A worktree row
  shows "Connecting", "Reconnecting", or "Offline". While the host is not connected, the worktree list keeps the last
  list without an error, and it loads again when the host connects.
- In phase 1, a new remote worktree goes into `~/.shipwarden/worktrees/<repo>` on the host. The parent folder of the
  settings, the setup script, and the teardown script are folders and scripts of the Mac, so a remote worktree does
  not use them yet. The commit graph and the branches buttons do not show for a remote repository.
- `chat_send` for a project with only remote repositories refuses before the approval. The plan chat gets only the
  local repositories.
- Phase 2: the code host services (GitHub, GitLab, Azure DevOps, Bitbucket, and Gitea) and the screenshots read the
  branch, the HEAD commit, and the remotes through `hostGit` (`src/main/git/repo-git.ts`). It calls `git/repoCommand`
  on the host of the worktree. That method runs only the commands of the allow list `repoCommandError`. So `pr_*`,
  `review_*`, `task_pr_link`, and the branch status of the sidebar work for a remote worktree. The API calls stay on
  the Mac. A failed read on a host is not cached, so the next call tries again when the host connects.
- The Review view, the review checkouts, `ask_agent` with a repository, and the pull request groups use only the local
  clones (`ProjectWorktrees.localClone` skips a remote repository).

### The interface

```ts
/** The services of one machine that has worktrees. */
interface WorkspaceHost {
    readonly id: 'local' | string;
    readonly state: 'connected' | 'connecting' | 'offline';
    terminals: HostTerminals;      // the shape of PtyHostClient (HelperTerminals plus kill, resize, killWorktree)
    worktrees: Remote<GitWorktreeService>;
    changes: Remote<GitChangesService>;
    checkpoints: Remote<CheckpointApi>;
    files: Remote<FileService> & FileWatchApi;
    lsp: LspTransport;             // find the command of a server, start it and get a MessageConnection, and stop it
}

/** All methods of T, with each result as a Promise. */
type Remote<T> = { [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]: … };

interface WorkspaceHosts {
    /** Returns the host of a repository or worktree path, and the path on that host. */
    resolve(pathOrUri: string): { host: WorkspaceHost; path: string };
}
```

- `LspManager` finds the host of the worktree and uses its `LspTransport` (`src/main/lsp/lsp-transport.ts`).
  `LocalLspTransport` uses `spawn` and stdio. `SshLspTransport` uses the `lsp/`
  group of the runtime (section 5).
- `LocalWorkspaceHost` wraps the instances that `services.ts` makes today. It changes no behavior.
- `SshWorkspaceHost` makes a proxy for each group. A method call sends `<group>/<method>` with the arguments. The
  runtime has an allow list of the methods. It never calls a method name that it gets from the wire without that list.
- The runtime makes the same classes on the host and calls them. The two sides use one shared list of method names, so
  a test can check that the list matches the class methods.
- Results must be JSON. The current return types are plain objects, strings, and arrays, so this is true today. A unit
  test checks it for each method.

### The call sites that move

| From | To | Rough count |
|---|---|---|
| `gitChanges.<method>(wt, …)` in IPC, MCP, CLI, review, compare, plans, PR groups, automations, and remote | `hosts.resolve(wt).host.changes.<method>(path, …)` | 27 |
| `worktrees.<method>(repo, …)` | `….worktrees.<method>` | 31 |
| `terminals.<method>` | one `PtyHostClient` per host, behind a `TerminalRouter` that knows the host of each session ID | 25 |
| `files.*`, `fileWatcher.*` | `….files.*` | 16 |
| `lsp.*` | `LspManager` gets an `LspTransport` per host | 7 |
| checkpoint functions | `….checkpoints.*` | 3 |
| `execFile('git', …)` in project store, review checkouts, screenshots, and five review providers | `….changes` or a new `git/remoteUrl` method | 13 files |
| `shipwarden-file:` protocol handler | `files/readRange` for a remote root | 1 |
| Transcript readers (`transcript-reader`, `transcript-watcher`, `transcript-index`, token counter, pinned and recent sessions) | `agentFiles/*` on the agent folders of the host | about 8 files, phase 5 |

Most changes are mechanical: one more lookup before the call. A local path resolves to `LocalWorkspaceHost`, so each
phase can move a group without a change for local users.

### The transcript readers (phase 5)

Phase 5 came before phase 3, so the transcript readers do not use the `files/` group. They use a small `agentFiles/` group
(`AgentFilesService` in `src/main/host-runtime/agent-files.ts`):

- `agentFiles/stat`, `agentFiles/readRange` (base64), `agentFiles/list` (the items with their sizes and times), and
  `agentFiles/copy` (atomic, only `.jsonl` files, for session resume). `readRange` and `list` give a `RemoteResult`, so
  a large read goes through a bulk file. One read has at most 8 MiB.
- `agentFiles/watch` and `agentFiles/unwatch` watch a transcript with the same `TranscriptWatcher` as the Mac. The
  runtime sends `agentFiles/changed` only to the app that watches the file, and stops the watches of an app when its
  connection closes. `SshWorkspaceHost` sends the watches again after a reconnect.
- The allow list is the data folders of the agents on the host: `~/.claude`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME` or
  `~/.codex`. The `hello` answer gives them (`agentRoots`). A path outside these folders gets an error, also through a
  symbolic link. The methods are new in protocol 2 and change no other method.
- The transcript of a remote session is a `sw-ssh://` path: `SshWorkspaceHost` changes the `transcript` of each agent
  state and the `agentTranscript` of each session. So the chat, the token counter, the stats, the search index, and
  the pins find the host of the file with `agentFileHostsOf` (`src/main/agents/agent-files.ts`). A local path reads the
  files of the Mac as before.
- The scan of the search index reads only the Mac. A remote transcript comes into the index at its agent state changes
  and its watch events. The recent sessions list the connected hosts too.
- A session resumes only on its own machine: a session on a host in a worktree on the same host, and a session of the
  Mac in a local worktree. A pin of a remote session gets no backup copy on the Mac.

## 9. Credentials for agents on the host

- Claude Code, Codex, Gemini CLI, and opencode keep their logins in the home folder of the host (`~/.claude`,
  `~/.codex`, and others). The user logs in one time in a remote terminal tab, for example with `claude` and `/login`.
  The login flows of these agents show a URL and a code for a machine without a browser.
- ShipWarden never copies a login, an API key, or the keychain of the Mac to the host. A user who wants an API key on
  the host sets it in the shell profile of the host.
- The preflight check runs `command -v claude codex gemini opencode` on the host and shows which agents are installed.
  The agent menu of a remote repository shows only those agents.
- GitHub: the pull request features (Review view, checks, the GitHub API) stay on the Mac with the token of the Mac. The
  app reads the remote URL of the repository through the host. Agents that run `gh` or `git push` on the host need the
  login of the host (`gh auth login`) or SSH agent forwarding.
- The usage view (`UsageService`) reads the usage of the logins on the Mac. Remote logins are not in it. See "Open
  questions".

## 10. Security

- **What runs on the host**: only the runtime and the commands that the user or the agents start. It runs as the SSH
  user. It never uses `sudo`. It installs only into `~/.shipwarden/host/`.
- **No listening port**: the runtime listens only on Unix sockets in a 0700 folder, with mode 0600. Nothing listens on
  TCP, on the host or on the Mac. This follows the rule of `HookServer` and `CliServer`.
- **The main socket**: the socket permissions limit it to the user (and root). The daemon also checks a token in
  `hello`. The app reads the token from a 0600 file on the host through SSH. So a process of the same user that does
  not know the token cannot use the socket by mistake.
- **Hook token**: as today, a random token per daemon run, in the environment of each session.
- **MCP tokens**: per session, as today. The Mac keeps only hashes. The config file on the host has mode 0600. Root on
  the host can read it, and root can also read the agent's memory, so this adds no new risk.
- **CLI token**: per daemon run, in `~/.shipwarden/cli.json` on the host with mode 0600.
- **Integrity of the runtime**: the app checks the SHA-256 of the package after the download and the hashes of the
  files on the host after the upload. `swr connect` starts only the build that the app asks for.
- **Remote method calls**: the runtime runs only the methods in its allow list. `exec/run` has a fixed list of
  commands. `files/*` checks the real path of each file (`confined` in `FileService`), so a call cannot leave the
  worktree root or use its `.git` folder, also through a symbolic link.
- **Trust direction**: the app trusts the runtime as much as it trusts the host. A host that the user does not trust
  can send false agent states or MCP calls, but MCP write tools still need the approval of the user.
- **Agent forwarding**: off by default (section 5).
- **Logs**: the runtime log on the host has no terminal output and no hook bodies, only states and errors.

## 11. Phased delivery

Sizes: S is up to 2 days, M is up to 1 week, L is up to 2 weeks, and XL is more.

| Phase | Content | Size | Useful on its own |
|---|---|---|---|
| 0 | This design doc. **Done.** | S | Decisions for review |
| 1 | **Done.** **Terminal-only remote worktrees.** Settings › Hosts (add, check, remove). The runtime build in CI for linux x64 and arm64. Download, upload, and versions. `swr daemon` with systemd and `setsid`. `SshWorkspaceHost` with `terminals` and `worktrees`. A remote repository in a project. Create and remove worktrees. Agent tabs and shell tabs with hook states. Reconnect and replay. The Docker test job. | L | Yes: agents run on the host, and the user sees their state and output |
| 2 | **Done.** **Git.** The `WorkspaceHost` move of `gitChanges`, checkpoints, and the git users in review providers. Changes tab, diffs, commit, push, rebase, branch summaries, and checkpoints for remote worktrees. | L | Yes: review and ship the work of a remote agent |
| 3 | **Done.** **Files.** File explorer, editor (read and write), search, file watch (one `fs.watch` for each folder), media files through `files/readRange`. | M | Yes |
| 4 | **Done.** **LSP.** `LspTransport` over the link. The server install on the host (the binaries for linux). | M | Yes |
| 5 | **Done.** **Agent tools.** The MCP relay and the stdio shim. The CLI relay. The chat view and the transcript readers on the host. | M | Yes |
| 6 | **Done.** **Background work.** Automations, the task queue, and the phone for remote worktrees through the helper. The helper gets an `SshWorkspaceHost` too. | M | Yes |

[ssh-hosts-roadmap.md](ssh-hosts-roadmap.md) gives the status and the order of the phases at a high level.

Phase 1 is the smallest useful slice. Until the later phases, a remote worktree showed "Not available for remote
worktrees yet" in the Changes tab (until phase 2), in the chat view of an agent tab (until phase 5), and in the Files tab
(until phase 3).

### Phase 1 (done)

Phase 1 shipped in ten pull requests:

1. `WorkspaceHost`, with terminals and worktrees through it (#348).
2. The runtime bundle: `swr daemon` and `swr connect` (#349).
3. The linux runtime packages in CI and in the release (#350).
4. The SSH transport, the preflight check, and the Docker test host (#351).
5. The runtime install on a host and the version rules (#352).
6. `SshWorkspaceHost` with terminals, worktrees, and reconnect (#353).
7. Settings › Hosts (#354).
8. Remote repositories and remote worktrees (#355).
9. Agents and shells in remote worktrees (#356).
10. The user guide, the architecture notes, and the manual tests.

Differences from the design above:

- `WorkspaceHost` has only `terminals` and `worktrees`. The other groups come with their phases.
- The app has no button to install a runtime package from a file. When the download fails, the user copies the file
  into `<app data>/host-runtime/` with its package name. `HostRuntimeStore.importFile` exists for a later button.

### Phase 2 (done)

Phase 2 shipped in six pull requests:

1. The `changes` and `checkpoints` groups of `WorkspaceHost`, with the local services behind them (#363).
2. The `git/` and `checkpoints/` methods of the runtime, and the proxies of `SshWorkspaceHost` (#364).
3. The remote URL and the branch through the host for the code host services and the screenshots (#365).
4. The Changes tab, the git actions, the checkpoints, and the pull request tabs for remote worktrees (#366).
5. Clone on the host: the **Clone** dialog and `project.repo.clone` (#367).
6. The user guide, the architecture notes, and the manual tests.

Differences from the design above:

- The code host services, the review providers, and the screenshots do not get a `git/remoteUrl` method. They get a
  `RunGit` runner (`src/main/git/repo-git.ts`). On a host, `hostGit` sends each command to `git/repoCommand`, and the
  daemon runs only the commands of an allow list (`repoCommandError`). A failed read on a host is not cached.
- The review checkouts, the Review view, `ask_agent` with a repository, and the pull request groups do not move. They
  use only the clones on the Mac (`ProjectWorktrees.localClone` skips a remote repository).
- `CheckpointRecorder` reads only the local sessions. So the Checkpoints tab of a remote worktree lists, previews, and
  rewinds, but an agent turn on a host makes no checkpoint yet.
- The results of `git/` and `checkpoints/` are `{ value }` or `{ bulk: { id, bytes } }`. A result larger than 256 KiB
  goes into a 0600 file of `~/.shipwarden/host/bulk`, and the app reads it with a second `ssh` command. The limit for
  one result is 64 MiB.
- `REMOTE_PROTOCOL` is 2. The terminal methods did not change, so the app also finds the daemons of protocol 1
  (`MIN_TERMINAL_PROTOCOL`), and they keep their sessions.
- The host sends no file events in phase 2. The page reads the status of a remote worktree each 8 seconds, not each 4
  seconds.
- `discard` on a host moves the files to `~/.shipwarden/host/trash`, not to the Trash of the Mac. The daemon removes
  them after 7 days.
- With agent forwarding on, the app sends its agent key in `hello`. The daemon runs the git requests of that
  connection with `SSH_AUTH_SOCK` set to the agent link of the key. A login error of git on a host gets the fix in the
  message (`hostGitErrorMessage`).
- Clone on the host (open question 4) came in phase 2. `GitWorktreeService.clone` runs `git clone` on the host. The
  operation runs the clone in the main process, not through the page bridge, because a clone can take longer than the
  5-minute limit of the bridge.
- The commit graph and the branches buttons still do not show for a remote repository. A file of the Changes tab does
  not open in the editor until phase 3.
- No operation runs commit, push, or rebase, for local or remote worktrees. So phase 2 adds only `project.repo.clone`,
  and removes the `refuseRemote` guards of the `pr.*`, `review.*`, and `task.pr.link` operations.

### Phase 5 (done)

Phase 5 came before phases 3 and 4. It shipped in six pull requests:

1. The relay from the runtime to the app: `relay-<buildId>.sock`, `relay/mcp`, and `relay/cli` (#369).
2. The MCP tools for agents on a host: `swr mcp`, `McpTokens.issueStdio`, and `mcp/writeConfig` (#370).
3. The `shipwarden` CLI on a host: `swr cli`, `cli.json` on the host, and `CliHost.relay` (#371).
4. The chat view and the transcript readers: the `agentFiles/` group (#372).
5. Plans and PR groups on remote repositories, and `ask_agent` on a host (#373).
6. The user guide, the architecture notes, and the manual tests.

Differences from the design above:

- The worktree key of an MCP token and the `cwd` of a relayed CLI request are the `sw-ssh://` path of the worktree, not a
  separate remote worktree ID. The approvals then use the same key as the rest of the app.
- `McpTokens.issue` did not get a `content` function. `McpTokens.issueStdio` is a separate method, and the runtime writes
  the file (`mcp/writeConfig`). Only Claude Code and Gemini CLI get a file. Codex and opencode give
  `SHIPWARDEN_MCP_TOKEN` from the environment of the session to `swr mcp`. `mcp/removeConfig` runs when the agent
  exits, and the runtime removes the files that are older than 30 days.
- The relay sends each MCP message to the app that issued its token, and each CLI request to the app that started its
  session (`SHIPWARDEN_APP_ID`), else to the newest connected app. This is a part of the answer to open question 9
  (multiple Macs). The outdated daemons get the relay handlers too.
- The daemon writes `cli.json` each time an app connects, not only at its start. It also writes the script
  `~/.shipwarden/host/bin/shipwarden`, and each new session gets that folder at the start of its `PATH`.
- When the link drops during a relayed call, the app also stops the call. So a write tool that waits for an approval
  makes no change after the agent got the error.
- The transcript readers do not wait for the `files/` group of phase 3. They use the `agentFiles/` group with an allow
  list of the agent data folders. `REMOTE_PROTOCOL` stays 2, because the new methods change no other method.
- The scan of the transcript search index reads only the Mac. A remote transcript comes into the index from its agent
  states and its watch events. A pin of a remote session gets no backup copy on the Mac. A session resumes only on its
  own machine.
- `ask_agent` needed more than the move to `WorkspaceHost`: `WorkspaceHost.ask` runs the print command on a second
  `ssh` process on the host of the target worktree.
- The PR groups now find the clones on the hosts. The Review view, the review checkouts, and `ask_agent` with only a
  repository still use the clones on the Mac.
- The plan chat still reads only the repositories of the Mac (`localPromptRepos`). Phase 3 did not change this.
- The browser tools use the browser of the app on the Mac. A server on `localhost` of the host is not reachable from
  that browser. Port forwarding is not in a phase yet.
- An agent tab that started before phase 5 has no MCP config. It must start again to get the tools.

### Phase 3 (done)

Phase 3 came after phase 5. It shipped in four pull requests:

1. The `files` group of `WorkspaceHost`, with the local file service and the local watch behind it (#382).
2. The `files/` methods and the file watch of the runtime, and the proxies of `SshWorkspaceHost` (#383).
3. The Files tab, the editor, the media files, and the `file.*` operations for remote worktrees (#384).
4. The user guide, the architecture notes, and the manual tests.

Differences from the design above:

- The host does not use the recursive `fs.watch`. On Linux, the recursive watch of Node 24 throws an uncaught `ENOSPC`
  error when a new folder comes after the inotify limit, and the daemon must not stop. `FileWatchService`
  (`src/main/host-runtime/file-watch.ts`) uses one `fs.watch` for each folder. It skips `.git`, `node_modules`,
  and the folders that git ignores.
- The daemon uses at most half of `fs.inotify.max_user_watches` for all its trees. At that limit, a tree keeps its
  watches. When the system has no free watch, the tree stops half of its watches, so other programs can add watches. The
  watch polls the open folders without a watch each 2 seconds, at most 200 folders for each root. The open folders are the
  folders that the app listed. The event has a `warning` with the command that raises the limit, and the Files tab shows
  it. The warning stays until the watch of the root starts again.
- The host does not run `readExternal` (a file outside the worktree) and `copyIn` (files of the Mac). They reject with
  `REMOTE_NOT_AVAILABLE`.
- A save on a host uses a new method, `files/saveFile`. It compares the SHA-256 of the file with the text that the editor
  read, and writes only when they are the same. Else the editor shows a conflict. A save of a local file does not have
  this check, as before.
- `delete` on a host moves the files to `~/.shipwarden/host/trash`, as `discard` does.
- `files/readRange` reads at most 8 MiB for each call and gives base64. The `shipwarden-file:` handler reads 128 KiB
  first, so the result comes on the main channel. It then reads parts of 2 MiB, only when the page needs them.
- A result of `files/` larger than 256 KiB goes through a bulk file, as the results of `git/` do.
- After a reconnect, the app watches the roots again. The change event has the new field `full`, and the page reads the
  open folders and the open files again, because the watch was off. The page also gets `full` when the first watch of a
  root ends, because a change before that can give no event.
- The page keeps the folders and the file information of a remote worktree in the TanStack Query cache. An event reads
  only the folders that changed. An offline host shows this data.
- The status of a remote worktree still loads each 8 seconds. An event of the file watch loads it at once. The app
  watches a worktree only while the Files tab or a file of the worktree is open.
- The Finder, the external editors, the default app, and a drop from the Finder are not available for a remote worktree.
- The design had no operations for files. Phase 3 adds `file.list`, `file.read`, `file.search`, `file.write`,
  `file.create`, `file.move`, and `file.delete`, for local and remote worktrees. A request from a host can use only the
  worktrees of that host.
- `REMOTE_PROTOCOL` stays 2, because the new methods change no other method.
- The transcript readers keep the `agentFiles/` group. The two groups have different allow lists: the data folders of the
  agents, and the worktree root of the call.
- The plan chat still reads only the repositories of the Mac. The chat agent runs on the Mac and reads local folders, so
  it cannot use the `files/` group.

### Phase 4 (done)

Phase 4 came after phase 3. It shipped in three pull requests:

1. `LspTransport`, with the local `spawn` and stdio behind it (#386).
2. The `lsp/` group of the runtime, `SshLspTransport`, and the server install on a host (#387).
3. The language features in the editor of a remote worktree, the install banner for a host, the TypeScript servers for a
   host, the user guide, the architecture notes, and the manual tests.

Differences from the design above:

- The app does not send a command to the host. It sends a language, and the runtime finds the command in its fixed list.
- gopls has no release builds, so Go on the Mac compiles it for the host. Without Go on the Mac, the banner tells the user
  to install Go or to install gopls on the host.
- The app includes the TypeScript servers for the Mac, but the runtime package does not have them. The user installs them
  on a host with the same banner as the other servers.
- The servers stop with the link, and the runtime does not keep them for a reconnect. A new server reads the project again.
- A server on a host can name only the files of that host. The page ignores the other URIs, so a host cannot read or change
  a file of the Mac through an LSP message.
- `files/readExternal` still does not run on a host. So a definition outside the worktree does not open and has no preview.
- The install of a language server has no operation, for a host or for the Mac. It is a setup step with a consent dialog.

### Phase 6 (done)

Phase 6 came last. It shipped in four pull requests:

1. The SSH hosts in the background helper: `HelperHosts`, `hostOwner`, and the handover between the app and the helper
   (#389).
2. Automations, factories, blueprints, and the task queue on remote repositories, in the app and in the helper (#390).
3. The remote worktrees and agents on the phone, and a start on a host from the phone (#391).
4. The user guide, the architecture notes, and the checklist for the manual tests.

Differences from the design above:

- The helper does not keep its own connections all the time. Only one process has them: the app while it is connected to
  the helper, else the helper. The helper connects 30 seconds after the app disconnects. The app waits for the helper to
  close its connections before it connects.
- Both processes can be connected to one runtime for a short time. The helper sends `background` in `hello`, so the
  runtime sends the MCP messages and the CLI requests only to the app. While only the helper is connected, these calls
  fail as they do without a connection.
- The app and the helper use the same ControlMaster, so one login serves both. The helper cannot do "Connect in
  terminal" or the first check of a host.
- The helper connects only when the user permits it (`settings.remote.connectHosts`). The setting is off for a user who
  turned the helper on before this setting existed.
- The helper never forwards the SSH agent (`withoutAgent`). So it makes its own ControlMaster for a host with agent
  forwarding on.
- While the app is open, the phone server of the helper gets the sessions, the output, and the input of the hosts through
  the app.
- While the app runs without a window, the app has the connections, but the helper has the automation lock. So the runs
  and the queue items on a host wait until the app quits or opens a window. A start on a host from the phone fails.
- A run or a queue item on a host that is not connected waits. A run fails after 12 hours of waiting. A wait for the user
  to open a window, or to permit the connections of the helper, does not count (`isHostWaitForUser`). Before the start,
  the run or the item saves its branch, so the next try uses the worktree that the host made.
- `{{checks}}` has the end of the logs for an agent on a host, not a path of a log file on the Mac.
- An agent that the helper starts gets no MCP server, on the Mac or on a host.
- Slack in the helper uses only the repositories on the Mac.
- The helper has no `powerMonitor`. After a sleep without a network change, the ping finds a dead link in about 40
  seconds.
- Phase 6 adds no operation. The automation operations accept a `sw-ssh://` repository, and `automation.save` refuses a
  repository on a host that is in no project.
- `REMOTE_PROTOCOL` stays 2.

### Test strategy

- **Unit tests** (vitest, next to the code, as today):
  - The `ssh` argument builder and the parser of `ssh` errors (host key, permission denied, timeout).
  - The `~/.ssh/config` host list parser.
  - The preflight parser (`uname -sm`, `ldd --version`, `git --version`, `command -v curl`, logind settings, linger).
  - The choice between systemd and `setsid`.
  - The `sw-ssh://` URI helper.
  - The proxy: the method list matches the class methods, and each result survives `JSON.parse(JSON.stringify(…))`.
  - Reconnect: a fake stream that closes, then the `list` and `replay` steps.
  - The MCP and CLI relay with a fake app.
- **Integration tests with Docker sshd**: a new `npm run test:remote` with its own vitest config.
  - A Dockerfile in `test/remote-host/` makes an Ubuntu 22.04 image with `openssh-server`, `git`, `curl`, and a test
    user with a generated key. One variant has systemd as PID 1 (for the systemd path), and one has no systemd (for the
    `setsid` path).
  - The tests run the app-side code (`SshWorkspaceHost`) in plain Node against the container: connect, install the
    runtime, start the daemon, create a worktree, start a PTY that runs `echo`, send a hook event with `curl`, kill the
    `ssh` process, reconnect, and check `replay`. A second test installs a new build and checks that the old daemon
    keeps its session.
  - CI: the `check` job runs on `macos-15`, and GitHub macOS runners have no Docker. So a new job `remote-host` runs on
    `ubuntu-24.04`. It gets the linux runtime package of the `host-runtime` job and runs `test:remote`. A matrix entry
    on `ubuntu-24.04-arm` tests arm64.
  - Developers run `test:remote` with Docker Desktop on the Mac. The install tests need the package of the CPU type of
    Docker: run `npm run runtime:package -- arm64` first, or set `SHIPWARDEN_RUNTIME_PACKAGES` to a folder of packages.
- **Manual tests** before each phase ships: a real host behind a `ProxyJump`, a host that needs a one-time code, a Mac
  that sleeps for one night, and a work network with TLS inspection.

## 12. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| The size of the `WorkspaceHost` move (about 110 call sites) | Regressions for local users | Move one group per phase. Local paths resolve to `LocalWorkspaceHost` with the same instances. |
| node-pty on Linux | The addon does not load on an old or unusual host | Build with glibc 2.28. The preflight check reads the glibc version and refuses older hosts with a clear message. |
| logind stops the `setsid` daemon at logout | Agents stop overnight | The preflight warning with the `loginctl enable-linger` command. |
| Latency | File views and diffs feel slow on a far host | Keep the TanStack Query cache in the page. Batch reads. Move the file watch events, not file polls. |
| The inotify watch limit on Linux | The file watch fails on a large repository | The runtime skips the folders that git ignores and uses at most half of the watches of the user. When it cannot get more watches, it polls the open folders that have no watch, and the Files tab tells the user to raise `fs.inotify.max_user_watches`. |
| Path strings everywhere | A `sw-ssh://` path reaches a local `fs` call | A lint rule or a runtime guard in `LocalWorkspaceHost` that throws for a `sw-ssh://` path. |
| Corporate bastions with a second factor | Reconnects ask for a code each time | `ControlPersist=10m` keeps the master. "Connect in terminal" for the code. |
| The download of the runtime through a work VPN | The download fails | Use `TrustedCertificates`. Allow a manual install from a file. |
| One channel for all traffic | A large diff delays terminal output | Bulk data on a second `ssh` command. Limit the size of one message. |

## 13. Open questions

Decisions for phase 1:

| Question | Decision |
|---|---|
| 1. Runtime in the DMG or a download | A download from the GitHub release of the app version. The DMG does not contain it. |
| 2. Development builds | A development build installs the package of `dist/host-runtime/`. `npm run runtime:package -- <x64\|arm64>` makes it in Docker. `npm run runtime:pty` can fill the cache of `pty.node` (`~/.cache/shipwarden/host-runtime/pty/`) first. |
| 3. The URI form | `sw-ssh://<host id>/<path>`. `Project` gets no new field. |
| 4. Clone on the host | Not in phase 1. Phase 2 adds it: the **Clone** dialog has **SSH host**, and `project.repo.clone` has `host` and `folder`. `GitWorktreeService.clone` runs `git clone` on the host. |
| 5. Agent forwarding | Off by default, with a setting for each host. |
| 8. Linger | The app shows the `loginctl enable-linger` command with a copy button. It does not run it. |

Questions 6, 7, and 9 are still open. Phase 6 answers a part of question 9: the app and the helper of one Mac can connect
to the same runtime, and only the app gets the relay requests.

1. **Runtime in the DMG or a download?** This design downloads the package from the GitHub release on the first use.
   The DMG then stays small, but the first host needs a network connection to GitHub from the Mac. The other choice adds
   about 60 MB to each download of the app.
2. **Development builds**: where does `npm run dev` get the linux `pty.node`? A proposal: a script that runs the Docker
   build one time and keeps the result in `~/.cache/shipwarden/`.
3. **The URI form** `sw-ssh://<host id>/<path>`: is a separate field in `Project` better? The URI keeps all stores
   valid without a migration, so this design uses it.
4. **Clone on the host**: phase 1 adds an existing folder on the host. Do we also want "Clone on host" (the
   `repo-clone.ts` flow with `git clone` on the host)?
5. **Agent forwarding**: off by default, with a setting per host. Is that the right default for `git push` on the
   host?
6. **macOS hosts**: a Mac mini is a common build machine. Do we want it in a later phase? It needs the launchd code and
   a separate `cli.json` path.
7. **Usage view**: should the app read the agent usage of the logins on the host too?
8. **Linger**: should the app offer a button that runs `loginctl enable-linger` on the host, or only show the command?
9. **Multiple Macs**: two Macs can connect to the same runtime, as two app windows can connect to one PTY host. Is that
   a feature or a risk (two users of one SSH account)?
