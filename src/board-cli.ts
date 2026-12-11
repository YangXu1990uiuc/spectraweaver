// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// `spectraweaver board`: the task board a coordinating agent keeps for a tab (DESIGN.md §8.7).
// Its help is written for that agent, who reads it to learn the format.

import { readFileSync } from "node:fs";
import { duration, elapsed, fail, flag, parseFlags } from "./cli-args.ts";
import { serverCall } from "./client.ts";
import { type Paths, resolvePaths } from "./common/paths.ts";
import { type Board, type SessionView, TASK_STATUSES, type TabView, type TaskStatus } from "./common/protocol.ts";
import { agentText, askLines, stalledHere, stateOf } from "./control.ts";
import { versionOf } from "./server/board.ts";
import type { BoardResult } from "./server/control-api.ts";

export const BOARD_HELP = `spectraweaver board: the task board of a tab

A coordinating agent keeps it; SpectraWeaver only shows it. The board is a window in the tab:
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
  spectraweaver board update ID [--status S] [--note TEXT] [--ask QUESTION] [--title TEXT]
                             [--after IDS] [--session ID] [--link URL] [--tab NAME]
                        change one task, or add it (with --status) if the board has no
                        task ID; "" removes a field, IDS is comma-separated
  spectraweaver board rm ID [--tab NAME]
                        remove one task (not one another task waits for)
  spectraweaver board status [--tab NAME]
                        everything at a glance, as text: what waits for the person, the
                        tasks whose terminal stopped, every task with its note and its
                        terminal's state. The way back in after your context is cut
  spectraweaver board show [--since 30m | --since TIME] [--tab NAME]
                        print the board as JSON, to edit and set; each task says when it last
                        changed and from which terminal (updatedAt, updatedBy); --since: only
                        those changed since then
  spectraweaver board clear [--tab NAME]
                        remove the board

Without --tab: the tab of the terminal the command runs in. A tab name no tab has makes a tab.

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
  ask      a question only the person can answer. The board lists such tasks for the person
           above everything else, and so do ls and board status; remove it (--ask "") once
           answered
  link     an http(s) link: a pull request, the task's folder

The board lives on the server; a file of it is a copy that goes stale. Change single tasks
with update and rm (a worker marks its own task with update: from its terminal, it finds the
tab itself). To change the plan as a whole: board show, edit what it prints, board set that.
What show prints carries the board's "version", by which set knows a file made from an older
board. The first board of a tab puts the board on the left and the pushing terminal on the
right.

Workers' terminals (run from a terminal in the tab, they land in it):
  spectraweaver new --cwd DIR -- claude "read tasks/T2/BRIEF.md ..."
                        prints the new terminal's id. The words after the agent's name are its
                        first prompt: it starts on the task as soon as it is up, with no need
                        to wait and send it (Codex the same: -- codex "..."). In a tab with a
                        board it starts put away, and the person opens it from its task
                        (--show to show it)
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
                        begins does not end it), and says what happened; after 30 minutes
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
  if (!["set", "update", "rm", "show", "status", "clear"].includes(command)) fail(`unknown board command: ${command}\n\n${BOARD_HELP}`);
  const known: Record<string, string[]> = { update: [...TASK_OPTIONS, "after"], show: ["since"], set: ["force"] };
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
      const result = needServer(await serverCall<BoardResult>(paths, "PUT", query, { board, lead, force }));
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
      const path = `/api/v1/board/task?tab=${encodeURIComponent(tab)}&id=${encodeURIComponent(id)}`;
      const by = process.env.SPECTRAWEAVER_SESSION_ID || undefined;
      const result = needServer(await serverCall<BoardResult>(paths, "PATCH", path, { patch, by }));
      for (const warning of result.warnings) console.error(`warning: ${warning}`);
      const task = result.tab.board!.tasks.find((candidate) => candidate.id === id);
      // A server started before questions existed drops the field without a word.
      if (typeof patch.ask === "string" && patch.ask.trim() && !task?.ask) {
        fail("the question was not stored: the server running is older than this command. Restart it: spectraweaver down && spectraweaver up");
      }
      console.log(`${id} ${task?.status ?? ""}; board of “${result.tab.name}”: ${summary(result.tab.board!)}`);
      return;
    }
    case "rm": {
      const [id, extra] = flags.rest;
      if (!id || extra !== undefined) fail("usage: spectraweaver board rm ID [--tab NAME]");
      const path = `/api/v1/board/task?tab=${encodeURIComponent(tab)}&id=${encodeURIComponent(id)}`;
      const result = needServer(await serverCall<BoardResult>(paths, "DELETE", path));
      console.log(`${id} removed; board of “${result.tab.name}”: ${summary(result.tab.board!)}`);
      return;
    }
    case "status": {
      if (flags.rest.length > 0) fail("usage: spectraweaver board status [--tab NAME]");
      const found = needServer(await serverCall<{ tab: TabView }>(paths, "GET", query));
      if (!found.tab.board) fail(`“${found.tab.name}” has no board (\`spectraweaver board set\` makes one)`);
      const listed = needServer(await serverCall<{ sessions: SessionView[] }>(paths, "GET", "/api/v1/sessions"));
      for (const line of boardStatus(found.tab, listed.sessions, Date.now())) console.log(line);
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

/** The options of `board update` that set a task's field of the same name, as given. */
const TASK_OPTIONS = ["status", "note", "ask", "title", "session", "link"] as const;

/**
 * `board status`: everything a coordinator needs to pick up where it left off, as text. What
 * waits for the person first, then the terminals no longer working on a task in progress, then
 * every task with what it waits for, its terminal's state (not for a task done), when it changed
 * and from where, and its note in full.
 */
export function boardStatus(tab: TabView, sessions: readonly SessionView[], now: number): string[] {
  const board = tab.board!;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const lines = [`${board.title || `${tab.name} board`} (tab ${JSON.stringify(tab.name)}): ${summary(board)}`, ...askLines(board)];
  const stalled = board.tasks.filter((task) => {
    if (task.status !== "wip" || !task.session) return false;
    const session = byId.get(task.session);
    return !session || stalledHere(session, tab, now).length > 0;
  });
  if (stalled.length > 0) {
    lines.push("", "In progress, but their terminal is not working (nothing will go on with them unless someone acts):");
    for (const task of stalled) lines.push(`  ${task.id} ${task.title}: ${terminalText(task.session!, byId, now)}`);
  }
  lines.push("", "Tasks:");
  const width = Math.max(...board.tasks.map((task) => task.id.length), 2);
  const pad = " ".repeat(width + 2);
  for (const task of board.tasks) {
    lines.push(`${task.id.padEnd(width)}  ${task.status.padEnd(7)}  ${task.title}`);
    const facts = [
      task.after?.length ? `after ${task.after.join(", ")}` : "",
      task.session && task.status !== "done" ? terminalText(task.session, byId, now) : "",
      task.updatedAt !== undefined ? `changed ${elapsed(now - task.updatedAt)} ago${task.updatedBy ? ` from ${task.updatedBy}` : ""}` : "",
    ].filter(Boolean);
    if (facts.length > 0) lines.push(`${pad}${facts.join(" · ")}`);
    if (task.note) lines.push(`${pad}note: ${task.note}`);
    if (task.ask) lines.push(`${pad}asks the person: ${task.ask}`);
    if (task.link) lines.push(`${pad}link: ${task.link}`);
  }
  const named = new Set([board.lead, ...board.tasks.map((task) => task.session)]);
  const others = sessions.filter((session) => session.tab === tab.id && !named.has(session.id));
  if (others.length > 0) {
    lines.push("", "Terminals of this tab no task names:");
    for (const session of others) lines.push(`  ${terminalText(session.id, byId, now)}${session.banner ? `  ${session.banner}` : ""}`);
  }
  return lines;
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
