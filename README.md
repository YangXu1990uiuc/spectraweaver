# SpectraWeaver

Persistent terminals in the browser, for running many CLI coding agents on a dev server.

> Status: early prototype. Expect rough edges. The plan is in [DESIGN.md](DESIGN.md).

> [!WARNING]
> SpectraWeaver puts a shell in a web page: anyone who can sign in gets a shell on your server. By default it listens on 127.0.0.1 only. Listen on the network only inside a network you trust, with a strong password, and **never expose it to the internet**. See [SECURITY.md](SECURITY.md).

- **Sessions outlive everything but the machine.** Close the tab, lose the network, restart the web server: programs keep running on the server.
- **Same state everywhere.** Every browser, window and device sees the same terminals, tabs and banners.
- **Any CLI.** Claude Code, Codex, Gemini CLI, shells, editors: these are real terminals, rendered with xterm.js, the same engine as VS Code's terminal.
- **Tabs and banners.** Group terminals into named, coloured tabs, each with its own arrangement of windows and its own URL, and give each terminal a note saying what it is doing.
- **Never garbled by viewing.** A terminal's size changes only when you resize it yourself. Tiles, windows and zoom only scale the font, so opening a session on another screen never makes a program redraw or lose its scrollback.

## Quick start

These steps run on the dev server (Linux or macOS). You need [Bun](https://bun.sh) 1.3.5 or later: `curl -fsSL https://bun.sh/install | bash` installs it. If your home directory is small, install Bun on a bigger disk with `curl -fsSL https://bun.sh/install | BUN_INSTALL=/local/$USER/bun bash`, and clone there too.

**1. Install.**

```sh
git clone https://github.com/YangXu1990uiuc/spectraweaver
cd spectraweaver
bun install
bun run install-cli
```

`install-cli` puts the `spectraweaver` command in `~/.local/bin`. If that directory is not on your `PATH`, it prints the line to add to your shell's startup file.

**2. Keep state on a local disk,** if your home directory is small or on NFS. Do it before the first `up`; otherwise skip this step.

```sh
spectraweaver config state-dir /local/$USER/spectraweaver
```

Any directory on a local disk works, such as one under `/local`, `/scratch` or `/data`. Keep the path short, because it holds the daemon's Unix socket (at most about 100 characters). The setting is saved in your home directory, so every host that shares it uses the same path, each in its own subdirectory.

**3. Set a password.** You sign in with it from the browser. It needs at least 8 characters.

```sh
spectraweaver passwd
```

**4. Start it.** On a network you trust, such as your company's internal network, let it listen on the network so that your laptop can open it directly:

```sh
spectraweaver up --host 0.0.0.0 --allow-remote
```

`up` remembers these options, so afterwards plain `spectraweaver up` does the same. It warns that it listens over plain HTTP, then prints the address to open:

```text
server  started at http://devbox:7778
Bookmark http://devbox:7778/ and sign in with your password.
If the name does not resolve there, use http://10.1.2.3:7778/
```

On a shared server, every user gets their own port (the first free one from 7777) and keeps it.

To stay off the network, run plain `spectraweaver up` and reach it through SSH instead (see [Reaching it from your laptop](#reaching-it-from-your-laptop)).

Then have it start again whenever the server reboots:

```sh
spectraweaver autostart on
```

This adds one `@reboot` line to your crontab on this host (your other crontab lines stay as they are; `spectraweaver autostart off` removes it). At boot, cron runs `spectraweaver up` in your login shell, so terminals get the same `PATH` as when you sign in, and it keeps trying for 5 minutes if your home directory or the network comes up late. Its output goes to `autostart.log` in the state directory.

**5. Open it on your laptop.** Open the address, sign in, and bookmark it. A normal browser tab keeps Ctrl+W, Ctrl+T and Ctrl+N for itself; for them to reach the terminal, open the page as an app window. On Windows, press Win+R and run:

```text
msedge --app=http://devbox:7778/
```

For a desktop shortcut, give the full path: `"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app=http://devbox:7778/`. Chrome works the same way (`chrome --app=…`), as does `google-chrome --app=…` on Linux.

Closing the browser leaves everything running. After the server reboots, SpectraWeaver starts again by itself (with `autostart on`; otherwise run `spectraweaver up`); press **↻ Restore** to bring your terminals back (see [Using it](#using-it)). To update, see [Upgrading](#upgrading).

### Reaching it from your laptop

- **Listening on the network** (step 4) needs the least setup, but it is plain HTTP: anyone who can watch the network can read your password and your terminals. Use it only on a network you trust. Ctrl+C and Ctrl+V work, and so do copies made by programs (OSC 52) right after a key press or click, which covers Claude Code and Codex; a program copying on its own later is blocked by the browser, which allows that only on HTTPS or `localhost`.
- **An SSH tunnel** keeps the server on 127.0.0.1 (plain `spectraweaver up`). Use the port that `up` printed:
  - **VS Code Remote-SSH** forwards the port by itself while it is connected: open the link on your laptop as it is.
  - **Otherwise, run this on your laptop** and keep it running (Windows 10 and 11 include `ssh`; use PowerShell):
    ```sh
    ssh -N -L 7777:localhost:7777 your-dev-server
    ```
    To forward every time you connect, add `LocalForward 7777 localhost:7777` under the server's `Host` entry in `~/.ssh/config`.
  - Browsers treat `localhost` as a secure context, so every clipboard feature works through a tunnel.
- **Switching back** to localhost only: `spectraweaver down && spectraweaver up --host 127.0.0.1`.
- **Without a password,** `up` prints a sign-in link with a token instead; `spectraweaver token` prints it again.

## Using it

- **Tabs:** ＋ adds a tab. Double-click a tab to rename it; right-click to recolour it, open it in a new window, or delete it. Each tab has its own URL (`#t=…`) and its own arrangement of windows. Drag a terminal by its ⠿ grip onto a tab to move it there. Deleting a tab moves its terminals to the neighbouring tab.
- **A terminal's id:** every window shows it at the left of its header (`7298ca7b`): what `spectraweaver ls` lists the terminal by, what every command takes, and what agents quote. Click it to copy it; right-click the header (or the terminal's task on a board) and choose **Copy title** to copy all of it to pass on: the id, the terminal's name, its program's title and its tab (`7298ca7b · eval sweep · codex · sweep · tab plain`).
- **Windows:** every terminal is a window: drag its header to move it, its edges or corners to resize it, click one to bring it to the front, as on a desktop. The arrangement is stored with the tab, so every browser shows it. A new terminal takes the first free quarter of the screen (the tab's 2 × 2 grid), else cascades. Tick **Snap to grid** in the top bar to make windows land on grid lines (36ths of the workspace, so halves, thirds and quarters line up); hold Alt while dragging to do the opposite. **×** closes a terminal, after asking; in a tab with a task board, **×** only puts the window away (see below).
- **New terminal:** **+ New terminal** opens one at once in a free spot, sized to fill its window at your usual text size, in the directory of the terminal you used last. **▾** beside it opens a dialog for a working directory, a startup command (such as `claude`) or an exact size; its size fields start from the same recommendation, and typing a text size in pixels sets the numbers.
- **Resize:** drag a window's edges or corners and the terminal resizes with it, keeping its text size; the program is told the new size and redraws. For exact numbers, or to choose a text size in pixels (the terminal then takes the most cells that fit at that size), click the size in the tile's header. Every browser follows, since the size belongs to the terminal rather than to the view. Full-screen programs redraw cleanly; inline tools that reprint their output when the width changes (Codex, Gemini CLI) clear the screen and lose their scrollback.
- **Banner:** click the title area of a tile and type what the terminal is for (a click that does not drag the window).
- **Text size:** Ctrl/Cmd + `=` / `-` / `0`, or Ctrl + mouse wheel. Below 100% only the font changes and the rest of the tile stays blank; 100% fills the tile. Pressing Ctrl + `=` at 100% makes the text larger still by giving the terminal fewer columns and rows (a resize: the program is told and redraws), so a terminal whose text has become too small is read again in a few presses.
- **Focus one terminal:** ⤢ on its tile. ↗ opens it in its own window.
- **Attention:** when a terminal rings the bell, its tile, its tab and the browser tab title are marked until you look at it.
- **What each agent is doing:** a terminal running Claude Code or Codex says it in a few plain words on its header: **working**, **idle**, **needs approval** or **needs you** (a permission prompt, a question, a dialog), or **stopped** and why (`at capacity`, `usage limit`, `rate limited`, `safety block`, `context full`, `connection failed`, `login needed`, `API error`). Nothing else on a window or a tab marks it: a window is looked at for what its terminal says, and a dialog or a stop shows there. Each window keeps its own colour, which tells the windows apart. The state is what the agents record of themselves (Claude Code's session registry and transcript, Codex's rollout); nothing is guessed from what a screen shows, and where the record does not say, the badge reads **state unknown**. Two things only the screen shows are read off it and say so: Codex's approval prompt ("needs approval (screen)") and a dialog before Claude Code's first prompt, such as whether to trust a folder. A time the server only watched is at least that long ("idle 3h+"). Hover over the badge for the agent's own words and where each part comes from.
- **Hooks, for more and for certain:** `spectraweaver hooks install` has Claude Code and Codex tell SpectraWeaver of their turns as they happen, through entries in their own configuration (`~/.claude/settings.json`, `~/.codex/hooks.json`; the file as it was is kept beside it, and `spectraweaver hooks uninstall` takes them out). With them: since when a turn has run, the tool call an agent is in and for how long ("working 3h, in Bash 2h50m"), a model switch the moment it is made, and Codex's approval prompts from Codex itself. The entries do nothing outside SpectraWeaver's terminals. Codex asks you once, in `/hooks`, to trust them. Run it yourself: it is not something an agent should do to your configuration.
- **From the command line, or from an agent:** `spectraweaver ls`, `new`, `read`, `send`, `wait`, `banner`, `show`, `hide` and `close` (see Commands) let a script or a coordinating agent open terminals, see what each one's agent is doing (and its model, what a dialog asks, when a usage limit lifts), read its screen or just its latest reply, and answer it, as you would in the browser. A terminal opened from a terminal lands in the same tab. `spectraweaver ls --json` gives everything, with each terminal's agent state; `SPECTRAWEAVER_SESSION_ID` tells a program which terminal it runs in.
- **Files and screenshots:** drop files on a terminal's window, or paste a screenshot into it (Ctrl+V on Windows, Ctrl+Shift+V on Linux, ⌘V on macOS), and they are uploaded to the machine the terminal runs on (`/tmp/spectraweaver-<uid>/uploads`, private to you, kept a week, up to 25 MB each); their paths are typed into the terminal, so an agent can look at them.
- **Task board:** one agent can coordinate others. Start it in a terminal of a tab and tell it, in your own words, how to split and track the work, adding *"Use spectraweaver to run worker terminals and keep this tab's task board; run `spectraweaver guide lead` and `spectraweaver board --help` first."* It opens a terminal per worker (`spectraweaver new --task T2 …`), sets the tasks once as a small JSON (`spectraweaver board set`), and from then on it and its workers change single tasks (`spectraweaver board update`). The board is a window in the tab: the tasks and what each waits for as a graph, with what the terminal working on each is doing. A card's colour is what its task is: grey to do, blue in progress, green done. One more colour, yellow, is for a task that is not moving, whatever the reason: its agent stopped (an error, a usage limit) or sits idle while the task is "in progress", a dialog is open, its terminal is closed, the task is blocked, or a question is open on it, for its lead or for you. The card says why in words, and the yellow tasks are listed above the graph, the longest stopped first, so you do not have to look for them. "In progress" is not just the agent's word: a task whose worker has stopped turns yellow by itself. A direction the lead gives up is **dropped**: dark red and struck through, kept on the board with why. Tasks done or dropped more than a day ago are put by (**+N done put by** shows them). Right-click a task that names no terminal to say which one works on it. The first board puts itself on the left and the agent on the right; its workers start put away. A worker's window is named by its task, from the board (`T28 Small model trainer`), so there is no banner to keep up; the agent's own window says `lead · <board title>`. Click a task for its details in the bar at the bottom (point at the bar to read a long note in full); double-click it to open its terminal over the board, look or step in, and put it away again with **×**: in this tab **×** never ends a program. To end one, right-click its task (or its window's header) and choose **Terminate…**. The board and the agent's window have no **×**; resize them to make room. Terminals put away that no task names are the lead's to keep track of (`spectraweaver ls` lists them); the tab's **⋯** menu brings one out. Drag the board's background to pan; Ctrl + wheel (or Ctrl + `=` / `-`) zooms and Ctrl + `0` fits it to the window again. The graph runs whichever way fits the window better, or the way you set with the ↓ / → button. **Show board** in a tab's menu opens an empty board that explains how to start. How the work is split, tracked (a repository, files) and coordinated is up to your prompt; SpectraWeaver keeps the board the agents give it, shows it, and says who on it needs someone.
- **Restore after a reboot:** a reboot, or `spectraweaver down --all`, ends every terminal. SpectraWeaver keeps note of each one while it runs (tab, window, size, directory, and the Claude Code or Codex conversation in it), so afterwards **↻ Restore N** in the top bar opens them again where they were, each agent resuming the same conversation with flags such as `--dangerously-skip-permissions` and `--model`. An agent comes back at its prompt; tell it to continue. A plain shell comes back in its directory; whatever ran in it does not restart. **Forget** drops the ones you no longer need.
- **Resume a recent conversation:** **↻ Restore** also lists the Claude Code and Codex conversations of the last two weeks that no terminal is on, read from the agents' own files; tick some and **Open** them in new terminals.
- **Updating Claude Code or Codex:** `spectraweaver down --all`, update them, `spectraweaver up`, then **↻ Restore**.
- **Copy and paste** follow VS Code on each OS:
  - Windows: Ctrl+C copies when text is selected (otherwise it interrupts the program), and Ctrl+V pastes.
  - Linux: Ctrl+Shift+C and Ctrl+Shift+V.
  - macOS: Cmd+C and Cmd+V.
  - Programs that use the mouse, such as Claude Code and Codex, select text themselves and copy it with their own keys (shown as sent to the terminal), which works. To select in the terminal instead, hold Shift while dragging (Option on macOS).
- **When typing feels slow:** hover the dot beside "SpectraWeaver", top left. It says how long a key's way to the daemon and back takes, measured every two seconds, and where the time went: the daemon, the network, or the server or the page being held by other work. A slow moment shows beside the dot by itself ("340 ms"). If those numbers are quick and typing is still slow, it is the program in the terminal that answers slowly.
- **Browser shortcuts:** a normal browser tab keeps Ctrl+W, Ctrl+T and Ctrl+N for itself, so they never reach the terminal. Open the page as an app window instead: launch the browser with `--app=URL` (Quick start, step 5), or, over an SSH tunnel, install the page as an app in Chrome or Edge.

## Shared servers, small or NFS home directories

Every user runs their own instance. The first `up` picks the first free port from 7777 and remembers it, so your bookmark keeps working; use `--port N` to choose one. Sign-in is required even on localhost, because other users on the machine can reach 127.0.0.1.

Only a few kilobytes live in your home directory (`~/.config/spectraweaver`: the token, the password hash and settings), shared by all your hosts, so one password works everywhere. Everything else is per host, in `~/.local/state/spectraweaver/<hostname>/` or under the directory set with `config state-dir` (Quick start, step 2), so several servers sharing an NFS home never step on each other. Moving state later requires stopping everything, which ends every session:

```sh
spectraweaver down --all
spectraweaver config state-dir /local/$USER/spectraweaver
spectraweaver up
```

SpectraWeaver uses no file locks and no SQLite, the usual sources of NFS trouble. It writes every file atomically (write, then rename) and warns when the state directory is on a network filesystem. `SPECTRAWEAVER_HOME=/path` relocates config and state together, if you prefer an environment variable.

## Commands

| Command | What it does |
|---|---|
| `spectraweaver up [--port N] [--allow-host NAME]` | Start the daemon and the server in the background; later runs remember the options. (`--host ADDR --allow-remote` listens beyond localhost; read [SECURITY.md](SECURITY.md) first.) |
| `spectraweaver down [--all [--force]]` | Stop the server. `--all` also stops the daemon, which ends every session; run inside a SpectraWeaver terminal it is refused without `--force`, as an agent may be the one running it. |
| `spectraweaver status` | Show what is running, from which copy of the code (`v0.1.0+184d712`: the version and its commit), and whether it starts at boot. It says when the daemon or the server runs older code than the commands do, and what picking that up costs. |
| `spectraweaver version` | This copy's version and commit. |
| `spectraweaver autostart [on \| off]` | Start SpectraWeaver when this host boots (a crontab `@reboot` line), or stop doing so. |
| `spectraweaver passwd [--clear]` | Set (or remove) the password for signing in from the browser. |
| `spectraweaver token [--rotate]` | Print the login token and link; `--rotate` replaces the token and signs out every browser. |
| `spectraweaver config` / `config state-dir PATH \| --reset` | Show where config and state live, or move this host's state. |
| `spectraweaver whoami [--json]` | Run in a SpectraWeaver terminal: which terminal this is, its tab, and what the tab's board says of it (its lead, or the tasks it works on and where their lead is). For an agent to know its own place among several tabs. |
| `spectraweaver ls [--json] [--tab NAME \| --all]` | List terminals, tab by tab under each tab's name (run in a SpectraWeaver terminal: only its own tab, marked as such, unless `--tab` or `--all`): each one's name, and what its coding agent is doing (working, idle, waiting for an answer, or stopped and why) and its model; `--json` adds what a waiting agent's dialog asks (`detail`) and when a usage limit lifts (`resetsAt`). |
| `spectraweaver new [--tab NAME] [--task ID] [--banner TEXT] [--size 160x48] [--cwd DIR] [--show] [-- COMMAND]` | Create a terminal (160 × 48 unless `--size`: large, so `read` shows more) and print its id; `COMMAND` is typed into its shell. `--task`: it is for that task of the tab's board, which names it from the start (and is in progress). It lands in the tab of the terminal the command runs in, else the first tab; a tab name no tab has yet makes a new tab. In a tab with a board it starts put away, unless `--show`. |
| `spectraweaver read ID [--lines N \| --reply]` | Print a terminal's screen as text; `--lines N` prints its last N lines, scrollback included; `--reply` prints only its agent's latest reply, from the agent's conversation. |
| `spectraweaver send ID TEXT… [--no-enter]` | Type text into a terminal and press Enter. `-` reads it from standard input; several lines go in as one paste. It lands in the terminal's input box, in the middle of anything a person is typing there, so agents should pass work and results through files (a worker gets its task with its first prompt, `new -- claude "…"`) and keep `send` for getting a stopped agent going again. It says when the agent there is at work (the text waits in its input) or has a dialog open (the text went into the dialog). |
| `spectraweaver send ID --key NAME…` | Press keys: `enter`, `esc`, `tab`, `shift-tab`, arrows (`up`…), `backspace`, `ctrl-` and a letter (`ctrl-c`; `ctrl-u` clears an input line), or a single character such as `1`. |
| `spectraweaver wait [ID…] [--board] [--until STATES] [--all] [--changed] [--timeout 30m]` | Wait until one of the terminals stops working (idle, waiting, stopped, exited, or `lifted`: a usage limit that has; `--all`: all of them) and print it. `--board`: also until a task of the board changes (not by this terminal), printing what changed and from which terminal, or until the terminal of a task in progress stops working. It starts from what this terminal last saw of the board (its last `wait --board` or `board status`), so what happened between two waits is told first and nothing is lost. `--changed` counts only a state entered after the wait began, as after a `send`. After `--timeout` (30 minutes unless given; `none` waits for ever) it returns anyway, exit status 124, listing how long each has been doing what it does: time to look in, as a job that hangs keeps its terminal working. The timeout holds whatever the server does: a wait goes on through a restart of the server, and says so if the server has stopped answering. |
| `spectraweaver alarm [--every 30m [TEXT…] \| off] [--for ID]` | A reminder typed into a terminal (the one it runs in, or `--for` another) each time its agent has sat idle that long, for ever: for a coordinating agent that forgets to have itself woken. Without `TEXT`, a reminder to patrol; alone, it shows the alarm; `off` ends it. Nothing is typed while the agent works or has a dialog open, or within two minutes of your typing there; a board's lead is left alone while every task of its board is done. The window shows ⏰ while one is set. |
| `spectraweaver banner ID TEXT` | Set a terminal's banner. A terminal a task on a board names is called by that task instead (its window shows the task's id and title), until no task names it. |
| `spectraweaver resize ID COLSxROWS` | Change a terminal's size; the program is told and redraws. |
| `spectraweaver show ID` | Bring a terminal's window out, in front. |
| `spectraweaver hide ID` | Put a terminal's window away (only in a tab with a board, which brings it back); it keeps running. |
| `spectraweaver hooks [status \| install \| uninstall \| print] [claude \| codex]` | Have Claude Code and Codex report their turns, tool calls, approval prompts and model to SpectraWeaver, by entries in their own configuration; `print` shows the entries, to add by hand. |
| `spectraweaver close ID [--other-tab]` | Close a terminal, ending its program. A terminal of another tab than the command runs in is refused without `--other-tab`. |
| `spectraweaver board set [FILE \| -] [--force] [--tab NAME]` | Set a tab's task board from JSON (`spectraweaver board --help` gives the format); without `--tab`, the board of the tab the command runs in. A file older than the board that would undo a task changed since is refused, unless `--force`. |
| `spectraweaver board update TASK [--status S] [--note TEXT] [--ask QUESTION] [--title TEXT] [--after IDS] [--session ID] [--link URL]` | Change one task of the board (or add one, given both `--title` and `--status`: a mistyped id is refused, not made a task); `""` removes a field. A worker marks its own task, and one that marks a task naming no terminal is taken to work on it. `--ask` puts a question on the task: the lead's is for you, a worker's is for its lead. `--status` is `todo`, `wip`, `done`, `blocked`, or `dropped` for a direction given up (say why in `--note`); `--status done --close-terminal` (or `dropped`) closes the task's terminal too. |
| `spectraweaver board rm TASK [--close-terminal]` | Remove one task (not one another task waits for). |
| `spectraweaver board lead [--take \| ID]` | Who keeps the board: the terminal that first set it, whoever sets it later. `--take` makes the terminal the command runs in the lead (for a lead started again in a new terminal). |
| `spectraweaver board status` | Everything at a glance, as text: what waits for you and what workers ask the lead, the tasks whose terminal stopped (with how its agent's last reply ends), tasks in progress that name no terminal, terminals still open whose tasks are done, every task with its note and its terminal's state. |
| `spectraweaver board show [--since 30m] [--tab NAME]` | Print a tab's board as JSON, each task with when it last changed and from which terminal (`--since`: only those changed since). |
| `spectraweaver board clear [--tab NAME]` | Remove a tab's board. |
| `spectraweaver guide [lead \| worker]` | How to run a board well, written for the coordinating agent and for its workers. |
| `spectraweaver daemon` | Run the daemon in the foreground (for debugging, or under a service manager). |
| `spectraweaver server [--port N] [--host ADDR --allow-remote] [--allow-host NAME]…` | Run the server in the foreground. |

`bun run install-cli [DIR]` installs the command as a small script in `~/.local/bin` (or `DIR`) that runs your checkout, so `git pull` updates it; run it again if you move the checkout. Without it, run `bun run dev <command>` inside the checkout.

## Upgrading

```sh
cd spectraweaver
git pull
bun install
spectraweaver down && spectraweaver up
```

Then reload the page. This restarts only the web server, which picks up the new UI and server code; sessions keep running. The daemon is replaced only by `spectraweaver down --all`, which ends every session; afterwards **↻ Restore** opens them again, resuming their agents' conversations, but programs other than Claude Code and Codex start over.

The commands themselves run the new code as soon as it is pulled. `spectraweaver status` says whether what is still running does: each part shows the version and commit it was started from, and the server or the daemon is said to run older code only when files it is made of have changed since. Most updates change nothing of the daemon's. Each release's notes say what to do after upgrading to it: see [Releases](https://github.com/YangXu1990uiuc/spectraweaver/releases).

## How it works

A small daemon owns the terminals (PTYs) and keeps a headless copy of each screen, using the same xterm.js engine that runs in the browser. The web server is a separate process: it can restart or be upgraded without touching running programs. When a browser connects, it gets a snapshot of each screen and then the live output. See [DESIGN.md](DESIGN.md) for the reasoning and the roadmap.

## Development

```sh
bun test                 # unit and integration tests
bun run typecheck
bun run check-headers    # every source file needs the license header
SPECTRAWEAVER_DEV=1 bun run dev server --port 7788   # server in the foreground
```

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE) for attribution requirements. Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
