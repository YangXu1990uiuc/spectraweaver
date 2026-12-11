// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// The command line's usage text and option parsing.

import { VERSION } from "./common/version.ts";

export const FIRST_PORT = 7777;
const BOOLEAN_FLAGS = new Set(["all", "clear", "rotate", "reset", "allow-remote", "json", "no-enter", "show", "changed", "reply", "board", "force", "close-terminal", "take", "other-tab"]);

export const USAGE = `spectraweaver ${VERSION}: persistent terminals in the browser

Usage:
  spectraweaver up [--port N] [--host ADDR --allow-remote] [--allow-host NAME]...
                        start the daemon and the server in the background
                        (the first run picks a free port from ${FIRST_PORT} and remembers it;
                        listening beyond localhost needs --allow-remote: see SECURITY.md)
  spectraweaver down [--all [--force]]
                        stop the server; --all also stops the daemon, ending every session
                        (refused from inside a SpectraWeaver terminal without --force: it is
                        the person's to decide)
  spectraweaver status    show what is running, and from which copy of the code ("v0.1.0+184d712":
                        the version and its commit); it says when the daemon or the server
                        runs older code than these commands, and what picking it up costs
  spectraweaver version   this copy's version and commit
  spectraweaver autostart [on | off]
                        start SpectraWeaver when this host boots (a crontab @reboot line);
                        without on or off, say whether it does
  spectraweaver passwd [--clear]
                        set (or remove) the password for signing in from the browser
  spectraweaver token [--rotate]
                        print the login token and link; --rotate replaces it
  spectraweaver config    show where config and state live
  spectraweaver config state-dir PATH | --reset
                        keep state (socket, logs, tabs) under PATH, e.g. on a local disk
                        when the home directory is small or on NFS

Terminals (for scripts and coding agents too; ID is a terminal's id, from \`ls\` or \`new\`).
Every terminal is in one tab, and a tab is one team's: its board, its lead, its workers. Run in
a SpectraWeaver terminal, a command means that terminal's own tab unless told otherwise, and
says so when the ID it is given is another tab's:
  spectraweaver whoami [--json]
                        which terminal this is, its tab, and what the tab's board says of it:
                        its lead, or the tasks it works on and where their lead is
  spectraweaver ls [--json] [--tab NAME | --all]
                        list terminals, tab by tab under each tab's name (from a SpectraWeaver
                        terminal: only its own tab, unless --tab or --all): what each one's
                        coding agent is doing (working, idle, waiting for an answer, stopped
                        and why, or unknown where its own record does not say), its model and
                        its name. "idle 3h+": at least that long; "(read off its screen)": not
                        its own record; with hooks, the tool call it is in. --json adds what
                        a waiting agent's dialog asks, and when a usage limit lifts
  spectraweaver new [--tab NAME] [--task ID] [--banner TEXT] [--size 160x48] [--cwd DIR] [--show]
                    [-- COMMAND...]
                        create a terminal (160x48 unless --size) and print its id; COMMAND is
                        typed into its shell. It lands in the tab of the terminal the command
                        runs in, or the first tab; a tab name that no tab has yet makes a new
                        tab. --task: it is for that task of the tab's board, which then names
                        it (and is in progress, if it was to do). In a tab with a board it
                        starts put away (its task brings it out), unless --show
  spectraweaver read ID [--lines N | --reply]
                        print a terminal's screen as text; --lines N prints its last N lines,
                        scrollback included; --reply prints only its agent's latest reply
  spectraweaver send ID [--no-enter] [--] TEXT...
                        type TEXT into a terminal and press Enter; TEXT "-" reads standard input,
                        and text of several lines goes in as one paste (-- before text that
                        starts with --). It lands in the terminal's input box, in the middle of
                        anything a person is typing there: pass results through files instead.
                        It says when the agent there is at work (the text waits in its input)
                        or has a dialog open (the text went into the dialog)
  spectraweaver send ID --key NAME [--key NAME]...
                        press keys: enter, esc, tab, shift-tab, up, down, left, right, backspace,
                        ctrl- and a letter (ctrl-c; ctrl-u clears an input line), or a single
                        character
  spectraweaver wait [ID...] [--board [--tab NAME]] [--until STATES] [--all] [--changed]
                     [--timeout 30m]
                        wait until one of the terminals stops working (--all: all of them) and
                        print it; STATES, comma-separated: idle, waiting, stopped, exited (all
                        four by default), or lifted (a usage limit that has). --changed counts
                        only a state entered after the wait began, as after a send. --board:
                        return too once a task of the board changes, not by this terminal, or
                        a task's terminal stops working while the task is in progress (when
                        it stops, not while it stays stopped), and say what happened: also
                        what happened since this terminal's last wait --board or board
                        status, so nothing between two waits is lost. After
                        --timeout (30m by default; none waits for ever) it returns anyway,
                        with status 124 and how long each has been doing what it does: time
                        to look in. The timeout holds whatever the server does: a wait goes
                        on through a restart of the server, and ends at its timeout (saying
                        so) if the server has stopped answering
  spectraweaver alarm [--every 30m [TEXT...] | off] [--for ID]
                        a reminder typed into a terminal (this one, or --for another) each
                        time its agent has sat idle that long, for ever: for a coordinator
                        that forgets to have itself woken. Without TEXT, a reminder to
                        patrol; alone, shows the alarm; off ends it. Not typed while the
                        agent works or has a dialog open
  spectraweaver banner ID TEXT
                        set a terminal's banner (a terminal a board's task names shows its task
                        instead, until no task names it)
  spectraweaver resize ID COLSxROWS
                        change a terminal's size; the program is told and redraws
  spectraweaver show ID   bring a terminal's window out, in front
  spectraweaver hide ID   put a terminal's window away (in a tab with a board); it keeps running
  spectraweaver close ID [--other-tab]
                        close a terminal, ending its program; one of another tab than the
                        command runs in is refused without --other-tab

Task boards (for an agent coordinating others; \`spectraweaver board --help\` explains them):
  spectraweaver board set [FILE | -] [--force] [--tab NAME]
                        replace a tab's board: its tasks and what each waits for, drawn as a
                        graph with the live state of the terminal working on each. A file
                        older than the board that would undo a change made since is refused,
                        unless --force. The terminal that first sets it is its lead
  spectraweaver board update TASK [--status S] [--note TEXT] [--ask QUESTION] [--tab NAME] ...
                        change one task (or add one, given --title and --status); --ask: a
                        question, a worker's for its lead, the lead's for the person;
                        --status done (or dropped: given up) --close-terminal closes its
                        terminal too
  spectraweaver board rm TASK [--close-terminal] [--tab NAME]
                        remove a task
  spectraweaver board status [--tab NAME]
                        everything at a glance, as text
  spectraweaver board show [--since 30m] [--tab NAME]
                        the board as JSON
  spectraweaver board lead [--take | ID] [--tab NAME]
                        who keeps the board; --take: this terminal does from now on
  spectraweaver board clear [--tab NAME]
                        remove the board
  spectraweaver guide [lead | worker]
                        how to run a board well, for the coordinating agent and its workers

What the agents are doing (ls, the board, wait) is what they record of themselves; nothing is
guessed from a screen. With their hooks installed they say more, and say it as it happens:
  spectraweaver hooks [status | install | uninstall | print] [claude | codex]
                        have Claude Code and Codex tell SpectraWeaver of their turns, tool
                        calls, approval prompts and model, by entries in their own
                        configuration (~/.claude/settings.json, ~/.codex/hooks.json; the file
                        as it was is kept beside it). For the person to run: it changes how
                        every session of theirs starts, though the entries do nothing outside
                        SpectraWeaver's terminals. Codex asks once, in /hooks, to trust them.
                        print: the entries, to add by hand

In the foreground (for debugging, or under a service manager):
  spectraweaver daemon    run the daemon in the foreground
  spectraweaver server [--port N] [--host ADDR --allow-remote] [--allow-host NAME]...
                        run the server in the foreground
`;

export interface Flags {
  values: Map<string, string[]>;
  rest: string[];
}

/**
 * Splits options from arguments. With `freeText`, the arguments are text to type or a command
 * to run, and an unknown option says how to pass text that looks like one.
 */
export function parseFlags(args: string[], known: string[], options: { freeText?: boolean } = {}): Flags {
  const values = new Map<string, string[]>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    // At the first "=": the value may hold more ("--banner=a=b").
    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg.slice(2) : arg.slice(2, equals);
    const inline = equals < 0 ? undefined : arg.slice(equals + 1);
    if (!known.includes(name)) {
      if (options.freeText) fail(`unknown option --${name}; to pass text that starts with --, put -- before the text`);
      // In a line: the whole usage, a hundred lines of it, buried the one that mattered, and an agent read them all.
      fail(`unknown option --${name}${known.length > 0 ? ` (this command takes ${known.map((option) => `--${option}`).join(", ")})` : ""}; \`spectraweaver help\` lists every command`);
    }
    const value = BOOLEAN_FLAGS.has(name) ? "true" : (inline ?? args[++i]);
    if (value === undefined) fail(`--${name} needs a value`);
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  return { values, rest };
}

/** Fails if a command that takes no arguments (only options) was given some. */
export function noArguments(flags: Flags, command: string): void {
  if (flags.rest.length > 0) fail(`spectraweaver ${command} takes no argument "${flags.rest[0]}" (\`spectraweaver help\` lists the options)`);
}

/** Whether -h or --help comes before any "--": the person asks how to use the command. */
export function asksForHelp(args: string[]): boolean {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).some((arg) => arg === "-h" || arg === "--help");
}

/** "90s", "30m", "2h", "1d", or seconds, in ms; `option` names it in the error. */
export function duration(text: string, option: string): number {
  const match = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(text.trim());
  if (!match) fail(`${option} takes a duration such as 90s, 30m or 2h, not ${JSON.stringify(text)}`);
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(match[2] ?? "s") as "s" | "m" | "h" | "d"];
}

/** A while, briefly: "45s", "12m", "6h50m", "2d3h". */
export function elapsed(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 > 0 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 > 0 ? `${days}d${hours % 24}h` : `${days}d`;
}

export function flag(flags: Flags, name: string): string | undefined {
  return flags.values.get(name)?.at(-1);
}

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
