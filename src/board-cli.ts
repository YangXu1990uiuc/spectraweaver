// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// `spectraweaver board`: the task board a coordinating agent keeps for a tab (DESIGN.md §8.7).
// Its help is written for that agent, who reads it to learn the format.

import { readFileSync } from "node:fs";
import { duration, elapsed, fail, flag, parseFlags } from "./cli-args.ts";
import { daemonCall, serverCall } from "./client.ts";
import { type Paths, resolvePaths } from "./common/paths.ts";
import { needing, stalled } from "./common/attention.ts";
import { putBy, tasksOf } from "./common/board-terminals.ts";
import { type Board, type BoardTask, type SessionView, TASK_STATUSES, type TabView, type TaskStatus } from "./common/protocol.ts";
import { agentText, askLines, markSeen, noteNewTab, stateOf, tabNamed } from "./control.ts";
import { versionOf } from "./server/board.ts";
import type { BoardResult } from "./server/control-api.ts";

export const BOARD_HELP = `spectraweaver board: the task board of a tab

A coordinating agent, its lead, keeps it; SpectraWeaver shows it. The board is a window in the tab:
the tasks and what each waits for as a graph, coloured by status, and on each task the live
state of the terminal working on it (working, idle, waiting for approval, stopped and why). The
person double-clicks a task to open its terminal. How tasks are split, where they are tracked
and how often the board is pushed are up to the agent and its prompt.

Before you run a board, read \`spectraweaver guide lead\`: what wakes you when you are idle, long
jobs, questions for the person, picking up after your context is cut. Have each worker read
\`spectraweaver guide worker\` first. This page is the reference.

  spectraweaver board set [FILE | -] [--force] [--tab NAME]
                        replace the board with FILE, or with standard input: tasks left out
                        are gone. Refused when FILE is older than the board and would undo
                        a task changed since (--force replaces it anyway)
  spectraweaver board update TASK [--status S] [--note TEXT] [--ask QUESTION] [--title TEXT]
                             [--after IDS] [--session ID] [--link URL] [--close-terminal]
                             [--tab NAME]
                        change one task; "" removes a field, IDS is comma-separated. A
                        TASK the board does not have is added, given both --title and
                        --status (so a mistyped id is refused, not made a task). A terminal
                        other than the lead that marks a task naming no terminal (wip,
                        done, blocked) is taken to work on it: the task names it then.
                        --close-terminal, with --status done: its terminal is closed too
                        (unless another task not done names it, or it is the lead's)
  spectraweaver board rm TASK [--close-terminal] [--tab NAME]
                        remove one task (not one another task waits for)
  spectraweaver board lead [--take | ID] [--tab NAME]
                        who keeps the board: the terminal that first set it, and it stays
                        the lead whoever sets the board later. --take makes the terminal
                        the command runs in the lead (ID: another one), for a lead that
                        was closed and started again in a new terminal. Whose a question
                        is hangs on it (see "ask" below)
  spectraweaver board status [--tab NAME]
                        everything at a glance, as text: what waits for the person and
                        what workers ask the lead; the tasks whose terminal stopped, with
                        how its agent's last reply ends; tasks in progress that name no
                        terminal; terminals still open whose tasks are done; every task
                        with its note and its terminal's state (those done more than a day
                        ago only counted). The way back in after your context is cut
  spectraweaver board show [--since 30m | --since TIME] [--tab NAME]
                        print the board as JSON, to edit and set; each task says when it last
                        changed and from which terminal (updatedAt, updatedBy); --since: only
                        those changed since then
  spectraweaver board clear [--tab NAME]
                        remove the board

Without --tab: the tab of the terminal the command runs in. board set with a tab name no tab
has makes that tab, and says so.

The board is JSON:

  {
    "title": "Login refactor, week 2",
    "tasks": [
      {"id": "T1", "title": "Map the login flow", "status": "done"},
      {"id": "T2", "title": "Refresh API", "status": "wip", "after": ["T1"],
       "session": "3f2a9c1d", "note": "fixing the expiry check"},
      {"id": "T3", "title": "Login page", "status": "blocked", "after": ["T2"],
       "note": "waits for the API", "link": "https://github.com/acme/login/pull/12",
       "ask": "Keep the old login page for a release, or replace it at once?"}
    ]
  }

  id       short and unique, such as "T1"
  title    a few words
  status   ${TASK_STATUSES.join(", ")}; say more in note ("waiting for review")
  after    ids of the tasks it waits for
  session  the terminal working on it (the id \`spectraweaver new\` prints); its state shows live,
           and a task in progress whose terminal is gone or idle at its shell is marked. The
           terminal is then called by its task on its window and in ls ("T2 Refresh API"), so
           there is no banner to keep up; banners are for terminals no task names
  note     one line on where the task stands
  ask      an open question on the task. Put by the board's lead, it is for the person: the
           board lists it for them above everything else. Put from any other terminal, it is
           a worker's for its lead: listed apart ("Workers ask the lead"), and the lead is
           woken by it. ls and board status list both; remove it (--ask "") once answered.
           A lead that cannot answer a worker's question asks it again itself: then it is
           the person's
  link     an http(s) link: a pull request, the task's folder

The board lives on the server; a file of it is a copy that goes stale. Change single tasks
with update and rm (a worker marks its own task with update: from its terminal, it finds the
tab itself). To change the plan as a whole: board show, edit what it prints, board set that.
What show prints carries the board's "version", by which set knows a file made from an older
board. The first board of a tab puts the board on the left and the pushing terminal on the
right.

Workers' terminals (run from a terminal in the tab, they land in it):
  spectraweaver new --task T2 --cwd DIR -- claude "read tasks/T2/BRIEF.md ..."
                        prints the new terminal's id. --task: the task names it at once
                        (and is in progress), so the person can open it from the board and
                        see its state; a task that names no terminal opens none. The words
                        after the agent's name are its first prompt: it starts on the task
                        as soon as it is up, with no need to wait and send it (Codex the
                        same: -- codex "..."). In a tab with a board it starts put away, and
                        the person opens it from its task (--show to show it)
  spectraweaver ls [--json] [--all]  what the agents in this tab are doing (--all: every tab's):
                                     its model, how long it has been so, for one waiting what
                                     its dialog asks ("detail"), for one stopped by a usage
                                     limit when it lifts ("resetsAt"; "lifted" once it has);
                                     "T26 in progress ⚠" on one no longer working while its
                                     task is in progress; then the questions waiting for the
                                     person. --json gives each terminal's shell "pid" too
  spectraweaver read ID --reply      the agent's latest reply, without the rest of the screen
  spectraweaver read ID [--lines N]  a terminal's screen as text (N: its last N lines)
  spectraweaver wait [ID...] [--board] [--until STATES] [--timeout 30m]
                        returns once one of the terminals stops working (idle, waiting,
                        stopped, exited), or with --board once a task of this tab's board
                        changes (not by you) or a task's terminal stops working while the
                        task is in progress (when it stops: one stopped already when the wait
                        begins does not end it), and says what happened, starting with what
                        happened since your last wait or board status; after 30 minutes
                        (--timeout) anyway, with status 124: time to look in. Run it with
                        your background run before you end a turn, or nothing wakes you
  spectraweaver send ID TEXT         type into a terminal: only to get a stopped agent going
                                     again; work and results go through files (see the guide)
  spectraweaver show ID              bring a terminal in front of the person
`;

export async function cmdBoard(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(BOARD_HELP);
    return;
  }
  if (!["set", "update", "rm", "show", "status", "clear", "lead"].includes(command)) {
    fail(`unknown board command: ${command} (set, update, rm, status, show, lead, clear; \`spectraweaver board --help\` explains them)`);
  }
  const known: Record<string, string[]> = { update: [...TASK_OPTIONS, "after", "close-terminal"], rm: ["close-terminal"], show: ["since"], set: ["force"], lead: ["take"] };
  const flags = parseFlags(rest, ["tab", ...(known[command] ?? [])]);
  const paths = resolvePaths();
  const tab = await boardTab(paths, flag(flags, "tab"));
  const query = `/api/v1/board?tab=${encodeURIComponent(tab)}`;
  switch (command) {
    case "set": {
      const [file, extra] = flags.rest;
      if (extra !== undefined) fail("usage: spectraweaver board set [FILE | -] [--force] [--tab NAME]");
      const board = parse(await boardText(file), file);
      const lead = process.env.SPECTRAWEAVER_SESSION_ID || undefined;
      const force = flag(flags, "force") !== undefined;
      const named = flag(flags, "tab");
      const existed = named === undefined ? undefined : await tabNamed(paths, named);
      const result = needServer(await serverCall<BoardResult>(paths, "PUT", query, { board, lead, force }));
      if (named !== undefined) noteNewTab(named, existed);
      for (const warning of result.warnings) console.error(`warning: ${warning}`);
      console.log(`board of “${result.tab.name}”: ${summary(result.tab.board!)}`);
      return;
    }
    case "update": {
      const [id, extra] = flags.rest;
      if (!id || extra !== undefined) fail("usage: spectraweaver board update ID [--status S] [--note TEXT] [--ask QUESTION] [--title TEXT] [--after IDS] [--session ID] [--link URL]");
      const patch: Record<string, unknown> = {};
      for (const option of TASK_OPTIONS) {
        const value = flag(flags, option);
        if (value !== undefined) patch[option] = value;
      }
      const after = flag(flags, "after");
      if (after !== undefined) patch.after = after.split(",").map((word) => word.trim()).filter(Boolean);
      if (Object.keys(patch).length === 0) fail("say what to change: --status, --note, --ask, --title, --after, --session or --link");
      const closing = flag(flags, "close-terminal") !== undefined;
      if (closing && patch.status !== "done") fail("--close-terminal goes with --status done (or with board rm): it closes the terminal of a task that is over");
      const path = `/api/v1/board/task?tab=${encodeURIComponent(tab)}&id=${encodeURIComponent(id)}`;
      const by = process.env.SPECTRAWEAVER_SESSION_ID || undefined;
      const result = needServer(await serverCall<BoardResult>(paths, "PATCH", path, { patch, by }));
      for (const warning of result.warnings) console.error(`warning: ${warning}`);
      const task = result.tab.board!.tasks.find((candidate) => candidate.id === id);
      // A server started before questions existed drops the field without a word.
      if (typeof patch.ask === "string" && patch.ask.trim() && !task?.ask) {
        fail("the question was not stored: the server running is older than this command. Restart it: spectraweaver down && spectraweaver up");
      }
      console.log(`${id} ${result.added ? `added (${task?.status ?? ""})` : (task?.status ?? "")}; board of “${result.tab.name}”: ${summary(result.tab.board!)}`);
      if (closing) await closeTerminalOf(paths, result.tab.board!, id, task?.session);
      return;
    }
    case "rm": {
      const [id, extra] = flags.rest;
      if (!id || extra !== undefined) fail("usage: spectraweaver board rm ID [--tab NAME]");
      const path = `/api/v1/board/task?tab=${encodeURIComponent(tab)}&id=${encodeURIComponent(id)}`;
      // Its terminal, read before the task is gone.
      const before = flag(flags, "close-terminal") !== undefined ? needServer(await serverCall<{ tab: TabView }>(paths, "GET", query)) : undefined;
      const result = needServer(await serverCall<BoardResult>(paths, "DELETE", path));
      console.log(`${id} removed; board of “${result.tab.name}”: ${summary(result.tab.board!)}`);
      if (before) await closeTerminalOf(paths, result.tab.board!, id, before.tab.board?.tasks.find((task) => task.id === id)?.session);
      return;
    }
    case "lead": {
      // Who keeps the board; `--take` (this terminal) or an id hands it over. Never by itself:
      // a command run to see who the lead is must not make its terminal the lead.
      const [named, extra] = flags.rest;
      const own = process.env.SPECTRAWEAVER_SESSION_ID || undefined;
      const taking = flag(flags, "take") !== undefined;
      if (extra !== undefined || (taking && named !== undefined)) fail("usage: spectraweaver board lead [--take | ID] [--tab NAME]");
      if (taking && !own) fail("--take makes the terminal the command runs in the lead, and this is not a SpectraWeaver terminal: name one (board lead ID)");
      const to = taking ? own : named;
      if (to !== undefined) {
        const path = `/api/v1/board/lead?tab=${encodeURIComponent(tab)}`;
        const result = needServer(await serverCall<BoardResult>(paths, "PUT", path, { lead: to }));
        console.log(`the lead of “${result.tab.name}”'s board is terminal ${to} now${to === own ? " (this one)" : ""}: the questions it puts are for the person, the others' for it`);
        return;
      }
      const found = needServer(await serverCall<{ tab: TabView }>(paths, "GET", query));
      if (!found.tab.board) fail(`“${found.tab.name}” has no board (\`spectraweaver board set\` makes one)`);
      const listed = needServer(await serverCall<{ sessions: SessionView[] }>(paths, "GET", "/api/v1/sessions"));
      console.log(leadLine(found.tab.board, new Map(listed.sessions.map((session) => [session.id, session])), Date.now()));
      return;
    }
    case "status": {
      if (flags.rest.length > 0) fail("usage: spectraweaver board status [--tab NAME]");
      const found = needServer(await serverCall<{ tab: TabView }>(paths, "GET", query));
      if (!found.tab.board) fail(`“${found.tab.name}” has no board (\`spectraweaver board set\` makes one)`);
      const listed = needServer(await serverCall<{ sessions: SessionView[] }>(paths, "GET", "/api/v1/sessions"));
      // How the agents that stopped on a task in progress ended their last reply: a question, often.
      const now = Date.now();
      const replies = new Map<string, string>();
      for (const task of stalledOn(found.tab, listed.sessions, now)) {
        const id = task.session!;
        if (replies.has(id) || !listed.sessions.find((session) => session.id === id)?.agent) continue;
        const reply = await serverCall<{ text: string }>(paths, "GET", `/api/v1/sessions/${encodeURIComponent(id)}/reply`).catch(() => undefined);
        if (reply?.text.trim()) replies.set(id, reply.text);
      }
      for (const line of boardStatus(found.tab, listed.sessions, now, replies)) console.log(line);
      // It has seen the whole board now: its next `wait --board` starts from here.
      markSeen(paths, found.tab, listed.sessions, now);
      return;
    }
    case "show": {
      const found = needServer(await serverCall<{ tab: TabView }>(paths, "GET", query));
      if (!found.tab.board) fail(`“${found.tab.name}” has no board (\`spectraweaver board set\` makes one)`);
      const { title, tasks, updatedAt } = found.tab.board;
      const version = versionOf(found.tab.board);
      // --since 30m, or a time: only the tasks changed since.
      const since = flag(flags, "since");
      const from = since === undefined ? undefined : sinceTime(since);
      const shown = from === undefined ? tasks : tasks.filter((task) => (task.updatedAt ?? 0) >= from);
      const readable = shown.map((task) => (task.updatedAt === undefined ? task : { ...task, updatedAt: new Date(task.updatedAt).toISOString() }));
      // The version says which board a file was made from, for `board set`: not with --since, whose
      // output is a part of the board and not one to set.
      console.log(JSON.stringify({ title, ...(from === undefined ? { version } : {}), tasks: readable, updatedAt: new Date(updatedAt).toISOString() }, null, 2));
      return;
    }
    case "clear": {
      const cleared = needServer(await serverCall<{ tab: TabView }>(paths, "DELETE", query));
      console.log(`“${cleared.tab.name}” has no board now`);
      return;
    }
    default:
      fail(`unknown board command: ${command}\n\n${BOARD_HELP}`);
  }
}

/** `--since`: a while back ("30m") or a time ("2026-11-23T04:00", as Date reads it). */
function sinceTime(text: string): number {
  if (/^\d+(?:\.\d+)?[smhd]?$/.test(text.trim())) return Date.now() - duration(text, "--since");
  const at = Date.parse(text);
  if (!Number.isFinite(at)) fail(`--since takes a while back such as 30m or 2h, or a time such as 2026-11-23T04:00, not ${JSON.stringify(text)}`);
  return at;
}

/**
 * Closes the terminal of a task that is over (--close-terminal), unless another task not done
 * names it too, it is the board's lead, or it is the one the command runs in: said, not done.
 */
async function closeTerminalOf(paths: Paths, board: Board, taskId: string, terminal: string | undefined): Promise<void> {
  if (!terminal) {
    console.error(`note: ${taskId} named no terminal, so none was closed`);
    return;
  }
  const others = board.tasks.filter((task) => task.session === terminal && task.id !== taskId && task.status !== "done").map((task) => task.id);
  if (others.length > 0) console.error(`note: terminal ${terminal} was not closed: ${others.join(", ")} ${others.length === 1 ? "names" : "name"} it too and ${others.length === 1 ? "is" : "are"} not done`);
  else if (terminal === board.lead) console.error(`note: terminal ${terminal} was not closed: it is the board's lead`);
  else if (terminal === process.env.SPECTRAWEAVER_SESSION_ID) console.error(`note: terminal ${terminal} was not closed: it is the one this command runs in`);
  else {
    const closed = await daemonCall<null>(paths, { op: "close", session: terminal }).then(
      () => true,
      () => false,
    );
    console.log(closed ? `terminal ${terminal} closed` : `terminal ${terminal} was closed already`);
  }
}

/**
 * The tasks in progress whose terminal is closed or no longer works on them, by the board's own
 * rule and in its order (common/attention.ts): those that will not go on at all first, then the
 * longest stopped.
 */
function stalledOn(tab: TabView, sessions: readonly SessionView[], now: number): BoardTask[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return needing(tab.board, byId, now)
    .filter(({ task, why }) => stalled(task, why))
    .map(({ task }) => task);
}

/** How a reply ends, on one line: its last words, where a question to whoever reads it would be. */
function replyEnd(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > REPLY_END ? `…${flat.slice(-REPLY_END)}` : flat;
}
const REPLY_END = 240;

/** The options of `board update` that set a task's field of the same name, as given. */
const TASK_OPTIONS = ["status", "note", "ask", "title", "session", "link"] as const;

/**
 * `board status`: everything a coordinator needs to pick up where it left off, as text. What
 * waits for the person first, then the terminals no longer working on a task in progress, then
 * every task with what it waits for, its terminal's state (not for a task done), when it changed
 * and from where, and its note in full.
 */
export function boardStatus(tab: TabView, sessions: readonly SessionView[], now: number, replies: ReadonlyMap<string, string> = new Map()): string[] {
  const board = tab.board!;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const lines = [`${board.title || `${tab.name} board`} (tab ${JSON.stringify(tab.name)}): ${summary(board)}`, leadLine(board, byId, now), ...askLines(board)];
  const stalled = stalledOn(tab, sessions, now);
  if (stalled.length > 0) {
    lines.push("", "In progress, but their terminal is not working (nothing will go on with them unless someone acts):");
    for (const task of stalled) {
      lines.push(`  ${task.id} ${task.title}: ${terminalText(task.session!, byId, now)}`);
      const reply = replies.get(task.session!);
      if (reply) lines.push(`      its last reply ends: ${replyEnd(reply)}`);
    }
  }
  // A task nobody is named for opens no terminal and shows no state, though one may work on it.
  const unnamed = board.tasks.filter((task) => task.status === "wip" && !task.session);
  if (unnamed.length > 0) {
    lines.push("", "In progress, but naming no terminal (if one works on it: board update ID --session TERMINAL):");
    for (const task of unnamed) lines.push(`  ${task.id} ${task.title}`);
  }
  // Terminals whose every task is done: still open, and nothing says they are needed.
  const over = sessions.filter((session) => {
    if (session.tab !== tab.id || session.id === board.lead || session.exited) return false;
    const tasks = tasksOf(board, session.id);
    return tasks.length > 0 && tasks.every((task) => task.status === "done");
  });
  if (over.length > 0) {
    lines.push("", "Their tasks are done, their terminal is still open (if it is no longer needed: spectraweaver close ID):");
    for (const session of over) {
      lines.push(`  ${terminalText(session.id, byId, now)}  ✓ ${tasksOf(board, session.id).map((task) => task.id).join(", ")}`);
    }
  }
  lines.push("", "Tasks:");
  const width = Math.max(...board.tasks.map((task) => task.id.length), 2);
  const pad = " ".repeat(width + 2);
  const lead = (task: BoardTask) => task.askBy !== undefined && task.askBy !== board.lead;
  const old = board.tasks.filter((task) => putBy(task, now));
  for (const task of board.tasks) {
    if (old.includes(task)) continue;
    lines.push(`${task.id.padEnd(width)}  ${task.status.padEnd(7)}  ${task.title}`);
    const facts = [
      task.after?.length ? `after ${task.after.join(", ")}` : "",
      task.session && task.status !== "done" ? terminalText(task.session, byId, now) : "",
      task.updatedAt !== undefined ? `changed ${elapsed(now - task.updatedAt)} ago${task.updatedBy ? ` from ${task.updatedBy}` : ""}` : "",
    ].filter(Boolean);
    if (facts.length > 0) lines.push(`${pad}${facts.join(" · ")}`);
    if (task.note) lines.push(`${pad}note: ${task.note}`);
    if (task.ask) lines.push(`${pad}${lead(task) ? `asks the lead (terminal ${task.askBy})` : "asks the person"}: ${task.ask}`);
    if (task.link) lines.push(`${pad}link: ${task.link}`);
  }
  if (old.length > 0) {
    lines.push(`${old.length} done more than a day ago, not listed (board show has them): ${old.map((task) => task.id).join(", ")}`);
  }
  const named = new Set([board.lead, ...board.tasks.map((task) => task.session)]);
  const others = sessions.filter((session) => session.tab === tab.id && !named.has(session.id));
  if (others.length > 0) {
    lines.push("", "Terminals of this tab no task names:");
    for (const session of others) lines.push(`  ${terminalText(session.id, byId, now)}${session.banner ? `  ${session.banner}` : ""}`);
  }
  return lines;
}

/**
 * Who keeps the board: "lead: terminal 3f2a9c1d (this one): claude working". A lead that is
 * closed is said to be, with the way to take the board over: whose an open question is hangs on
 * who the lead is, and nobody wakes for a board no terminal keeps.
 */
export function leadLine(board: Board, sessions: ReadonlyMap<string, SessionView>, now: number): string {
  const own = process.env.SPECTRAWEAVER_SESSION_ID;
  const take = "`spectraweaver board lead --take` makes this terminal its lead";
  if (!board.lead) return `lead: none (the board was set from outside any terminal; ${take})`;
  if (!sessions.has(board.lead)) return `lead: terminal ${board.lead}, which is closed: nobody keeps this board (${take})`;
  return `lead: ${terminalText(board.lead, sessions, now).replace(":", board.lead === own ? " (this one):" : ":")}`;
}

/** "terminal 3f2a9c1d: claude working 12m: a shell in background"; one that is gone says so. */
function terminalText(id: string, sessions: ReadonlyMap<string, SessionView>, now: number): string {
  const session = sessions.get(id);
  if (!session) return `terminal ${id}: closed`;
  return `terminal ${id}: ${session.agent ? agentText(session.agent, now) : stateOf(session)}`;
}

/** The tab named, or the one the command runs in. */
async function boardTab(paths: Paths, named: string | undefined): Promise<string> {
  if (named?.trim()) return named.trim();
  const own = await ownTab(paths);
  if (!own) fail("say which tab: --tab NAME (in a SpectraWeaver terminal, its own tab is the default)");
  return own;
}

/** The tab of the terminal this command runs in, if it runs in one and the server knows it. */
export async function ownTab(paths: Paths): Promise<string | undefined> {
  const own = process.env.SPECTRAWEAVER_SESSION_ID;
  if (!own) return undefined;
  const listed = await serverCall<{ sessions: SessionView[] }>(paths, "GET", "/api/v1/sessions");
  return listed?.sessions.find((session) => session.id === own)?.tab;
}

async function boardText(file: string | undefined): Promise<string> {
  if (file && file !== "-") {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      fail(`cannot read ${file}: ${(error as Error).message}`);
    }
  }
  if (process.stdin.isTTY) fail("give the board as a FILE, or on standard input (`spectraweaver board --help` shows the format)");
  return Bun.stdin.text();
}

function parse(text: string, file: string | undefined): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    fail(`${file && file !== "-" ? file : "the board"} is not valid JSON: ${(error as Error).message}`);
  }
}

function needServer<T>(result: T | null): T {
  if (result === null) fail("boards are kept by the server; start it with `spectraweaver up`");
  return result;
}

/** "11 tasks: 2 done, 5 wip, 1 blocked, 3 todo". */
function summary(board: Board): string {
  const order: TaskStatus[] = ["done", "wip", "blocked", "todo"];
  const counts = order.map((status) => [status, board.tasks.filter((task) => task.status === status).length] as const);
  const parts = counts.filter(([, count]) => count > 0).map(([status, count]) => `${count} ${status}`);
  const total = `${board.tasks.length} task${board.tasks.length === 1 ? "" : "s"}`;
  return parts.length > 0 ? `${total}: ${parts.join(", ")}` : total;
}
