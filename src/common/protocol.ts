// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// Wire formats shared by the daemon, the server and the browser. This module must stay
// free of Node/Bun-only imports because the browser bundle uses it too.
//
// Daemon socket frames: u32 length (big-endian, counts kind + payload) | u8 kind | payload.
// Output payloads have the same layout on the daemon socket and on the browser WebSocket,
// so the server forwards them untouched: u8 idLength | id (UTF-8) | f64 offset | bytes.

export const PROTOCOL_VERSION = 1;
export const KIND_JSON = 1;
export const KIND_OUTPUT = 2;
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** The sizes the daemon accepts, when creating a session and when resizing one. */
export const SIZE_LIMITS = { minCols: 2, maxCols: 1000, minRows: 1, maxRows: 500 } as const;

/**
 * A terminal `spectraweaver new` opens without --size. Large, as it starts put away and is read
 * mostly as text (`spectraweaver read`), where a bigger screen shows more; a window that shows it
 * fits the text to the window.
 */
export const NEW_TERMINAL_SIZE = { cols: 160, rows: 48 } as const;

/** The largest file a browser may upload into a terminal (POST /api/upload). */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export interface SessionInfo {
  id: string;
  cmd: string | null;
  cwd: string;
  cols: number;
  rows: number;
  pid: number;
  createdAt: number;
  title: string;
  exited: { code: number | null; signal: string | null; at: number } | null;
}

export interface Snapshot {
  session: string;
  /** Stream offset the snapshot corresponds to; live output continues from here. */
  offset: number;
  cols: number;
  rows: number;
  data: string;
}

/** A terminal's text as plain lines, ending with the bottom of its screen (the "text" request). */
export interface ScreenText {
  session: string;
  cols: number;
  rows: number;
  /** Rows the terminal wrapped are joined into one line; trailing spaces are dropped. */
  lines: string[];
  /** A full-screen program is showing (the alternate screen, which has no scrollback). */
  altScreen: boolean;
  /** The program asked for bracketed paste, so pasted text arrives marked as a paste. */
  bracketedPaste: boolean;
  /** When the program last printed anything, in ms since the epoch; null if it never has. */
  lastOutputAt: number | null;
}

// ---- server -> daemon ------------------------------------------------------------------

export type DaemonRequest =
  | { op: "hello"; protocol: number; client: string }
  | { op: "list" }
  /** `tag` is opaque to the daemon and echoed in the "created" event (the server puts a tab id there). */
  | { op: "create"; cols: number; rows: number; cwd?: string; cmd?: string; tag?: string }
  /** Answered with the session's SessionInfo once the engine has the new size; the "resized" event precedes it. */
  | { op: "resize"; session: string; cols: number; rows: number }
  | { op: "input"; session: string; data: string; binary?: boolean }
  | { op: "subscribe"; session: string }
  | { op: "snapshot"; session: string }
  /** Answered with ScreenText: the last `lines` lines (the screen's rows by default), scrollback included. */
  | { op: "text"; session: string; lines?: number }
  | { op: "unsubscribe"; session: string }
  | { op: "focus"; session: string; client: string; focused: boolean }
  | { op: "close"; session: string };

/** Requests with id 0 are one-way: the daemon never answers them. */
export type DaemonRequestFrame = DaemonRequest & { t: "req"; id: number };

export type DaemonEvent =
  | { type: "created"; session: SessionInfo; tag?: string }
  | { type: "exited"; session: string; code: number | null; signal: string | null }
  | { type: "removed"; session: string }
  | { type: "title"; session: string; title: string }
  | { type: "bell"; session: string }
  | { type: "notify"; session: string; kind: "osc9" | "osc777"; text: string }
  | { type: "cwd"; session: string; cwd: string }
  | { type: "resized"; session: string; cols: number; rows: number };

export type DaemonResponse =
  | { t: "res"; id: number; ok: true; result?: unknown }
  | { t: "res"; id: number; ok: false; error: string };

export type DaemonMessage = DaemonResponse | { t: "evt"; ev: DaemonEvent };

export interface HelloResult {
  protocol: number;
  version: string;
  /** The version with the commit the daemon runs from ("0.1.0+184d712", build.ts); older daemons send none. */
  build?: string;
  pid: number;
  /** Requests added since protocol 1's first set that this daemon answers ("resize", "text"); older daemons send none. */
  features?: string[];
  /**
   * Different for every start of a daemon. A session missing from a new daemon's list was lost
   * (the daemon or the machine restarted), not closed. Older daemons send none.
   */
  instance?: string;
}

// ---- browser <-> server ----------------------------------------------------------------

export interface SessionView extends SessionInfo {
  banner: string;
  /** The tab (workspace) this session belongs to. */
  tab: string;
  /** Tints the tile's header and outline; one of TILE_COLORS. */
  color: string;
  /** Where its window sits while its tab lays terminals out as windows; absent until the user places it. */
  frame?: Frame;
  /** The coding agent running in it and what it is doing; absent when none runs. */
  agent?: AgentStatus;
  /**
   * Its window is put away (× in a tab with a board); it keeps running, and comes back from its
   * task on the board. Only a tab with a board puts windows away.
   */
  hidden?: boolean;
  /** Its shell waits at a prompt: no program runs in it. Absent when unknown. */
  atPrompt?: boolean;
  /** A reminder typed into it whenever its agent has sat idle for a set time, if one is set. */
  alarm?: Alarm;
}

/** A terminal's alarm (`spectraweaver alarm`): `text` is typed in each time its agent has been idle for `everyMs`. */
export interface Alarm {
  everyMs: number;
  text: string;
  /** When it was set, and when it last came (ms since the epoch). */
  setAt: number;
  firedAt?: number;
}

/**
 * What a coding agent is doing: working on a turn, idle at its prompt, waiting for someone to
 * answer it (a permission prompt, a question), or stopped by an error it will not get past on
 * its own (the model at capacity, a usage limit, a safety block). Unknown when the agent's own
 * record of itself (its files, its hooks) does not say: nothing is made up from its screen.
 */
export type AgentActivity = "working" | "idle" | "waiting" | "stopped" | "unknown";

export interface AgentStatus {
  /** "claude" or "codex". */
  name: string;
  activity: AgentActivity;
  /** Why it waits or stopped, in a few words: "at capacity", "needs approval". */
  reason?: string;
  /** The agent's own words for it, when it gave any; for one waiting, what its dialog asks. */
  detail?: string;
  /** Something wrong it works on despite ("cyber flag": rerouted to another model); shown like a stop. */
  warning?: string;
  /** Since when it has been doing this (ms since the epoch): as the agent recorded it, else as far as the server has watched (`sinceSeen`). */
  since?: number;
  /** `since` is when the server first saw it so, not when it began: it has been so at least that long. */
  sinceSeen?: true;
  /**
   * The state was read off its screen, where the agent's own record says nothing (an approval
   * prompt of a Codex without hooks, a dialog before the first prompt). Text on a screen can be
   * anything the agent printed: shown as such, and neither alarms nor waits rely on it.
   */
  fromScreen?: true;
  /** The model its latest reply came from ("claude-opus-5-5"), as the agent records it; with hooks, the model it is set to. */
  model?: string;
  /** A /model command came after the reply `model` is of, and no reply since: the next may come from another model. */
  modelChanged?: true;
  /** The tool call it is in, from its hooks: which tool, since when, and what it runs in a few words. */
  tool?: { name: string; since: number; what?: string };
  /** When a tool call of its last ended, from its hooks (ms since the epoch). */
  toolAt?: number;
  /** When the limit that stopped it lifts (ms since the epoch), when the agent said. */
  resetsAt?: number;
}

/**
 * A terminal's window in its tab: position and size as fractions of
 * the workspace, so every screen shows the same arrangement at its own size, and `z`, which
 * orders overlapping windows (higher is in front).
 */
export interface Frame {
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
}

/** The smallest side a window may have, as a fraction of the workspace. */
export const FRAME_MIN_SIDE = 0.02;
const FRAME_MAX_Z = 1_000_000_000;

/**
 * Checks a frame a browser sent: finite numbers, rounded to 1/10000 (meta.json stays short),
 * each side at least FRAME_MIN_SIDE, and inside the workspace (a window dragged over an edge is
 * pulled back). Null if it is not a frame at all.
 */
export function normalizeFrame(input: unknown): Frame | null {
  if (typeof input !== "object" || input === null) return null;
  const { x, y, w, h, z } = input as Record<string, unknown>;
  const numbers = [x, y, w, h, z];
  if (!numbers.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  const round = (value: number) => Math.round(value * 10_000) / 10_000;
  const width = Math.min(1, Math.max(FRAME_MIN_SIDE, round(w as number)));
  const height = Math.min(1, Math.max(FRAME_MIN_SIDE, round(h as number)));
  return {
    x: round(Math.min(1 - width, Math.max(0, round(x as number)))),
    y: round(Math.min(1 - height, Math.max(0, round(y as number)))),
    w: width,
    h: height,
    z: Math.min(FRAME_MAX_Z, Math.max(0, Math.round(z as number))),
  };
}

/**
 * A terminal that was lost when its daemon stopped (a reboot, or `spectraweaver down --all`),
 * kept so it can be restored: a new terminal in the same tab, place, size and directory, running
 * the agent it had again on the same conversation.
 */
export interface LostSession {
  id: string;
  tab: string;
  color: string;
  banner: string;
  frame?: Frame;
  cwd: string;
  cols: number;
  rows: number;
  /** The coding agent that ran in it, the command that resumes it, and what the conversation is about. */
  agent?: { name: string; command: string; conversation?: string };
}

/** A Claude Code or Codex conversation found in the agent's own transcript files. */
export interface Conversation {
  agent: string;
  id: string;
  cwd: string;
  /** The agent's title for it, or its last prompt. */
  label: string;
  updatedAt: number;
  /** The command that resumes it, without flags. */
  command: string;
}

export interface TabView {
  id: string;
  name: string;
  color: string;
  /** Tiles per screen in matrix order, "rowsxcols": "2x3" is 2 rows of 3 tiles. */
  grid: string;
  /** The task board a coordinating agent keeps for this tab (`spectraweaver board set`). */
  board?: Board;
  /**
   * The board's window: where it sits, whether it is open (always, while the tab has a board), and
   * which way its graph runs (absent: whichever way fits the window better).
   */
  boardWindow?: { open: boolean; frame?: Frame; direction?: BoardDirection };
}

/** Which way a board's graph runs: "down", layers as rows; "right", layers as columns. */
export type BoardDirection = "down" | "right";

/**
 * What the agent coordinating a tab says about one task. "dropped" is a direction given up: not
 * done, and not to be done; it was removed (and its record with it), left as it was (and looked
 * open for ever), or called done (which it was not).
 */
export type TaskStatus = "todo" | "wip" | "done" | "blocked" | "dropped";
export const TASK_STATUSES: readonly TaskStatus[] = ["todo", "wip", "done", "blocked", "dropped"];

export interface BoardTask {
  id: string;
  title: string;
  status: TaskStatus;
  /** Tasks this one waits for. */
  after?: string[];
  /** The terminal working on it, whose live state the board shows. */
  session?: string;
  note?: string;
  /** An http(s) link: a pull request, the task's folder. */
  link?: string;
  /** A question only the person can answer, open until the coordinator removes it; the board sets such tasks apart. */
  ask?: string;
  /**
   * The terminal that put the question, if one did. Its lead's question (or one from no terminal)
   * is for the person; a question from any other terminal is a worker's, for the lead.
   */
  askBy?: string;
  /**
   * When the task last changed (ms since the epoch), and from which terminal: stamped by the
   * server when a set or an update changes it, never taken from what an agent sends.
   */
  updatedAt?: number;
  updatedBy?: string;
}

export interface Board {
  title?: string;
  tasks: BoardTask[];
  /** When it was last pushed, in ms since the epoch. */
  updatedAt: number;
  /** The terminal it was pushed from: the coordinating agent's own. */
  lead?: string;
  /**
   * Different after every change to it, a push or one task's (when it last changed, in ms, never
   * twice the same): `board show` prints it, and a `board set` of a file made from an older board
   * is refused. Absent on a board stored before versions.
   */
  version?: number;
}

export const TAB_COLORS = [
  "#8b8b8b",
  "#f14c4c",
  "#f5a623",
  "#cca700",
  "#2ea043",
  "#26a69a",
  "#3794ff",
  "#b180d7",
  "#e36fa8",
] as const;

/**
 * Terminal colours, given out in this order (least used in the tab first): the tab palette
 * without grey, so that neighbouring tiles differ.
 */
export const TILE_COLORS = ["#e36fa8", "#cca700", "#3794ff", "#2ea043", "#b180d7", "#f5a623", "#26a69a", "#f14c4c"];

export const GRID_PATTERN = /^[1-9]x[1-9]$/;

export type ClientMessage =
  /**
   * Watch a terminal. A browser that kept it as it was at offset `from` of the snapshot numbered
   * `gen` says so, and is sent what it missed (`resume`) if the server still has that.
   */
  | { t: "sub"; session: string; from?: number; gen?: number }
  | { t: "unsub"; session: string }
  | { t: "input"; session: string; data: string; binary?: boolean }
  | { t: "focus"; session: string; focused: boolean }
  /** Without `cwd`, `cwdOf` starts it in the current directory of that session's shell. */
  | { t: "create"; cols: number; rows: number; cwd?: string; cwdOf?: string; cmd?: string; tab?: string }
  | { t: "close"; session: string }
  | { t: "resize"; session: string; cols: number; rows: number }
  | { t: "banner"; session: string; banner: string }
  | { t: "session-move"; session: string; tab: string }
  /** Places or restacks a terminal's window; the server checks it with normalizeFrame. */
  | { t: "session-frame"; session: string; frame: Frame }
  /** Puts a terminal's window away (only in a tab with a board), or brings it back. */
  | { t: "session-hidden"; session: string; hidden: boolean }
  /** Opens, closes, places or restacks a tab's board window, or sets which way its graph runs. */
  | { t: "board-window"; tab: string; open?: boolean; frame?: Frame; direction?: BoardDirection | "auto" }
  | { t: "tab-create"; id: string; name: string; color: string; grid: string }
  | { t: "tab-update"; id: string; name?: string; color?: string; grid?: string }
  | { t: "tab-delete"; id: string }
  | { t: "tab-move"; id: string; index: number }
  /** Restores lost terminals; `forget` drops them instead. */
  | { t: "restore"; ids: string[] }
  | { t: "forget"; ids: string[] }
  /** Asks for the agents' recent conversations. */
  | { t: "conversations" }
  /** The person says which terminal works on a task of a tab's board. */
  | { t: "task-session"; tab: string; task: string; session: string }
  /** Turns a terminal's alarm off (`spectraweaver alarm` sets one). */
  | { t: "alarm-off"; session: string }
  /** Answered with `pong` once the daemon has answered the server: how long a key's way takes. */
  | { t: "ping"; n: number };

export type ServerMessage =
  | { t: "hello"; version: string }
  | { t: "daemon"; up: boolean; features?: string[] }
  | { t: "tabs"; tabs: TabView[] }
  | { t: "sessions"; sessions: SessionView[] }
  | { t: "session"; session: SessionView }
  | { t: "removed"; session: string }
  /** `gen` numbers the stream the snapshot belongs to: a resize, or a new server, starts another. */
  | { t: "snapshot"; snapshot: Snapshot; gen?: number }
  /** The terminal the browser kept continues at `offset`: the output it missed follows, then the rest. */
  | { t: "resume"; session: string; offset: number; gen: number }
  | { t: "bell"; session: string }
  | { t: "lost"; sessions: LostSession[] }
  /**
   * Recent conversations not open in any terminal, newest first, and the flags each agent was
   * last seen running with (to resume them the same way).
   */
  | { t: "conversations"; conversations: Conversation[]; flags: Record<string, string> }
  /**
   * The answer to ping `n`, in ms. `daemon`: how long the daemon took to answer the server;
   * `waited`: how long the server itself kept this ping waiting; `held`: the longest the server
   * was held by other work in the last seconds.
   */
  | { t: "pong"; n: number; daemon: number; waited: number; held: number }
  | { t: "error"; message: string };

// ---- terminal theme --------------------------------------------------------------------

/** The daemon answers OSC 10/11/12 colour queries with these, so they must match the UI. */
export const THEME = {
  foreground: "#cccccc",
  background: "#1f1f1f",
  cursor: "#aeafad",
} as const;

// ---- encoding --------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function withHeader(kind: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + payload.length);
  new DataView(frame.buffer).setUint32(0, 1 + payload.length);
  frame[4] = kind;
  frame.set(payload, 5);
  return frame;
}

export function encodeJsonFrame(message: unknown): Uint8Array {
  return withHeader(KIND_JSON, encoder.encode(JSON.stringify(message)));
}

export function encodeOutputPayload(sessionId: string, offset: number, data: Uint8Array): Uint8Array {
  const id = encoder.encode(sessionId);
  if (id.length > 255) throw new Error("session id too long");
  const payload = new Uint8Array(1 + id.length + 8 + data.length);
  payload[0] = id.length;
  payload.set(id, 1);
  new DataView(payload.buffer).setFloat64(1 + id.length, offset);
  payload.set(data, 1 + id.length + 8);
  return payload;
}

export function encodeOutputFrame(sessionId: string, offset: number, data: Uint8Array): Uint8Array {
  return withHeader(KIND_OUTPUT, encodeOutputPayload(sessionId, offset, data));
}

export interface OutputPayload {
  sessionId: string;
  offset: number;
  data: Uint8Array;
}

export function decodeOutputPayload(payload: Uint8Array): OutputPayload {
  const idLength = payload[0] ?? 0;
  if (payload.length < 1 + idLength + 8) throw new Error("truncated output payload");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    sessionId: decoder.decode(payload.subarray(1, 1 + idLength)),
    offset: view.getFloat64(1 + idLength),
    data: payload.subarray(1 + idLength + 8),
  };
}

export function decodeJson<T>(payload: Uint8Array): T {
  return JSON.parse(decoder.decode(payload)) as T;
}

/**
 * Splits a byte stream into frames. Payloads handed to the callback are fresh copies. The bytes
 * of a frame that has not all arrived are kept as chunks and joined once it has, so a large
 * frame arriving in many chunks costs its size, not its size times the number of chunks.
 */
export class FrameDecoder {
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  /** How many bytes must be pending before a frame can be complete. */
  private needed = 0;

  constructor(private readonly onFrame: (kind: number, payload: Uint8Array) => void) {}

  push(chunk: Uint8Array): void {
    let buffer = chunk;
    if (this.pending.length > 0) {
      this.pending.push(chunk.slice());
      this.pendingBytes += chunk.length;
      if (this.pendingBytes < this.needed) return;
      buffer = new Uint8Array(this.pendingBytes);
      let at = 0;
      for (const part of this.pending) {
        buffer.set(part, at);
        at += part.length;
      }
      this.pending = [];
      this.pendingBytes = 0;
    }
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let offset = 0;
    while (buffer.length - offset >= 4) {
      const length = view.getUint32(offset);
      if (length < 1 || length > MAX_FRAME_BYTES) throw new Error(`invalid frame length ${length}`);
      if (buffer.length - offset - 4 < length) break;
      const kind = buffer[offset + 4]!;
      const payload = buffer.slice(offset + 5, offset + 4 + length);
      offset += 4 + length;
      this.onFrame(kind, payload);
    }
    if (offset === buffer.length) return;
    const rest = buffer.slice(offset);
    this.pending = [rest];
    this.pendingBytes = rest.length;
    this.needed = rest.length >= 4 ? 4 + new DataView(rest.buffer).getUint32(0) : 4;
  }
}
