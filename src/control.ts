// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// Commands that work with terminals: list, create, read, type into, label and close them. They
// are for scripts and coding agents as much as for people: a coordinating agent can open
// terminals for others, see what each is doing, read their screens and answer them.

import { resolve } from "node:path";
import { ownTab } from "./board-cli.ts";
import { duration, elapsed, fail, flag, noArguments, parseFlags } from "./cli-args.ts";
import { shellQuote } from "./server/agents.ts";
import type { AgentReply } from "./server/control-api.ts";
import { callServer, daemonCall, daemonHello, serverAccess, serverAccessWithin, serverCall } from "./client.ts";
import { type Paths, resolvePaths } from "./common/paths.ts";
import { readMark, writeMark } from "./wait-mark.ts";
import {
  type AgentStatus,
  type Alarm,
  type Board,
  type BoardTask,
  NEW_TERMINAL_SIZE,
  type ScreenText,
  type SessionInfo,
  type SessionView,
  type TabView,
} from "./common/protocol.ts";
import { attention, stalled } from "./common/attention.ts";
import { boardName, questions, tasksInProgress, tasksOf } from "./common/board-terminals.ts";
import { sameTask } from "./server/board.ts";

interface Listing {
  sessions: SessionView[];
  tabs: TabView[];
}

/** The pause between typed text and the Enter after it, so the program takes the Enter as a key press. */
const ENTER_DELAY_MS = 200;
const KEY_DELAY_MS = 50;

const KEYS: Record<string, string> = {
  enter: "\r",
  esc: "\x1b",
  escape: "\x1b",
  tab: "\t",
  "shift-tab": "\x1b[Z",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  backspace: "\x7f",
  space: " ",
};

/** The bytes of a key by name: one of KEYS, ctrl- and a letter ("ctrl-u" clears an input line), or a single character. */
function keyBytes(name: string): string | undefined {
  const lower = name.toLowerCase();
  const control = /^ctrl-([a-z])$/.exec(lower);
  if (control) return String.fromCharCode(control[1]!.charCodeAt(0) - 96);
  return KEYS[lower] ?? (name.length === 1 ? name : undefined);
}

/**
 * `ls`: the terminals of one tab, or of all. Run in a SpectraWeaver terminal it lists that
 * terminal's tab unless told otherwise (--tab, --all): a coordinating agent sees its workers,
 * not the work of other tabs, and hears how many it does not see.
 */
export async function cmdList(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["json", "tab", "all"]);
  // A name given without --tab listed the own tab all the same, and read as if it had been heard.
  if (flags.rest.length > 0) fail(`usage: spectraweaver ls [--json] [--tab NAME | --all] (for one tab: --tab ${JSON.stringify(flags.rest[0])})`);
  if (flag(flags, "tab") !== undefined && flag(flags, "all") !== undefined) fail("--tab or --all, not both");
  const paths = resolvePaths();
  const listed = await serverCall<Listing>(paths, "GET", "/api/v1/sessions");
  if (!listed) {
    // Without the server there are no tabs, banners or agents: only what the daemon knows.
    const sessions = await daemonCall<SessionInfo[]>(paths, { op: "list" });
    if (flag(flags, "json")) {
      console.log(JSON.stringify({ sessions, tabs: [] }, null, 2));
      return;
    }
    for (const session of sessions) console.log(`${session.id}  ${stateOf(session)}  ${session.title || session.cmd || session.cwd}`);
    console.error(
      flag(flags, "tab")
        ? "(the server is not running: these are all the terminals, as tabs, banners and agents are the server's)"
        : "(the server is not running, so tabs, banners and agents are not shown)",
    );
    return;
  }
  const wanted = flag(flags, "tab")?.trim().toLowerCase();
  const tabs = new Map(listed.tabs.map((tab) => [tab.id, tab]));
  const own = process.env.SPECTRAWEAVER_SESSION_ID;
  const ownTab = own && flag(flags, "all") === undefined ? listed.sessions.find((session) => session.id === own)?.tab : undefined;
  const inScope = (tab: TabView) => (wanted ? [tab.id, tab.name.toLowerCase()].includes(wanted) : ownTab ? tab.id === ownTab : true);
  const shownTabs = listed.tabs.filter(inScope);
  const sessions = listed.sessions.filter((session) => shownTabs.some((tab) => tab.id === session.tab));
  // Only when the tab was not asked for: the terminals left out, so their being there is no surprise.
  const elsewhere = !wanted && ownTab ? listed.sessions.length - sessions.length : 0;
  if (flag(flags, "json")) {
    // With the tasks the board gives each terminal, and their status.
    const withTasks = sessions.map((session) => {
      const tasks = tasksOf(tabs.get(session.tab)?.board, session.id).map((task) => ({ id: task.id, status: task.status }));
      return tasks.length > 0 ? { ...session, tasks } : session;
    });
    console.log(JSON.stringify({ sessions: withTasks, tabs: shownTabs, ...(ownTab && !wanted ? { elsewhere } : {}) }, null, 2));
    return;
  }
  // Tab by tab, each under its name, and this terminal's own said to be so: whose terminals are
  // whose is what an agent among several tabs gets wrong.
  const home = own ? listed.sessions.find((session) => session.id === own)?.tab : undefined;
  if (shownTabs.length === 0) console.log(wanted ? "no terminals in that tab" : "no terminals");
  const ordered = [...shownTabs.filter((tab) => tab.id === home), ...shownTabs.filter((tab) => tab.id !== home)];
  ordered.forEach((tab, index) => {
    const inTab = sessions.filter((session) => session.tab === tab.id);
    if (index > 0) console.log("");
    console.log(`${tabHeading(tab, home)}: ${inTab.length === 0 ? "no terminals" : `${inTab.length} terminal${inTab.length === 1 ? "" : "s"}`}`);
    printSessions(inTab, tabs, false);
  });
  if (own && sessions.some((session) => session.id === own)) console.log("(* is this terminal)");
  for (const tab of shownTabs) for (const line of askLines(tab.board, shownTabs.length > 1 ? tab.name : undefined)) console.log(line);
  if (elsewhere > 0) {
    const others = new Set(listed.sessions.filter((session) => session.tab !== ownTab).map((session) => session.tab)).size;
    console.log(
      `(only this terminal's tab; ${elsewhere} more terminal${elsewhere === 1 ? " is" : "s are"} in ${others === 1 ? "another tab" : `${others} other tabs`}: --all lists them)`,
    );
  }
}

/** `Tab "Project"`, and whether it is the tab of the terminal the command runs in. */
function tabHeading(tab: TabView, home: string | undefined): string {
  return `Tab ${JSON.stringify(tab.name)}${tab.id === home ? " (this terminal's tab)" : ""}`;
}

/**
 * One line per terminal, in columns: id, its tab (left out under a tab's heading), what its agent
 * is doing, and its name: on a board, the board's ("T26 Training run", "lead · …"), else its
 * banner or title. A terminal no longer working on a task the board has in progress is marked:
 * nothing will go on with that task.
 */
function printSessions(sessions: readonly SessionView[], tabs: ReadonlyMap<string, TabView>, tabColumn: boolean): void {
  if (sessions.length === 0) return;
  const own = process.env.SPECTRAWEAVER_SESSION_ID;
  const now = Date.now();
  const rows = sessions.map((session) => {
    const tab = tabs.get(session.tab);
    const stalled = stalledHere(session, tab, now);
    const state = (session.agent ? agentText(session.agent, now) : stateOf(session)) + (stalled.length > 0 ? `, ${stalled.join(", ")} in progress ⚠` : "");
    return [
      `${session.id}${session.id === own ? "*" : " "}`,
      ...(tabColumn ? [tab?.name ?? ""] : []),
      state,
      boardName(tab?.board, session.id, tab?.name ?? "")?.text || session.banner || session.title || session.cwd,
    ];
  });
  const last = rows[0]!.length - 1;
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  for (const row of rows) console.log(row.map((cell, column) => (column < last ? cell.padEnd(widths[column]!) : cell)).join("  "));
}

/**
 * The questions on a board only the person can answer, under a heading: nothing goes on with those
 * tasks until the person has said. Empty when there are none.
 */
export function askLines(board: Board | undefined, tabName?: string): string[] {
  const { person, lead } = questions(board);
  const where = tabName ? ` (${tabName})` : "";
  return [
    ...(person.length > 0 ? ["", `Waiting for the person to decide${where}:`, ...person.map((task) => `  ${task.id} ${task.title}: ${task.ask}`)] : []),
    // A worker's question: its lead answers it, or passes it on to the person by asking it again itself.
    ...(lead.length > 0
      ? [
          "",
          `Workers ask the lead${where} (answer, then close the question: board update ID --ask ""):`,
          ...lead.map((task) => `  ${task.id} ${task.title} (terminal ${task.askBy}): ${task.ask}`),
        ]
      : []),
  ];
}

/**
 * The ids of the tasks in progress a terminal no longer works on: its agent stopped, waits at a
 * dialog or has sat idle for a minute, or nothing runs in it. By the board's own rule
 * (common/attention.ts), so what `ls` marks is what the board in the browser shows bright.
 */
export function stalledHere(session: SessionView, tab: TabView | undefined, now: number): string[] {
  const board = tab?.board;
  if (!board) return [];
  return tasksOf(board, session.id)
    .filter((task) => stalled(task, attention(task, board, session, now)))
    .map((task) => task.id);
}

/** What `wait --until` takes: the ways a terminal stops working, and a limit that has lifted. */
const WAIT_STATES = ["idle", "waiting", "stopped", "exited", "lifted"] as const;
type WaitState = (typeof WAIT_STATES)[number];
/** By default, any way of no longer working (a lifted limit is a stop, so it counts already). */
const DEFAULT_UNTIL: readonly WaitState[] = ["idle", "waiting", "stopped", "exited"];
const WAIT_POLL_MS = 1000;
/** How long one look at the server may take; one that takes longer is tried again at the next. */
const WAIT_REQUEST_MS = 5000;
/** A server that has not answered for this long is gone, not restarting: the wait ends, and says so. */
const WAIT_SERVER_GONE_MS = 60_000;
/** How long after its timeout a wait ends by its own clock, if a look at the server still holds it. */
const WAIT_GRACE_MS = 10_000;
/**
 * A wait wakes up after this long even if nothing happened, for its agent to look in on
 * everything: a job that hangs keeps its terminal working, and nothing else would wake it.
 */
const WAIT_DEFAULT_TIMEOUT = "30m";
/** The exit status of a wait that timed out, as timeout(1) has it. */
export const WAIT_TIMED_OUT = 124;

/**
 * The states a terminal is in, for `wait`: its agent's activity (one not known yet, or idle with
 * a shell in the background, counts as working, as the server reports it); a stop whose limit
 * has lifted is "lifted" too; without an agent, whether its shell is at a prompt.
 */
function waitStates(session: SessionView | undefined, now: number): Set<WaitState | "working"> {
  if (!session || session.exited) return new Set(["exited"]);
  const agent = session.agent;
  if (!agent) return new Set([session.atPrompt ? "idle" : "working"]);
  if (agent.activity === "unknown") return new Set(["working"]);
  if (agent.activity === "stopped" && agent.resetsAt !== undefined && agent.resetsAt <= now) return new Set(["stopped", "lifted"]);
  return new Set([agent.activity]);
}

/**
 * `wait ID...` returns once one of the terminals stops working (`--all`: once all have), and
 * prints them; `--until` narrows the states that count, `--changed` counts only a state entered
 * after the wait began (after a send, say, before the agent has picked it up), and `--timeout`
 * gives up with status 124. `--board` returns as well once a task of the board changes (any but
 * this terminal's own changes), saying what changed and from which terminal, or once the
 * terminal of a task in progress stops working while the task is still in progress: nothing
 * would go on with it then. It asks the server once a second.
 */
export async function cmdWait(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["until", "timeout", "all", "changed", "board", "tab"]);
  const ids = [...new Set(flags.rest)];
  const watchBoard = flag(flags, "board") !== undefined;
  if (ids.length === 0 && !watchBoard) {
    fail("usage: spectraweaver wait [ID...] [--board [--tab NAME]] [--until idle,waiting,stopped,exited,lifted] [--all] [--changed] [--timeout 30m]");
  }
  if (flag(flags, "tab") !== undefined && !watchBoard) fail("--tab says which board to watch: give --board too");
  const until = new Set<WaitState>();
  const asked = flag(flags, "until");
  for (const word of asked === undefined ? DEFAULT_UNTIL : asked.split(",")) {
    const state = word.trim().toLowerCase();
    if (!WAIT_STATES.includes(state as WaitState)) fail(`--until takes ${WAIT_STATES.join(", ")}, not ${JSON.stringify(word)}`);
    until.add(state as WaitState);
  }
  // "none" waits for ever, which has to be asked for.
  const timeout = flag(flags, "timeout") ?? WAIT_DEFAULT_TIMEOUT;
  const deadline = timeout.trim().toLowerCase() === "none" ? Infinity : Date.now() + duration(timeout, "--timeout");
  const all = flag(flags, "all") !== undefined;
  const changed = flag(flags, "changed") !== undefined;
  const paths = resolvePaths();
  let boardQuery: string | undefined;
  if (watchBoard) {
    const tab = flag(flags, "tab")?.trim() || (await ownTab(paths));
    if (!tab) fail("--board: say which tab's board with --tab NAME (in a SpectraWeaver terminal, its own tab is the default)");
    boardQuery = `/api/v1/board?tab=${encodeURIComponent(tab)}`;
  }
  /** With --changed: the terminals seen outside the states waited for since the wait began. */
  const moved = new Set<string>();
  /** The board's tasks when the wait began, and its tab. */
  let before: Map<string, BoardTask> | undefined;
  let boardTab: string | undefined;
  let boardNow: Board | undefined;
  /** With --board: the terminals of tasks in progress seen working, since the wait began or before it (the mark). */
  const busy = new Map<string, number | null>();
  const self = process.env.SPECTRAWEAVER_SESSION_ID || undefined;
  /** Since when what a wait reports at once has been waiting to be told: the mark's time. */
  let sinceMark: number | undefined;
  // Where the server is and its token, read once: the wait asked the two files for them at every
  // look, some seven thousand reads in half an hour, and a read of a file that does not answer (a
  // home directory on a network filesystem that has stalled) holds the whole command, its timeout
  // with it. A wait is known to have sat for hours past its timeout with nothing to show.
  let access = serverAccess(paths);
  if (!access) fail("wait asks the server what the agents are doing; start it with `spectraweaver up`");
  // The timeout by a clock of its own too, whatever a look at the server is waiting for.
  const guard =
    deadline === Infinity
      ? undefined
      : setTimeout(() => {
          console.log(`${timeout} passed. The wait's last look at the server had not come back ${WAIT_GRACE_MS / 1000}s after that: ended by its own clock. Look in on them (spectraweaver board status, ls).`);
          process.exit(WAIT_TIMED_OUT);
        }, deadline - Date.now() + WAIT_GRACE_MS);
  /** Since when the server has not answered, how often it was asked meanwhile, and what went wrong last. */
  let silent: { since: number; tries: number; error: string } | undefined;
  for (let first = true; ; first = false) {
    let listed: Listing;
    let found: TabView | undefined;
    try {
      listed = await callServer<Listing>(access, "GET", "/api/v1/sessions", undefined, WAIT_REQUEST_MS);
      if (boardQuery) found = (await callServer<{ tab: TabView }>(access, "GET", boardQuery, undefined, WAIT_REQUEST_MS)).tab;
      silent = undefined;
    } catch (error) {
      const message = (error as Error).message;
      // The first look has to work: a wait that cannot begin says why at once.
      if (first) fail(message);
      // Later, a look that fails is a server being restarted, or busy: the wait goes on, and
      // looks again where the server is (another port, another token) without waiting for a file.
      silent ??= { since: Date.now(), tries: 0, error: message };
      silent.tries++;
      silent.error = message;
      const since = `${localTime(silent.since, Date.now())} (asked ${silent.tries} time${silent.tries === 1 ? "" : "s"}; the last: ${message})`;
      if (Date.now() >= deadline) {
        console.log(`${timeout} passed. The server has not answered since ${since}, so what the agents are doing is not known: \`spectraweaver status\` says whether it runs.`);
        process.exit(WAIT_TIMED_OUT);
      }
      if (Date.now() - silent.since >= WAIT_SERVER_GONE_MS) fail(`the server has not answered since ${since}: \`spectraweaver status\` says whether it runs`);
      access = (await serverAccessWithin(paths, WAIT_REQUEST_MS)) ?? access;
      await Bun.sleep(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now())));
      continue;
    }
    const sessions = new Map(listed.sessions.map((session) => [session.id, session]));
    if (first) {
      const unknown = ids.filter((id) => !sessions.has(id));
      if (unknown.length > 0) fail(`no such terminal: ${unknown.join(", ")} (\`spectraweaver ls\` lists them)`);
    }
    const now = Date.now();
    const reached = ids.filter((id) => {
      const states = waitStates(sessions.get(id), now);
      const counts = [...states].some((state) => until.has(state as WaitState));
      if (!counts) moved.add(id);
      return counts && (!changed || moved.has(id));
    });
    let boardChanges: string[] = [];
    if (found) {
      const board = found.board;
      boardTab = found.id;
      boardNow = board;
      const tasks = new Map((board?.tasks ?? []).map((task) => [task.id, task]));
      if (!before) {
        // Not from now, but from what this terminal last saw of the board: what changed, and who
        // stopped, while it was busy with the last wake-up is told first.
        const mark = await readMark(paths, self, found.id);
        before = mark ? new Map(mark.tasks.map((task) => [task.id, task])) : tasks;
        if (mark) {
          sinceMark = mark.at;
          for (const [id, since] of Object.entries(mark.busy)) busy.set(id, since);
          // One that began and stopped in between was never seen at work: its agent says since when it stopped.
          for (const task of board?.tasks ?? []) {
            const session = task.status === "wip" && task.session && task.session !== self ? sessions.get(task.session) : undefined;
            const since = session?.agent?.since;
            if (session && since !== undefined && since > mark.at && !waitStates(session, now).has("working")) busy.set(session.id, since);
          }
        }
      }
      boardChanges = taskChanges(before, tasks, board?.lead, sessions);
      boardChanges.push(...stoppedWorking(board, sessions, busy, now));
      if (first && boardChanges.length > 0 && sinceMark !== undefined) {
        boardChanges.unshift(`Since this terminal last looked at the board (${localTime(sinceMark, now)}):`);
      }
    }
    /** What this terminal has now seen of the board: the next wait starts from it. */
    const leaveMark = async () => {
      if (boardTab !== undefined) await writeMark(paths, self, { tab: boardTab, at: now, tasks: boardNow?.tasks ?? [], busy: Object.fromEntries(busy) }, new Set(sessions.keys()));
    };
    const tabs = new Map(listed.tabs.map((tab) => [tab.id, tab]));
    // A terminal closed meanwhile is gone from the list: it is named by its id.
    const show = (list: string[]) => {
      printSessions(list.flatMap((id) => sessions.get(id) ?? []), tabs, true);
      if (process.env.SPECTRAWEAVER_SESSION_ID && list.includes(process.env.SPECTRAWEAVER_SESSION_ID)) console.log("(* is this terminal)");
      for (const id of list) if (!sessions.has(id)) console.log(`${id}   closed`);
    };
    const terminalsDone = ids.length > 0 && (all ? reached.length === ids.length : reached.length > 0);
    if (boardChanges.length > 0 || terminalsDone) {
      for (const line of boardChanges) console.log(line);
      if (terminalsDone) show(reached);
      await leaveMark();
      // Ended here, and not when nothing is left to wait for: a file that never answers would be.
      clearTimeout(guard);
      process.exit(0);
    }
    if (Date.now() >= deadline) {
      // Time to look in: each terminal waited on (with --board alone, those of the board's tab) and
      // how long it has been doing what it does, for the agent to judge what is taking too long.
      // Those no longer working on a task in progress first: nothing will go on with those tasks.
      const watched = ids.length > 0 ? ids : listed.sessions.filter((session) => session.tab === boardTab).map((session) => session.id);
      const stalled = watched.filter((id) => {
        const session = sessions.get(id);
        return session !== undefined && stalledHere(session, tabs.get(session.tab), now).length > 0;
      });
      console.log(
        `${timeout} passed and nothing happened. Look in on them: one doing the same thing far longer than it should (a job that hangs keeps its terminal working) may be stuck.`,
      );
      const others = watched.filter((id) => !stalled.includes(id));
      if (stalled.length > 0) {
        console.log("\nNot working, while a task of theirs is in progress (nothing will go on with it unless someone acts):");
        show(stalled);
        if (others.length > 0) console.log("\nThe others:");
      } else {
        console.log("As they are now:");
      }
      show(others);
      for (const line of askLines(boardNow)) console.log(line);
      await leaveMark();
      process.exit(WAIT_TIMED_OUT);
    }
    await Bun.sleep(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now())));
  }
}

/**
 * Leaves the mark of a terminal that was just shown a tab's whole board (`board status`, `board
 * show`): nothing up to now is news to its next `wait --board`.
 */
export async function markSeen(paths: Paths, tab: TabView, sessions: readonly SessionView[], now: number): Promise<void> {
  const self = process.env.SPECTRAWEAVER_SESSION_ID || undefined;
  if (!self || !tab.board) return;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const busy: Record<string, number | null> = {};
  for (const task of tab.board.tasks) {
    const session = task.status === "wip" && task.session && task.session !== self ? byId.get(task.session) : undefined;
    if (session && waitStates(session, now).has("working")) busy[session.id] = null;
  }
  await writeMark(paths, self, { tab: tab.id, at: now, tasks: tab.board.tasks, busy }, new Set(byId.keys()));
}

/**
 * How long a terminal must have stopped working before `wait --board` says so: an agent between
 * two turns (a job in the background just ended, the turn it wakes not yet begun) has not.
 */
export const STALL_SETTLE_MS = 5000;

/**
 * The tasks in progress whose terminal, seen working during the wait, no longer is (it went idle,
 * waits, stopped or closed) while the task is still in progress: "T26 in progress, but its
 * terminal 1444054a is no longer working: claude idle". Said once, when it stops (for
 * STALL_SETTLE_MS; at once when closed), not while it stays stopped: a terminal not working when
 * the wait began does not end it. `busy` has the terminals seen working during the wait, with
 * since when each has stopped (null: working). The waiting terminal's own are left out.
 */
export function stoppedWorking(
  board: Board | undefined,
  sessions: ReadonlyMap<string, SessionView>,
  busy: Map<string, number | null>,
  now: number,
): string[] {
  const self = process.env.SPECTRAWEAVER_SESSION_ID;
  const lines: string[] = [];
  const terminals = new Set((board?.tasks ?? []).flatMap((task) => (task.status === "wip" && task.session && task.session !== self ? [task.session] : [])));
  for (const id of terminals) {
    const session = sessions.get(id);
    if (waitStates(session, now).has("working")) {
      busy.set(id, null);
      continue;
    }
    if (!busy.has(id)) continue;
    const since = busy.get(id) ?? now;
    if (session && now - since < STALL_SETTLE_MS) {
      busy.set(id, since);
      continue;
    }
    busy.delete(id);
    const tasks = tasksInProgress(board, id).map((task) => task.id).join(", ");
    const state = !session ? "it closed" : session.agent ? agentText(session.agent, now) : stateOf(session);
    // An agent that stopped may have ended on a question: its last reply says.
    const look = session?.agent ? ` (what it last said: spectraweaver read ${id} --reply)` : "";
    lines.push(`${tasks} in progress, but its terminal ${id} is no longer working: ${state}${look}`);
  }
  return lines;
}

/**
 * What changed on a board, one line a task: "T13 wip → done · by 1444054a (T13: analysis) ·
 * note: …", "T24 added (todo): …", "T7 removed". Changes this terminal made are left out: a
 * coordinator waiting on its board is not woken by its own pushes.
 */
function taskChanges(
  before: ReadonlyMap<string, BoardTask>,
  after: ReadonlyMap<string, BoardTask>,
  lead: string | undefined,
  sessions: ReadonlyMap<string, SessionView>,
): string[] {
  const self = process.env.SPECTRAWEAVER_SESSION_ID;
  const by = (task: BoardTask) => {
    if (!task.updatedBy) return "";
    const banner = sessions.get(task.updatedBy)?.banner;
    return ` · by ${task.updatedBy}${banner ? ` (${banner})` : ""}`;
  };
  const lines: string[] = [];
  for (const task of after.values()) {
    if (self && task.updatedBy === self) continue;
    const old = before.get(task.id);
    if (!old) {
      lines.push(`${task.id} added (${task.status}): ${task.title}${by(task)}`);
      continue;
    }
    if (sameTask(old, task)) continue;
    const status = old.status === task.status ? task.status : `${old.status} → ${task.status}`;
    const note = task.note !== old.note ? (task.note ? ` · note: ${task.note}` : " · note removed") : "";
    const whom = (asked: BoardTask) => (asked.askBy !== undefined && asked.askBy !== lead ? "the lead" : "the person");
    const ask = task.ask !== old.ask ? (task.ask ? ` · asks ${whom(task)}: ${task.ask}` : ` · its question to ${whom(old)} is closed`) : "";
    const others = (["title", "after", "session", "link"] as const).filter((field) => JSON.stringify(old[field]) !== JSON.stringify(task[field]));
    lines.push(`${task.id} ${status}${by(task)}${note}${ask}${others.length > 0 ? ` · changed: ${others.join(", ")}` : ""}`);
  }
  // Who removed a task is not kept: the lead's own removals are left out as its own pushes are.
  if (!(self && lead === self)) for (const id of before.keys()) if (!after.has(id)) lines.push(`${id} removed`);
  return lines;
}

/**
 * "claude/opus-5-5 working 6h50m: a shell in background", "… stopped 2h: usage limit, resets 22:30
 * (cyber flag)". What is not the agent's own word says so: a time the server only watched is at
 * least that long ("idle 3h+"), a state read off its screen is marked, a model a /model command
 * may have changed since is said to be its last reply's. With hooks, the tool call it has been in
 * for a minute or more ("in Bash 2h50m: Run the sweep · bun sweep.ts").
 */
export function agentText(agent: AgentStatus, now = Date.now()): string {
  const model = agent.model ? `/${agent.model.replace(/^claude-/, "")}${agent.modelChanged ? " (its last reply's; a /model since)" : ""}` : "";
  // How long it has been doing it: a minute or more.
  const age = agent.since !== undefined && now - agent.since >= 60_000 ? ` ${elapsed(now - agent.since)}${agent.sinceSeen ? "+" : ""}` : "";
  const reason = agent.reason ? `: ${agent.reason}` : "";
  const seen = agent.fromScreen ? " (read off its screen)" : "";
  const resets =
    agent.resetsAt === undefined ? "" : `, ${agent.resetsAt > now ? "resets" : "lifted"} ${localTime(agent.resetsAt, now)}`;
  const warning = agent.warning ? ` (${agent.warning})` : "";
  let tool = "";
  if (agent.activity === "working") {
    if (agent.tool && now - agent.tool.since >= 60_000) tool = `, in ${agent.tool.name} ${elapsed(now - agent.tool.since)}${agent.tool.what ? `: ${agent.tool.what}` : ""}`;
    else if (!agent.tool && agent.toolAt !== undefined && now - agent.toolAt >= 5 * 60_000) tool = `, no tool call for ${elapsed(now - agent.toolAt)}`;
  }
  return `${agent.name}${model} ${agent.activity}${age}${reason}${seen}${resets}${warning}${tool}`;
}

/** "22:30" today, "2026-11-24 22:30" another day, in this machine's time. */
function localTime(at: number, now: number): string {
  const when = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  const clock = `${two(when.getHours())}:${two(when.getMinutes())}`;
  return when.toDateString() === new Date(now).toDateString()
    ? clock
    : `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())} ${clock}`;
}

export function stateOf(session: SessionInfo): string {
  if (!session.exited) return "shell";
  return `exited ${session.exited.signal ?? session.exited.code ?? ""}`.trim();
}

/**
 * `whoami`: which terminal the command runs in, its tab, and what the tab's board says of it: its
 * lead, or the tasks it works on and who leads them. For an agent to know its own place before it
 * acts on anyone else's.
 */
export async function cmdWhoami(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["json"]);
  noArguments(flags, "whoami");
  const own = process.env.SPECTRAWEAVER_SESSION_ID;
  if (!own) fail("this is not a SpectraWeaver terminal (SPECTRAWEAVER_SESSION_ID is not set): `spectraweaver ls` lists them all");
  const listed = await serverCall<Listing>(resolvePaths(), "GET", "/api/v1/sessions");
  if (!listed) fail("tabs are the server's; start it with `spectraweaver up`");
  const session = listed.sessions.find((candidate) => candidate.id === own);
  const tab = listed.tabs.find((candidate) => candidate.id === session?.tab);
  if (!session || !tab) fail(`this terminal says it is ${own}, which the server does not know (a terminal of another instance, or of a daemon since restarted)`);
  const inTab = listed.sessions.filter((candidate) => candidate.tab === tab.id).length;
  const board = tab.board;
  const tasks = tasksOf(board, own);
  const lead = board?.lead ? listed.sessions.find((candidate) => candidate.id === board.lead) : undefined;
  if (flag(flags, "json") !== undefined) {
    const result = {
      terminal: own,
      tab: { id: tab.id, name: tab.name, terminals: inTab },
      elsewhere: listed.sessions.length - inTab,
      ...(board ? { board: { title: board.title ?? "", lead: board.lead === own, tasks: tasks.map((task) => ({ id: task.id, title: task.title, status: task.status })) } } : {}),
      ...(lead && lead.id !== own ? { leadTerminal: { id: lead.id, cwd: lead.cwd } } : {}),
    };
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const elsewhere = listed.sessions.length - inTab;
  const others = new Set(listed.sessions.filter((candidate) => candidate.tab !== tab.id).map((candidate) => candidate.tab)).size;
  console.log(`terminal ${own}, in tab ${JSON.stringify(tab.name)}`);
  console.log(
    `this tab has ${inTab} terminal${inTab === 1 ? "" : "s"}` +
      (elsewhere > 0 ? `; ${others === 1 ? "another tab has" : `${others} other tabs have`} ${elsewhere} more` : ""),
  );
  if (session.alarm) console.log(`alarm: every ${elapsed(session.alarm.everyMs)} idle: ${session.alarm.text}`);
  if (!board) {
    console.log("this tab has no board");
    return;
  }
  const title = JSON.stringify(board.title || `${tab.name} board`);
  if (board.lead === own) {
    console.log(`board ${title}: this terminal is its lead`);
    return;
  }
  const mine = tasks.map((task) => `${task.id} ${JSON.stringify(task.title)} (${STATUS_WORDS[task.status]})`);
  console.log(`board ${title}: ${mine.length > 0 ? `this terminal works on ${mine.join(", ")}` : "no task names this terminal"}`);
  if (lead) console.log(`its lead is terminal ${lead.id}, in ${lead.cwd}`);
  else if (board.lead) console.log(`its lead was terminal ${board.lead}, which is closed: nobody keeps this board (\`spectraweaver board lead --take\` makes this terminal its lead)`);
  else console.log("it has no lead (it was set from outside any terminal; `spectraweaver board lead --take` makes this terminal its lead)");
}

/**
 * `alarm`: a reminder typed into a terminal whenever its agent has sat idle for a set time, for a
 * coordinator that forgets to have itself woken. `--every 30m [TEXT]` sets it, `off` ends it, and
 * alone it shows it; this terminal's, or with --for another's.
 */
export async function cmdAlarm(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["every", "for"], { freeText: true });
  const id = flag(flags, "for")?.trim() || process.env.SPECTRAWEAVER_SESSION_ID;
  if (!id) fail("say which terminal: --for ID (in a SpectraWeaver terminal, its own is the default)");
  const paths = resolvePaths();
  const path = `/api/v1/sessions/${encodeURIComponent(id)}`;
  const every = flag(flags, "every");
  const shown = (alarm: Alarm | undefined) =>
    alarm
      ? `alarm of terminal ${id}: every ${elapsed(alarm.everyMs)} its agent sits idle, this is typed into it: ${alarm.text}` +
        (alarm.firedAt !== undefined ? `\nit last came ${elapsed(Date.now() - alarm.firedAt)} ago` : "")
      : `terminal ${id} has no alarm (\`spectraweaver alarm --every 30m\` sets one)`;
  const needs = "alarms are kept by the server; start it with `spectraweaver up`";
  if (every !== undefined) {
    const text = flags.rest.join(" ");
    const updated = await serverCall<{ session: SessionView }>(paths, "POST", path, { alarm: { every: duration(every, "--every"), text } });
    if (!updated) fail(needs);
    if (!("alarm" in updated.session) || !updated.session.alarm) fail("the alarm was not set: the server running is older than this command. Restart it: spectraweaver down && spectraweaver up");
    console.log(shown(updated.session.alarm));
    if (!updated.session.agent) console.error("note: no coding agent runs in that terminal now: the alarm comes only while one sits idle in it");
    return;
  }
  if (flags.rest.length === 1 && flags.rest[0] === "off") {
    if (!(await serverCall<{ session: SessionView }>(paths, "POST", path, { alarm: null }))) fail(needs);
    console.log(`terminal ${id} has no alarm now`);
    return;
  }
  if (flags.rest.length > 0) fail("usage: spectraweaver alarm [--every 30m [TEXT...] | off] [--for ID]");
  const listed = await serverCall<Listing>(paths, "GET", "/api/v1/sessions");
  if (!listed) fail(needs);
  const session = listed.sessions.find((candidate) => candidate.id === id);
  if (!session) fail(`no such terminal: ${id} (\`spectraweaver ls\` lists them)`);
  console.log(shown(session.alarm));
}

const STATUS_WORDS: Record<BoardTask["status"], string> = { todo: "to do", wip: "in progress", done: "done", blocked: "blocked", dropped: "dropped" };

/**
 * Says, on standard error, when the terminal a command names is in another tab than the one the
 * command runs in: an agent that takes another tab's terminal for one of its own hears so.
 */
export async function noteOtherTab(paths: Paths, id: string, refusal?: string): Promise<SessionView | undefined> {
  const own = process.env.SPECTRAWEAVER_SESSION_ID;
  const listed = await serverCall<Listing>(paths, "GET", "/api/v1/sessions").catch(() => undefined);
  const target = listed?.sessions.find((session) => session.id === id);
  const mine = own ? listed?.sessions.find((session) => session.id === own)?.tab : undefined;
  if (!listed || !target || !mine || own === id || mine === target.tab) return target;
  const name = (tab: string) => JSON.stringify(listed.tabs.find((candidate) => candidate.id === tab)?.name ?? tab);
  const where = `${id} is in tab ${name(target.tab)}, not in this terminal's tab ${name(mine)}`;
  // What cannot be taken back is not done on a note: `refusal` says what was not, and how to mean it.
  if (refusal) fail(`${where}: ${refusal}`);
  console.error(`note: ${where}`);
  return target;
}

/**
 * Says, on standard error, when a tab a command named did not exist and was made: a mistyped
 * name made a tab without a word, and the terminal or board meant for another went there.
 * `existed` is whether a tab had that name before the command (`tabNamed`).
 */
export function noteNewTab(name: string, existed: { found: boolean; names: string[] } | undefined): void {
  if (!existed || existed.found) return;
  console.error(`note: there was no tab ${JSON.stringify(name)}: it was made. The tabs before: ${existed.names.map((tab) => JSON.stringify(tab)).join(", ")}`);
}

/** Whether a tab has this name (or id) now, as the server finds one: whatever its case. */
export async function tabNamed(paths: Paths, name: string): Promise<{ found: boolean; names: string[] } | undefined> {
  const listed = await serverCall<Listing>(paths, "GET", "/api/v1/sessions").catch(() => undefined);
  if (!listed) return undefined;
  const wanted = name.replace(/\s+/g, " ").trim().toLowerCase();
  return { found: listed.tabs.some((tab) => tab.id === name.trim() || tab.name.toLowerCase() === wanted), names: listed.tabs.map((tab) => tab.name) };
}

export async function cmdNew(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["size", "cwd", "tab", "banner", "show", "task"], { freeText: true });
  const match = /^(\d+)x(\d+)$/i.exec(flag(flags, "size") ?? `${NEW_TERMINAL_SIZE.cols}x${NEW_TERMINAL_SIZE.rows}`);
  if (!match) fail("--size must look like 120x36");
  const paths = resolvePaths();
  const request = {
    // From a terminal, a new one lands in the same tab: a coordinating agent's workers sit by it.
    tab: flag(flags, "tab") ?? (await ownTab(paths)),
    banner: flag(flags, "banner"),
    show: flag(flags, "show") !== undefined,
    // Relative to where the command runs, as a path given to any command is.
    cwd: resolve(flag(flags, "cwd") ?? process.cwd()),
    // One argument is a command line as written ("claude --model opus"); several are words, each
    // kept whole as the shell that runs them would see it (claude "fix the bug").
    cmd: flags.rest.length === 0 ? undefined : flags.rest.length === 1 ? flags.rest[0] : flags.rest.map(shellQuote).join(" "),
    cols: Number(match[1]),
    rows: Number(match[2]),
  };
  // --task ID: the terminal is for that task of the tab's board, which then names it. Looked up
  // before the terminal is made, so a wrong id leaves none behind.
  const taskId = flag(flags, "task")?.trim();
  let taskPath: string | undefined;
  let taskStatus: string | undefined;
  if (taskId !== undefined) {
    if (!request.tab) fail("--task names a task of a tab's board: say which tab with --tab NAME (in a SpectraWeaver terminal, its own tab is the default)");
    const found = await serverCall<{ tab: TabView }>(paths, "GET", `/api/v1/board?tab=${encodeURIComponent(request.tab)}`);
    if (!found) fail("--task needs the server; start it with `spectraweaver up`");
    const task = found.tab.board?.tasks.find((candidate) => candidate.id === taskId);
    if (!task) fail(`there is no task "${taskId}" on the board of ${JSON.stringify(found.tab.name)} (\`spectraweaver board show\` lists them)`);
    taskPath = `/api/v1/board/task?tab=${encodeURIComponent(found.tab.id)}&id=${encodeURIComponent(taskId)}`;
    taskStatus = task.status;
  }
  const named = flag(flags, "tab");
  const existed = named === undefined ? undefined : await tabNamed(paths, named);
  const created = await serverCall<{ session: SessionView }>(paths, "POST", "/api/v1/sessions", request);
  if (created) {
    console.log(created.session.id);
    if (named !== undefined) noteNewTab(named, existed);
    if (taskPath) {
      // Work on it has begun: a task still to do is in progress now.
      const patch = { session: created.session.id, ...(taskStatus === "todo" ? { status: "wip" } : {}) };
      await serverCall(paths, "PATCH", taskPath, { patch, by: process.env.SPECTRAWEAVER_SESSION_ID || undefined });
    }
    // Where it went, when nothing said: not run in a terminal, it has no tab of its own to land in.
    if (request.tab === undefined) {
      const listed = await serverCall<Listing>(paths, "GET", "/api/v1/sessions").catch(() => undefined);
      const tab = listed?.tabs.find((candidate) => candidate.id === created.session.tab);
      if (tab) console.error(`note: created in the first tab, ${JSON.stringify(tab.name)}: this is not a SpectraWeaver terminal, whose tab it would join; --tab NAME says where`);
    }
    return;
  }
  if (flag(flags, "tab") || request.banner) fail("--tab and --banner need the server; start it with `spectraweaver up`");
  const session = await daemonCall<SessionInfo>(paths, {
    op: "create",
    cols: request.cols,
    rows: request.rows,
    cwd: request.cwd,
    cmd: request.cmd,
  });
  console.log(session.id);
}

export async function cmdRead(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["lines", "reply"]);
  const [id, extra] = flags.rest;
  if (!id || extra !== undefined) fail("usage: spectraweaver read ID [--lines N | --reply]");
  const lines = flag(flags, "lines");
  if (lines !== undefined && !/^[1-9]\d*$/.test(lines)) fail("--lines must be a positive number");
  const paths = resolvePaths();
  await noteOtherTab(paths, id);
  if (flag(flags, "reply") !== undefined) {
    if (lines !== undefined) fail("--reply prints the agent's latest reply, not lines of the screen: give one or the other");
    const reply = await serverCall<AgentReply>(paths, "GET", `/api/v1/sessions/${encodeURIComponent(id)}/reply`);
    if (!reply) fail("read --reply finds the agent's conversation through the server; start it with `spectraweaver up`");
    console.log(reply.text);
    return;
  }
  await needText(paths);
  await existing(paths, id);
  const text = await daemonCall<ScreenText>(paths, { op: "text", session: id, lines: lines ? Number(lines) : undefined });
  const shown = [...text.lines];
  while (shown.length > 0 && shown.at(-1) === "") shown.pop();
  console.log(shown.join("\n"));
}

export async function cmdSend(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["key", "no-enter"], { freeText: true });
  const [id, ...words] = flags.rest;
  const keys = flags.values.get("key") ?? [];
  if (!id || (words.length === 0 && keys.length === 0)) {
    fail("usage: spectraweaver send ID TEXT... [--no-enter]   or   spectraweaver send ID --key NAME...");
  }
  const presses = keys.map((name) => {
    const key = keyBytes(name);
    if (key === undefined) fail(`unknown key: ${name} (known: ${Object.keys(KEYS).join(", ")}, ctrl- and a letter such as ctrl-c or ctrl-u, or a single character)`);
    return key;
  });
  let text = words.length === 1 && words[0] === "-" ? (await Bun.stdin.text()).replace(/\r?\n$/, "") : words.join(" ");
  const paths = resolvePaths();
  await existing(paths, id);
  const target = await noteOtherTab(paths, id);
  // What the text meets, as far as its agent's state says: it is typed in either way.
  if (text && target?.agent?.activity === "working") {
    console.error(`note: ${id}'s agent is in the middle of a turn: the text waits in its input until it takes it, and keys sent meanwhile are typed into that text`);
  } else if (text && target?.agent?.activity === "waiting") {
    console.error(`note: ${id}'s agent has a dialog open (${target.agent.reason ?? "it waits for an answer"}): the text went into that dialog, not to the agent as a message`);
  }
  // Input is not answered; the list request after it is, once the input is in the terminal.
  const input = (data: string) => daemonCall<SessionInfo[]>(paths, { op: "list" }, [{ op: "input", session: id, data }]);
  if (text) {
    // Newlines as a terminal sends them. Several lines go in as one paste where the program asked
    // for bracketed paste (agents' prompts do); otherwise each line would be sent as it is typed.
    text = text.replace(/\r?\n/g, "\r");
    if (text.includes("\r") && (await screen(paths, id))?.bracketedPaste) text = `\x1b[200~${text}\x1b[201~`;
    await input(text);
    if (!flag(flags, "no-enter") && presses.length === 0) presses.push("\r");
  }
  for (const [index, key] of presses.entries()) {
    // Apart, so a program reading keys one at a time sees each.
    if (text || index > 0) await Bun.sleep(text && index === 0 ? ENTER_DELAY_MS : KEY_DELAY_MS);
    await input(key);
  }
}

export async function cmdBanner(args: string[]): Promise<void> {
  const [id, ...words] = parseFlags(args, []).rest;
  if (!id) fail("usage: spectraweaver banner ID TEXT");
  const updated = await serverCall<{ session: SessionView }>(resolvePaths(), "POST", `/api/v1/sessions/${encodeURIComponent(id)}`, {
    banner: words.join(" "),
  });
  if (!updated) fail("banners are kept by the server; start it with `spectraweaver up`");
  await noteOtherTab(resolvePaths(), id);
  // On a board, the board names it, and its window shows that rather than the banner.
  const listed = await serverCall<Listing>(resolvePaths(), "GET", "/api/v1/sessions");
  const tab = listed?.tabs.find((candidate) => candidate.id === updated.session.tab);
  if (boardName(tab?.board, id, tab?.name ?? "")) {
    console.error("note: the board names this terminal (by its task, or as its lead), and its window shows that; the banner shows once no task names it");
  }
}

/** `show ID` brings a terminal's window out and in front; `hide ID` puts it away (in a tab with a board). */
export async function cmdShowHide(args: string[], hidden: boolean): Promise<void> {
  const [id, extra] = parseFlags(args, []).rest;
  const name = hidden ? "hide" : "show";
  if (!id || extra !== undefined) fail(`usage: spectraweaver ${name} ID`);
  const updated = await serverCall<{ session: SessionView }>(resolvePaths(), "POST", `/api/v1/sessions/${encodeURIComponent(id)}`, {
    hidden,
  });
  if (!updated) fail("windows are kept by the server; start it with `spectraweaver up`");
  await noteOtherTab(resolvePaths(), id);
}

export async function cmdClose(args: string[]): Promise<void> {
  const flags = parseFlags(args, ["other-tab"]);
  const [id, extra] = flags.rest;
  if (!id || extra !== undefined) fail("usage: spectraweaver close ID [--other-tab]");
  const paths = resolvePaths();
  await existing(paths, id);
  // Another tab's terminal is another coordinator's, and closing ends what runs in it: a note
  // after the fact came too late. Refused, unless the command says it means that tab.
  const meant = flag(flags, "other-tab") !== undefined;
  await noteOtherTab(paths, id, meant ? undefined : `not closed. If it is the one meant: spectraweaver close ${id} --other-tab`);
  await daemonCall<null>(paths, { op: "close", session: id });
}

/** Fails unless the daemon has a terminal with this id. */
async function existing(paths: Paths, id: string): Promise<SessionInfo> {
  const session = (await daemonCall<SessionInfo[]>(paths, { op: "list" })).find((candidate) => candidate.id === id);
  if (!session) fail(`no such terminal: ${id} (\`spectraweaver ls\` lists them)`);
  return session;
}

/** Fails, with what to do, if the daemon cannot show a terminal's text. */
async function needText(paths: Paths): Promise<void> {
  const hello = await daemonHello(paths);
  if (hello && !hello.features?.includes("text")) {
    fail(
      "this daemon predates reading terminals; restart it with `spectraweaver down --all` and `spectraweaver up`,\n" +
        "then click Restore in the browser to bring the terminals back",
    );
  }
}

/** The terminal's screen as text; null if the daemon cannot show it. */
async function screen(paths: Paths, id: string): Promise<ScreenText | null> {
  const hello = await daemonHello(paths);
  if (!hello?.features?.includes("text")) return null;
  return daemonCall<ScreenText>(paths, { op: "text", session: id, lines: 1 });
}
