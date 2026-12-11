// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import type { ServerWebSocket } from "bun";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { loadInstance } from "../common/config.ts";
import { ensurePrivateDir, type Paths, requireSocket } from "../common/paths.ts";
import {
  type AgentStatus,
  type Board,
  type ClientMessage,
  type Frame,
  type DaemonEvent,
  type LostSession,
  MAX_UPLOAD_BYTES,
  type ScreenText,
  decodeOutputPayload,
  encodeOutputPayload,
  type ServerMessage,
  type SessionInfo,
  type SessionView,
  type Snapshot,
  TAB_COLORS,
  type TabView,
} from "../common/protocol.ts";
import { BUILD } from "../common/build.ts";
import { VERSION } from "../common/version.ts";
import { ALARM_AFTER_TYPING_MS, alarmDue, alarmLine, boardAtRest, parseAlarm } from "./alarm.ts";
import { applyHook, type HookState } from "./hooks.ts";
import type { HookEvent } from "../common/hook-event.ts";
import { Replay } from "./replay.ts";
import indexPage from "../web/index.html";
import {
  boundHostAllowlist,
  cookieName,
  Credentials,
  LoginThrottle,
  readCookie,
  RequestGuard,
  safeEqual,
  setPassword,
  validatePassword,
} from "./auth.ts";
import { agentNamed, detectAgent, flagsForModel, resumeCommand, shellQuote } from "./agents.ts";
import { BoardError, nextVersion, parseBoard, stampTasks, wouldUndo } from "./board.ts";
import { type AgentDirs, agentDirs, Conversations } from "./conversations.ts";
import { type Control, type CreateRequest, controlRoutes } from "./control-api.ts";
import { DaemonClient } from "./daemon-client.ts";
import { foregroundProcess, processCwd } from "./foreground.ts";
import { cleanName, MetaStore } from "./meta.ts";
import { observe, type RevivalDeps } from "./revival.ts";
import { AgentStatusReader } from "./status.ts";
import { saveUpload, uploadDir } from "./uploads.ts";

export interface ServerOptions {
  paths: Paths;
  host: string;
  port: number;
  /** Extra hostnames browsers may use to reach the server (e.g. a Tailscale name). */
  allowHosts?: string[];
  development?: boolean;
  log?: (message: string) => void;
  /** How often to note what would bring each terminal back after a restart. */
  revivalEveryMs?: number;
  /** How often to look at what each terminal's coding agent is doing. */
  statusEveryMs?: number;
  /** How long a terminal nobody watches is still followed, and how many such at most (tests shorten them). */
  idleFanKeepMs?: number;
  idleFansMax?: number;
  /** How often to look whether an alarm is due (tests shorten it). */
  alarmEveryMs?: number;
  /** The shortest time an alarm may be set for (tests shorten it). */
  alarmMinMs?: number;
  /** Where Claude Code and Codex keep their conversations; from the environment by default. */
  agentDirs?: AgentDirs;
  /** Where files uploaded from the browser go; uploadDir() by default. */
  uploadDir?: string;
}

export interface ServerHandle {
  readonly port: number;
  /** Null only if the token file has gone missing since startup. */
  readonly token: string | null;
  stop(): Promise<void>;
}

interface ClientData {
  id: string;
  /** Sessions this browser wants to watch, whether or not its snapshot has arrived yet. */
  subs: Set<string>;
}

type Client = ServerWebSocket<ClientData>;

/**
 * Per-session fan-out: browsers that have received a snapshot get every later frame. A fan
 * outlives its last browser for a while, still subscribed, so that one coming back is sent what
 * it missed and not the whole terminal again.
 */
interface Fan {
  active: Set<Client>;
  subscribed: boolean;
  /** Numbers the stream a browser's kept terminal belongs to; a resize starts another. */
  gen: number;
  /** The latest output, from the offset the daemon's subscription began at; null until then. */
  replay: Replay | null;
  /** Since when no browser watches it. */
  idleAt: number | null;
}

/** A browser's request for a snapshot, waiting its turn (see pumpSnapshots). */
interface SnapshotJob {
  client: Client;
  sessionId: string;
  fan: Fan;
}

// A browser that cannot keep up is disconnected; it reconnects and gets fresh snapshots.
const MAX_CLIENT_BACKLOG = 32 * 1024 * 1024;
/** The JSON a sign-in or a password change sends is tiny; larger bodies are not read. */
const MAX_JSON_BYTES = 64 * 1024;
/** What `board update` may change of a task (its id names it). */
const TASK_FIELDS = ["title", "status", "after", "session", "note", "link", "ask"] as const;
const REVIVAL_EVERY_MS = 15_000;
/** How long a terminal nobody watches is still followed, and how many such at most. */
const IDLE_FAN_KEEP_MS = 30 * 60_000;
const IDLE_FANS_MAX = 64;
/** How long one snapshot may keep the others waiting (see pumpSnapshots). */
const SNAPSHOT_TURN_MS = 5000;
/** How often the server looks at how late it is (see `pong`). */
const HELD_TICK_MS = 100;
const STATUS_EVERY_MS = 2000;
/** The rows of a terminal's screen read to tell what its agent shows. */
const STATUS_SCREEN_ROWS = 60;
/** How long a look at the agents waits for the daemon to send a terminal's screen. */
const STATUS_SCREEN_WAIT_MS = 3000;

/** What a promise gives, or null if it fails or takes longer than `ms`. */
function answeredWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    const done = (value: T | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    promise.then(done, () => done(null));
  });
}
/** How far back "Resume a recent conversation" looks, and how many it lists. */
const RECENT_CONVERSATIONS_MS = 14 * 24 * 3600_000;
const RECENT_CONVERSATIONS_MAX = 60;
// A tag the server gives a terminal it creates to restore a lost one; the daemon echoes it.
const RESTORE_TAG = "restore:";

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function ownerName(): string {
  try {
    return userInfo().username;
  } catch {
    // Containers can run as a uid with no passwd entry.
    return process.env.USER ?? `uid ${process.getuid?.() ?? "?"}`;
  }
}

export async function startServer(options: ServerOptions): Promise<ServerHandle> {
  const log = options.log ?? ((message: string) => console.error(`[server] ${message}`));
  requireSocket(options.paths);
  ensurePrivateDir(options.paths.stateDir);
  const instance = loadInstance(options.paths);
  const credentials = new Credentials(options.paths.tokenFile, options.paths.passwordFile);
  const cookie = cookieName(instance.instanceId);
  const throttle = new LoginThrottle();
  const guard = new RequestGuard([...(options.allowHosts ?? []), ...boundHostAllowlist(options.host)]);
  const meta = new MetaStore(options.paths.metaFile, log);
  const sessions = new Map<string, SessionInfo>();
  const clients = new Set<Client>();
  const fans = new Map<string, Fan>();
  // Numbers no earlier server gave out, so a browser's kept terminal is not taken for a later one.
  let generation = Date.now();
  const idleFanKeepMs = options.idleFanKeepMs ?? IDLE_FAN_KEEP_MS;
  const idleFansMax = options.idleFansMax ?? IDLE_FANS_MAX;
  const owner = { user: ownerName(), host: hostname() };
  /** What the connected daemon answers beyond protocol 1's first requests (HelloResult.features). */
  let daemonFeatures = new Set<string>();

  /** What each terminal's coding agent is doing, for terminals that run one. */
  const statuses = new Map<string, AgentStatus>();
  /** Whether each terminal's shell waits at its prompt, as last looked at. */
  const prompts = new Map<string, boolean>();

  const view = (session: SessionInfo): SessionView => ({
    ...session,
    banner: meta.banner(session.id),
    tab: meta.tabOf(session.id),
    color: meta.colorOf(session.id, sessions.keys()),
    frame: meta.frameOf(session.id),
    agent: statuses.get(session.id),
    hidden: meta.hiddenOf(session.id) || undefined,
    atPrompt: prompts.get(session.id),
    alarm: meta.alarmOf(session.id),
  });
  const dirs = options.agentDirs ?? agentDirs();
  const conversations = new Conversations(dirs);
  const revivalDeps: RevivalDeps = { foreground: foregroundProcess, processCwd, conversations, dirs };
  const statusReader = new AgentStatusReader(conversations, dirs);
  /** What each terminal's agent has said of itself through its hooks (hooks.ts). */
  const hooks = new Map<string, HookState>();

  // Bun closes a socket whose backlog passes MAX_CLIENT_BACKLOG (closeOnBackpressureLimit); a send
  // it drops all the same (0) closes it too, so a browser never goes on with a gap in what it was sent.
  const send = (client: Client, data: string | Uint8Array) => {
    if (client.send(data) === 0) client.close(1013, "client too slow");
  };
  const sendJson = (client: Client, message: ServerMessage) => send(client, JSON.stringify(message));
  const broadcast = (message: ServerMessage) => {
    const text = JSON.stringify(message);
    for (const client of clients) send(client, text);
  };
  const broadcastSession = (id: string) => {
    const session = sessions.get(id);
    if (session) broadcast({ t: "session", session: view(session) });
  };
  const broadcastTabs = () => broadcast({ t: "tabs", tabs: meta.tabs() });
  const broadcastLost = () => broadcast({ t: "lost", sessions: lostViews() });

  const daemon = new DaemonClient(
    options.paths.daemonSocket,
    {
      onConnected: (hello) => {
        daemonFeatures = new Set(hello.features ?? []);
        log(`connected to daemon ${hello.version} (pid ${hello.pid})`);
        // In frame order (a request's callback), so an event that follows the list in the same
        // read is applied after it rather than undone by it.
        daemon.request({ op: "list" }, (response) => {
          if (!response.ok) {
            log(`listing sessions failed: ${response.error}`);
            return;
          }
          const list = response.result as SessionInfo[];
          {
            sessions.clear();
            statuses.clear();
            prompts.clear();
            hooks.clear();
            agentMissing.clear();
            for (const session of list) sessions.set(session.id, session);
            // Daemons older than the instance id are told apart by pid.
            meta.reconcile(new Set(sessions.keys()), hello.instance ?? `pid ${hello.pid}`);
            // Sessions without a colour get one in creation order, so the result is stable.
            for (const session of [...list].sort((a, b) => a.createdAt - b.createdAt)) {
              meta.colorOf(session.id, sessions.keys());
            }
            broadcast({ t: "daemon", up: true, features: [...daemonFeatures] });
            broadcast({ t: "sessions", sessions: list.map(view) });
            broadcastLost();
            noteRevivals();
            // Browsers keep their subscriptions across a daemon reconnect; each gets a fresh snapshot.
            // A new daemon has none of the old sessions; those subscriptions just end.
            fans.clear();
            for (const client of clients) {
              for (const id of [...client.data.subs]) {
                if (sessions.has(id)) subscribe(client, id);
                else client.data.subs.delete(id);
              }
            }
          }
        });
      },
      onDisconnected: () => {
        log("daemon disconnected");
        fans.clear();
        snapshotJobs.length = 0;
        daemonFeatures = new Set();
        broadcast({ t: "daemon", up: false, features: [] });
      },
      onEvent: (event) => onDaemonEvent(event),
      onOutput: (payload, sessionId) => {
        const fan = fans.get(sessionId);
        if (!fan) return;
        for (const client of fan.active) send(client, payload);
        if (fan.replay) {
          const { offset, data } = decodeOutputPayload(payload);
          fan.replay.push(offset, data);
        }
      },
    },
    log,
  );

  function onDaemonEvent(event: DaemonEvent): void {
    switch (event.type) {
      case "created":
        sessions.set(event.session.id, event.session);
        // Sessions created from a browser carry the tab they were created in; restored ones, the
        // lost terminal they replace.
        if (event.tag?.startsWith(RESTORE_TAG)) adoptLost(event.session.id, event.tag.slice(RESTORE_TAG.length));
        else if (event.tag) meta.setSessionTab(event.session.id, event.tag, sessions.keys());
        broadcastSession(event.session.id);
        return;
      case "exited": {
        const session = sessions.get(event.session);
        if (session) session.exited = { code: event.code, signal: event.signal, at: Date.now() };
        // Its program ended: there is nothing left to restore.
        meta.setRevival(event.session, undefined);
        statuses.delete(event.session);
        prompts.delete(event.session);
        hooks.delete(event.session);
        broadcastSession(event.session);
        return;
      }
      case "removed":
        sessions.delete(event.session);
        fans.delete(event.session);
        statuses.delete(event.session);
        prompts.delete(event.session);
        hooks.delete(event.session);
        typedAt.delete(event.session);
        agentMissing.delete(event.session);
        meta.forget(event.session);
        for (const client of clients) client.data.subs.delete(event.session);
        broadcast({ t: "removed", session: event.session });
        return;
      case "title": {
        const session = sessions.get(event.session);
        if (session) session.title = event.title;
        broadcastSession(event.session);
        return;
      }
      case "cwd": {
        const session = sessions.get(event.session);
        if (session) session.cwd = event.cwd;
        broadcastSession(event.session);
        return;
      }
      case "resized": {
        const session = sessions.get(event.session);
        if (!session) return;
        session.cols = event.cols;
        session.rows = event.rows;
        broadcastSession(event.session);
        // What a browser away kept is at the old size: it cannot go on from there.
        const fan = fans.get(event.session);
        if (fan) {
          fan.gen = ++generation;
          if (fan.replay) fan.replay = new Replay(fan.replay.end);
        }
        // Every viewer gets a snapshot at the new size. This event comes in stream order, before
        // anything the program prints for the new size, and subscribe() takes the browser out of
        // the fan first: no output meant for the new grid reaches a browser still showing the old one.
        for (const client of clients) if (client.data.subs.has(event.session)) subscribe(client, event.session);
        return;
      }
      case "bell":
      case "notify":
        broadcast({ t: "bell", session: event.session });
        return;
    }
  }

  /**
   * `from` and `gen`: the browser kept the terminal as it was at that offset of that stream (its
   * page was in the background, its connection dropped). If the output since is still held, it is
   * sent that and goes on; otherwise, and for a terminal it does not have, a snapshot.
   */
  function subscribe(client: Client, sessionId: string, from?: number, gen?: number): void {
    if (!sessions.has(sessionId)) {
      sendJson(client, { t: "error", message: `no such session: ${sessionId}` });
      return;
    }
    client.data.subs.add(sessionId);
    if (!daemon.connected) return; // resubscribed on reconnect
    let fan = fans.get(sessionId);
    if (!fan) {
      fan = { active: new Set(), subscribed: false, gen: ++generation, replay: null, idleAt: null };
      fans.set(sessionId, fan);
    }
    fan.idleAt = null;
    // The browser resets its terminal on every snapshot, so a repeat subscribe starts clean.
    fan.active.delete(client);
    if (from !== undefined && gen === fan.gen && fan.replay) {
      const missed = fan.replay.since(from);
      if (missed) {
        // The replay ends at the last frame relayed, so the next one continues it exactly.
        sendJson(client, { t: "resume", session: sessionId, offset: from, gen: fan.gen });
        if (missed.length > 0) send(client, encodeOutputPayload(sessionId, from, missed));
        fan.active.add(client);
        return;
      }
    }
    const waiting = snapshotJobs.findIndex((job) => job.client === client && job.sessionId === sessionId);
    if (waiting >= 0) snapshotJobs.splice(waiting, 1);
    snapshotJobs.push({ client, sessionId, fan });
    pumpSnapshots();
  }

  /**
   * Asks the daemon for the snapshots browsers wait for, one at a time. A snapshot of a terminal
   * with a full scrollback takes the daemon tens of milliseconds in which it relays nothing: a
   * tab of thirty asked for at once held every terminal's keys for two seconds. Between two
   * snapshots the daemon gets to what else came in.
   */
  const snapshotJobs: SnapshotJob[] = [];
  let snapshotting = false;
  function pumpSnapshots(): void {
    if (snapshotting) return;
    if (!daemon.connected) {
      snapshotJobs.length = 0; // every browser subscribes again on reconnect
      return;
    }
    for (let job = snapshotJobs.shift(); job; job = snapshotJobs.shift()) {
      const { client, sessionId, fan } = job;
      if (fans.get(sessionId) !== fan || !clients.has(client) || !client.data.subs.has(sessionId)) continue;
      const op = fan.subscribed ? "snapshot" : "subscribe";
      fan.subscribed = true;
      snapshotting = true;
      // One request never answered must not hold every other terminal's snapshot: after a while
      // the next is asked for. The late answer, if it comes, is still this browser's snapshot.
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(giveUp);
        snapshotting = false;
        pumpSnapshots();
      };
      const giveUp = setTimeout(() => {
        log(`the daemon has not answered a snapshot of ${sessionId} for ${SNAPSHOT_TURN_MS / 1000} s; going on with the next`);
        release();
      }, SNAPSHOT_TURN_MS);
      // This callback runs in frame order: every output frame after it continues from the
      // snapshot's offset, so the browser is added to the fan exactly at that point.
      daemon.request({ op, session: sessionId }, (response) => {
        try {
          if (fans.get(sessionId) !== fan) return;
          if (!response.ok) {
            if (op === "subscribe") fan.subscribed = false;
            sendJson(client, { t: "error", message: response.error });
            return;
          }
          const snapshot = response.result as Snapshot;
          if (op === "subscribe") fan.replay = new Replay(snapshot.offset);
          if (!clients.has(client) || !client.data.subs.has(sessionId)) return;
          sendJson(client, { t: "snapshot", snapshot, gen: fan.gen });
          fan.active.add(client);
        } finally {
          release();
        }
      });
      return;
    }
  }

  function unsubscribe(client: Client, sessionId: string): void {
    client.data.subs.delete(sessionId);
    daemon.request({ op: "focus", session: sessionId, client: client.data.id, focused: false });
    const fan = fans.get(sessionId);
    if (!fan) return;
    fan.active.delete(client);
    for (const other of clients) if (other.data.subs.has(sessionId)) return;
    fan.idleAt = Date.now();
    dropIdleFans();
  }

  /** Stops following terminals nobody has watched for a while, and the longest unwatched beyond a number. */
  function dropIdleFans(): void {
    const now = Date.now();
    const idle = [...fans].filter(([, fan]) => fan.idleAt !== null).sort((a, b) => b[1].idleAt! - a[1].idleAt!);
    idle.forEach(([sessionId, fan], index) => {
      if (index < idleFansMax && now - fan.idleAt! < idleFanKeepMs) return;
      fans.delete(sessionId);
      daemon.request({ op: "unsubscribe", session: sessionId });
    });
  }
  const idleFanTimer = setInterval(dropIdleFans, 30_000);

  // How late a short timer fires is how long the server was held by other work: the longest in
  // this window of two seconds and in the one before, for a page asking where a key's time went.
  let held = 0;
  let heldBefore = 0;
  let heldTicks = 0;
  let heldTickAt = performance.now();
  /** How long the server has been held right now, as far as its timer shows. */
  const overdue = () => Math.max(0, performance.now() - heldTickAt - HELD_TICK_MS);
  const heldTimer = setInterval(() => {
    const now = performance.now();
    held = Math.max(held, now - heldTickAt - HELD_TICK_MS);
    heldTickAt = now;
    if (++heldTicks % (2000 / HELD_TICK_MS) === 0) {
      heldBefore = held;
      held = 0;
    }
  }, HELD_TICK_MS);

  function onClientMessage(client: Client, message: ClientMessage): void {
    switch (message.t) {
      case "sub":
        subscribe(
          client,
          String(message.session),
          typeof message.from === "number" ? message.from : undefined,
          typeof message.gen === "number" ? message.gen : undefined,
        );
        return;
      case "unsub":
        unsubscribe(client, String(message.session));
        return;
      case "task-session":
        try {
          control.updateTask(String(message.tab), String(message.task), { session: String(message.session) }, undefined);
        } catch (error) {
          if (!(error instanceof BoardError)) throw error;
          sendJson(client, { t: "error", message: `the task was not changed: ${error.message}` });
        }
        return;
      case "alarm-off":
        if (sessions.has(String(message.session))) {
          meta.setAlarm(String(message.session), undefined);
          broadcastSession(String(message.session));
        }
        return;
      case "input":
        if (typeof message.data !== "string") return;
        typedAt.set(String(message.session), Date.now());
        daemon.request({
          op: "input",
          session: String(message.session),
          data: message.data,
          binary: message.binary === true,
        });
        return;
      case "ping": {
        // By way of the daemon, as a key goes: the page shows how long that took, and where. The
        // server's own part is what its timer is overdue when the ping, and the answer, get their turn.
        const n = Number(message.n);
        const waited = overdue();
        const started = performance.now();
        const answer = () => {
          if (!clients.has(client)) return;
          const late = overdue();
          const tenth = (value: number) => Math.round(value * 10) / 10;
          sendJson(client, {
            t: "pong",
            n,
            daemon: tenth(Math.max(0, performance.now() - started - late)),
            waited: tenth(waited + late),
            held: tenth(Math.max(held, heldBefore, waited, late)),
          });
        };
        if (daemon.connected) daemon.request({ op: "list" }, answer);
        else answer();
        return;
      }
      case "focus":
        daemon.request({
          op: "focus",
          session: String(message.session),
          client: client.data.id,
          focused: message.focused === true,
        });
        return;
      case "create": {
        const tab = typeof message.tab === "string" && meta.hasTab(message.tab) ? message.tab : undefined;
        let cwd = typeof message.cwd === "string" ? message.cwd : undefined;
        const source = typeof message.cwdOf === "string" ? sessions.get(message.cwdOf) : undefined;
        if (!cwd && source && !source.exited) cwd = processCwd(source.pid) ?? undefined;
        daemon.request(
          {
            op: "create",
            cols: Number(message.cols),
            rows: Number(message.rows),
            cwd,
            cmd: typeof message.cmd === "string" ? message.cmd : undefined,
            tag: tab,
          },
          (response) => {
            if (!response.ok) {
              sendJson(client, { t: "error", message: response.error });
              return;
            }
            // Daemons older than the tab tag don't echo it; place the session here instead.
            const id = (response.result as SessionInfo).id;
            if (tab && meta.tabOf(id) !== tab && meta.setSessionTab(id, tab, sessions.keys())) broadcastSession(id);
          },
        );
        return;
      }
      case "close":
        daemon.request({ op: "close", session: String(message.session) });
        return;
      case "resize": {
        const id = String(message.session);
        if (!sessions.has(id)) return;
        if (!daemonFeatures.has("resize")) {
          sendJson(client, {
            t: "error",
            message:
              "This daemon predates resizing. To resize terminals, restart it: `spectraweaver down --all` " +
              "(every session ends), then `spectraweaver up`.",
          });
          return;
        }
        daemon.request(
          { op: "resize", session: id, cols: Number(message.cols), rows: Number(message.rows) },
          (response) => {
            if (!response.ok) sendJson(client, { t: "error", message: response.error });
          },
        );
        return;
      }
      case "banner": {
        const id = String(message.session);
        if (!sessions.has(id)) return;
        meta.setBanner(id, String(message.banner ?? "").slice(0, 200));
        broadcastSession(id);
        return;
      }
      case "session-move": {
        const id = String(message.session);
        if (sessions.has(id) && meta.setSessionTab(id, String(message.tab), sessions.keys())) broadcastSession(id);
        return;
      }
      case "session-frame": {
        const id = String(message.session);
        if (sessions.has(id) && meta.setSessionFrame(id, message.frame)) broadcastSession(id);
        return;
      }
      case "session-hidden": {
        const id = String(message.session);
        if (!sessions.has(id)) return;
        // A window is put away only where the board brings it back.
        if (message.hidden === true && !meta.board(meta.tabOf(id))) return;
        meta.setHidden(id, message.hidden === true);
        broadcastSession(id);
        return;
      }
      case "board-window":
        if (meta.setBoardWindow(String(message.tab), { open: message.open, frame: message.frame, direction: message.direction })) {
          broadcastTabs();
        }
        return;
      case "tab-create":
        if (
          meta.createTab({
            id: String(message.id),
            name: String(message.name ?? ""),
            color: String(message.color ?? ""),
            grid: String(message.grid ?? ""),
          })
        ) {
          broadcastTabs();
        }
        return;
      case "tab-update":
        if (
          meta.updateTab(String(message.id), {
            name: typeof message.name === "string" ? message.name : undefined,
            color: typeof message.color === "string" ? message.color : undefined,
            grid: typeof message.grid === "string" ? message.grid : undefined,
          })
        ) {
          broadcastTabs();
        }
        return;
      case "tab-delete": {
        const moved = meta.deleteTab(String(message.id), sessions.keys());
        if (!moved) {
          sendJson(client, { t: "error", message: "The last tab cannot be deleted." });
          return;
        }
        broadcastTabs();
        for (const id of moved) broadcastSession(id);
        return;
      }
      case "tab-move":
        if (meta.moveTab(String(message.id), Number(message.index))) broadcastTabs();
        return;
      case "restore":
        if (Array.isArray(message.ids)) for (const id of message.ids) restore(client, String(id));
        return;
      case "forget":
        if (!Array.isArray(message.ids)) return;
        for (const id of message.ids) if (meta.isLost(String(id)) && !restoring.has(String(id))) meta.forget(String(id));
        broadcastLost();
        return;
      case "conversations":
        sendJson(client, { t: "conversations", conversations: recentConversations(), flags: meta.agentFlags() });
        return;
    }
  }

  // ---- terminals lost when their daemon stopped -------------------------------------------

  /** Lost terminals being restored, so a second click does not restore them twice. */
  const restoring = new Set<string>();

  function lostViews(): LostSession[] {
    return meta.lostIds().flatMap((id) => {
      const revival = meta.revival(id);
      if (!revival || restoring.has(id)) return [];
      const lost: LostSession = {
        id,
        tab: meta.tabOf(id),
        color: meta.colorOf(id, []),
        banner: meta.banner(id),
        frame: meta.frameOf(id),
        cwd: revival.cwd,
        cols: revival.cols,
        rows: revival.rows,
      };
      const agent = revival.agent && agentNamed(revival.agent.name);
      if (revival.agent && agent) {
        const id = revival.agent.conversation ?? null;
        const file = id ? conversations.find(agent.name, id) : undefined;
        lost.agent = {
          name: agent.name,
          command: resumeCommand(agent, id, flagsForModel(revival.agent.flags, revival.agent.model)),
          conversation: file ? conversations.label(file) : undefined,
        };
      }
      return [lost];
    });
  }

  /**
   * A new terminal for a lost one: same tab, window, size and directory (home if it is gone),
   * resuming the agent that ran in it on the same conversation.
   */
  function restore(client: Client, lostId: string): void {
    const revival = meta.revival(lostId);
    if (!meta.isLost(lostId) || !revival || restoring.has(lostId)) return;
    if (!daemon.connected) {
      sendJson(client, { t: "error", message: "The daemon is not running. Start it with `spectraweaver up`." });
      return;
    }
    const agent = revival.agent && agentNamed(revival.agent.name);
    const cmd = revival.agent && agent ? resumeCommand(agent, revival.agent.conversation ?? null, flagsForModel(revival.agent.flags, revival.agent.model)) : undefined;
    restoring.add(lostId);
    broadcastLost();
    daemon.request(
      {
        op: "create",
        cols: revival.cols,
        rows: revival.rows,
        cwd: isDirectory(revival.cwd) ? revival.cwd : undefined,
        cmd,
        tag: `${RESTORE_TAG}${lostId}`,
      },
      (response) => {
        restoring.delete(lostId);
        if (!response.ok) {
          sendJson(client, { t: "error", message: `Restoring a terminal failed: ${response.error}` });
        } else if (meta.isLost(lostId)) {
          // Daemons older than the tag don't echo it.
          const id = (response.result as SessionInfo).id;
          adoptLost(id, lostId);
          broadcastSession(id);
        }
        broadcastLost();
      },
    );
  }

  /** Gives a new terminal a lost one's place; the caller sends the terminal to browsers. */
  function adoptLost(sessionId: string, lostId: string): void {
    if (meta.isLost(lostId) && meta.adopt(sessionId, lostId)) broadcastTabs();
  }

  /** Conversations from the last two weeks that no terminal, live or lost, is on. */
  function recentConversations() {
    conversations.refresh();
    const taken = new Set<string>();
    for (const id of [...sessions.keys(), ...meta.lostIds()]) {
      const conversation = meta.revival(id)?.agent?.conversation;
      if (conversation) taken.add(conversation);
    }
    return conversations
      .recent(Date.now() - RECENT_CONVERSATIONS_MS, RECENT_CONVERSATIONS_MAX + taken.size)
      .filter((found) => !taken.has(found.id))
      .slice(0, RECENT_CONVERSATIONS_MAX)
      .map((found) => ({
        agent: found.agent,
        id: found.id,
        cwd: found.cwd,
        label: found.label,
        updatedAt: Math.round(found.mtimeMs),
        command: agentNamed(found.agent)!.resume(found.id),
      }));
  }

  /** Terminals whose agent was missing at the last note (see noteRevivals). */
  const agentMissing = new Set<string>();

  /** Notes, for every running terminal, what would bring it back after a restart. */
  function noteRevivals(): void {
    if (!daemon.connected) return;
    const claimed = new Set<string>();
    const live = [...sessions.values()].filter((session) => !session.exited);
    // Conversations already found are kept first, so a guess for another terminal cannot take them.
    for (const session of live) {
      const conversation = meta.revival(session.id)?.agent?.conversation;
      if (conversation) claimed.add(conversation);
    }
    for (const session of live) {
      const previous = meta.revival(session.id);
      const own = previous?.agent?.conversation;
      if (own) claimed.delete(own);
      try {
        // Where the agent's own files do not say which conversation it is on, its hooks may: before
        // the newest file in its directory is taken, which is another agent's as easily.
        const revival = observe(session, previous, claimed, revivalDeps, hooks.get(session.id)?.conversation);
        // An agent dies a moment before its shell when the machine or the daemon goes down; a
        // note taken then must not forget it. Only a second note in a row without it drops it.
        if (previous?.agent && !revival.agent && !agentMissing.has(session.id)) {
          agentMissing.add(session.id);
          if (own) claimed.add(own);
          continue;
        }
        agentMissing.delete(session.id);
        // The model it answers with now, for the day it is restored: unknown after a /model no
        // reply has followed, and then the last one noted for this process stays.
        if (revival.agent) {
          const status = statuses.get(session.id);
          const model = status?.model && !status.modelChanged ? status.model : previous?.agent?.pid === revival.agent.pid ? previous.agent.model : undefined;
          if (model) revival.agent.model = model;
        }
        meta.setRevival(session.id, revival);
        if (revival.agent) {
          if (revival.agent.conversation) claimed.add(revival.agent.conversation);
          meta.setAgentFlags(revival.agent.name, revival.agent.flags.map(shellQuote).join(" "));
        }
      } catch (error) {
        log(`noting how to restore ${session.id} failed: ${(error as Error).message}`);
        if (own) claimed.add(own);
      }
    }
  }
  const revivalTimer = setInterval(noteRevivals, options.revivalEveryMs ?? REVIVAL_EVERY_MS);

  // ---- what the agents are doing ----------------------------------------------------------

  // ---- alarms -------------------------------------------------------------------------------

  /** When a browser last typed into each terminal: an alarm does not type into a line being written. */
  const typedAt = new Map<string, number>();

  /** Types its reminder into every terminal whose agent has sat idle for its alarm's time. */
  function ringAlarms(): void {
    if (!daemon.connected) return;
    const now = Date.now();
    for (const id of meta.alarmed()) {
      const session = sessions.get(id);
      const alarm = meta.alarmOf(id);
      if (!session || session.exited || !alarm) continue;
      const due = alarmDue(alarm, statuses.get(id));
      if (due === undefined || now < due) continue;
      if (now - (typedAt.get(id) ?? 0) < ALARM_AFTER_TYPING_MS) continue;
      // A lead whose board is finished has nothing to patrol: its alarm rests until a task is not done.
      const board = meta.board(meta.tabOf(id));
      if (board?.lead === id && boardAtRest(board)) continue;
      meta.setAlarm(id, { ...alarm, firedAt: now });
      daemon.request({ op: "input", session: id, data: alarmLine(alarm) });
      // Apart from the text, so the agent takes the Enter as a key press and not as part of a paste.
      setTimeout(() => daemon.request({ op: "input", session: id, data: "\r" }), 200);
      broadcastSession(id);
    }
  }
  const alarmTimer = setInterval(ringAlarms, options.alarmEveryMs ?? 5000);

  let notingStatuses = false;

  /** Looks at what every terminal's agent is doing; terminals whose status changed are sent again. */
  async function noteStatuses(): Promise<void> {
    if (notingStatuses || !daemon.connected) return;
    notingStatuses = true;
    try {
      const canRead = daemonFeatures.has("text");
      let unnoted = false;
      const live = [...sessions.values()].filter((session) => !session.exited);
      await Promise.all(
        live.map(async (session) => {
          const running = foregroundProcess(session.pid);
          const agent = running && !running.isShell ? detectAgent(running.argv) : null;
          let status: AgentStatus | undefined;
          if (running && agent) {
            const revival = meta.revival(session.id)?.agent;
            // A conversation noted for this very process; a new agent waits for the next note.
            const conversation = revival?.pid === running.pid ? revival.conversation : undefined;
            if (revival?.pid !== running.pid) unnoted = true;
            // Given up on after a while: one request the daemon never answers would otherwise
            // leave this look unfinished, and no status would change again.
            const screen = canRead
              ? await answeredWithin(daemon.call<ScreenText>({ op: "text", session: session.id, lines: STATUS_SCREEN_ROWS }), STATUS_SCREEN_WAIT_MS)
              : null;
            status = statusReader.status(agent, running.pid, conversation, screen, Date.now(), hooks.get(session.id));
          } else if (running?.isShell) {
            hooks.delete(session.id); // its shell is at the prompt: what an agent said through its hooks is over
          }
          // It may have gone, or exited (which clears its status), while the screen was read.
          if (!sessions.has(session.id) || sessions.get(session.id)!.exited) return;
          const previous = statuses.get(session.id);
          // How long it has been working, idle or stopped: from when the agent recorded it (which a
          // restart of this server does not lose), else from the first look that saw it so.
          if (status && status.since === undefined) {
            status.since = previous?.activity === status.activity ? previous.since : Date.now();
            status.sinceSeen = true;
          }
          const atPrompt = running ? running.isShell : undefined;
          const promptChanged = prompts.get(session.id) !== atPrompt;
          if (!promptChanged && JSON.stringify(status) === JSON.stringify(previous)) return;
          if (status) statuses.set(session.id, status);
          else statuses.delete(session.id);
          if (atPrompt === undefined) prompts.delete(session.id);
          else prompts.set(session.id, atPrompt);
          broadcastSession(session.id);
        }),
      );
      // An agent started since the last note: find its conversation now rather than in a few seconds.
      if (unnoted) noteRevivals();
    } catch (error) {
      log(`looking at the agents failed: ${(error as Error).message}`);
    } finally {
      notingStatuses = false;
    }
  }
  const statusTimer = setInterval(() => void noteStatuses(), options.statusEveryMs ?? STATUS_EVERY_MS);

  // ---- the command line's interface ------------------------------------------------------

  /** A tab by id or by name, whatever its case. */
  /**
   * What whoever set a board should know of its lead, when that is another terminal: the lead
   * stays (a worker that set the board once became its lead unasked, and every open question
   * changed hands), or it is gone and nobody keeps the board.
   */
  function leadNotes(board: Board, setter: string | undefined): string[] {
    const lead = board.lead;
    if (!lead || lead === setter) return [];
    const take = setter ? "; `spectraweaver board lead --take` makes this terminal its lead" : "";
    if (sessions.has(lead)) return setter ? [`the board's lead stays terminal ${lead}${take}`] : [];
    if (meta.isLost(lead)) return [`the board's lead (terminal ${lead}) was lost when the daemon stopped: Restore in the browser brings it back`];
    return [`the board's lead (terminal ${lead}) is closed${take}`];
  }

  function findTab(nameOrId: string): TabView | undefined {
    // Cleaned as a stored name is, so a long name finds the tab it made.
    const name = cleanName(nameOrId);
    const tabs = meta.tabs();
    return tabs.find((tab) => tab.id === name) ?? tabs.find((tab) => tab.name.toLowerCase() === name.toLowerCase());
  }

  /** A tab by id or name; a name no tab has makes a new tab. */
  function tabFor(nameOrId: string): string {
    const name = cleanName(nameOrId);
    const tabs = meta.tabs();
    const found = findTab(name);
    if (found) return found.id;
    // Not red, which marks a terminal that needs someone, nor grey: a colour no tab has yet, if one is left.
    const colors = TAB_COLORS.filter((candidate) => candidate !== "#f14c4c" && candidate !== "#8b8b8b");
    const used = new Set(tabs.map((tab) => tab.color));
    const color = colors.find((candidate) => !used.has(candidate)) ?? colors[tabs.length % colors.length]!;
    let id: string;
    do id = randomBytes(4).toString("hex");
    while (meta.hasTab(id));
    meta.createTab({ id, name, color, grid: "2x2" });
    broadcastTabs();
    return id;
  }

  const control: Control = {
    sessions: () => [...sessions.values()].sort((a, b) => a.createdAt - b.createdAt).map(view),
    tabs: () => meta.tabs(),
    create: (request: CreateRequest) =>
      new Promise((resolve, reject) => {
        if (!daemon.connected) {
          reject(new Error("the daemon is not running (start it with `spectraweaver up`)"));
          return;
        }
        const tab = request.tab?.trim() ? tabFor(request.tab) : undefined;
        daemon.request(
          { op: "create", cols: request.cols, rows: request.rows, cwd: request.cwd, cmd: request.cmd, tag: tab },
          (response) => {
            if (!response.ok) {
              reject(new Error(response.error));
              return;
            }
            const created = response.result as SessionInfo;
            // Daemons older than the tab tag don't echo it.
            if (tab && meta.tabOf(created.id) !== tab) meta.setSessionTab(created.id, tab, sessions.keys());
            if (request.banner) meta.setBanner(created.id, request.banner.slice(0, 200));
            // A tab with a board shows the board and its lead; the workers start put away, behind their tasks.
            if (tab && meta.board(tab) && !request.show) meta.setHidden(created.id, true);
            broadcastSession(created.id);
            resolve(view(sessions.get(created.id) ?? created));
          },
        );
      }),
    update: (id, patch) => {
      const session = sessions.get(id);
      if (!session) return null;
      if (patch.hidden === true) {
        const tab = patch.tab?.trim() ? findTab(patch.tab) : meta.tabs().find((candidate) => candidate.id === meta.tabOf(id));
        if (!tab?.board) {
          throw new Error(
            `terminal ${id} would be put away in a tab without a board, and only a board brings a window back; ` +
              "a tab gets one with `spectraweaver board set`",
          );
        }
      }
      if (patch.banner !== undefined) meta.setBanner(id, patch.banner.slice(0, 200));
      if (patch.tab?.trim()) meta.setSessionTab(id, tabFor(patch.tab), sessions.keys());
      if (patch.hidden !== undefined) {
        meta.setHidden(id, patch.hidden);
        if (!patch.hidden) raise(id);
      }
      if (patch.alarm !== undefined) meta.setAlarm(id, patch.alarm === null ? undefined : parseAlarm(patch.alarm, Date.now(), options.alarmMinMs));
      broadcastSession(id);
      return view(session);
    },
    hook: (id, event) => {
      if (!sessions.has(id)) return false;
      const next = applyHook(hooks.get(id), event, Date.now());
      if (next) hooks.set(id, next);
      else hooks.delete(id);
      // What a turn's events tell shows at once; a tool call's, many a minute, at the next look.
      if (!["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(event.name)) void noteStatuses();
      return true;
    },
    board: (name) => findTab(name) ?? null,
    setBoard: (name, input, lead, force) => {
      // Checked before the tab is looked up, so a board with mistakes makes no tab.
      const now = Date.now();
      const pusher = lead && sessions.has(lead) ? lead : undefined;
      const current = findTab(name)?.board;
      // The lead is the terminal that first set the board, and stays it whoever sets the board
      // later (a worker, a person in a plain shell) and even once it is closed: whose a question
      // is hangs on it. `board lead` hands it over.
      const board = parseBoard(input, now, current?.lead ?? pusher);
      // A file older than the board would undo what was changed since: refused, unless told to.
      const undone = current && !force ? wouldUndo(board, current, (input as { version?: unknown } | null)?.version) : [];
      if (undone.length > 0) {
        throw new BoardError(
          `the board changed since this file was made, and setting it would undo that:\n${undone.map((line) => `  ${line}`).join("\n")}\n` +
            "Run `spectraweaver board show`, make your changes in what it prints, and set that; or change single tasks with " +
            "`board update` and `board rm`. `board set --force` replaces the board anyway.",
        );
      }
      const tab = tabFor(name);
      board.version = nextVersion(current, now);
      stampTasks(board, meta.board(tab), now, pusher);
      if (meta.setBoard(tab, board)) layOutForBoard(tab, board);
      broadcastTabs();
      const warnings = board.tasks.flatMap((task) =>
        task.session && !sessions.has(task.session)
          ? [`task "${task.id}": there is no terminal ${task.session} (\`spectraweaver ls\` lists them)`]
          : [],
      );
      warnings.push(...leadNotes(board, pusher));
      return { tab: meta.tabs().find((candidate) => candidate.id === tab)!, warnings };
    },
    setLead: (name, id) => {
      const tab = findTab(name);
      const current = tab?.board;
      if (!tab || !current) throw new BoardError(`${JSON.stringify(name)} has no board; \`spectraweaver board set\` makes one`);
      if (!sessions.has(id)) throw new BoardError(`there is no terminal ${id} (\`spectraweaver ls\` lists them)`);
      if (meta.tabOf(id) !== tab.id) throw new BoardError(`terminal ${id} is not in tab ${JSON.stringify(tab.name)}: a board's lead is a terminal of its tab`);
      meta.setBoard(tab.id, { ...current, lead: id });
      meta.setHidden(id, false);
      broadcastSession(id);
      broadcastTabs();
      return { tab: meta.tabs().find((candidate) => candidate.id === tab.id)!, warnings: [] };
    },
    updateTask: (name, id, patch, by) => {
      const tab = findTab(name);
      const current = tab?.board;
      if (!tab || !current) throw new BoardError(`${JSON.stringify(name)} has no board; \`spectraweaver board set\` makes one`);
      const tasks: Array<Record<string, unknown>> = current.tasks.map((task) => ({ ...task }));
      let task = tasks.find((candidate) => candidate.id === id);
      const added = !task;
      if (!task) {
        // A mistyped id made a task of its own, marked done and claimed for the worker that
        // mistyped it, and the answer read like any update's. A new task has a title.
        const given = (field: string) => typeof patch[field] === "string" && (patch[field] as string).trim() !== "";
        if (!given("status") || !given("title")) {
          const has = current.tasks.map((candidate) => candidate.id);
          throw new BoardError(
            `there is no task "${id}" on the board (it has ${has.length > 0 ? has.slice(0, 40).join(", ") + (has.length > 40 ? ", …" : "") : "no tasks"}); ` +
              "to add one, give both --title and --status",
          );
        }
        task = { id };
        tasks.push(task);
      }
      for (const field of TASK_FIELDS) {
        if (!(field in patch)) continue;
        const value = patch[field];
        if (value === null || value === "" || (Array.isArray(value) && value.length === 0)) delete task[field];
        else task[field] = value;
      }
      // A terminal, not the lead, that marks a task which names no terminal works on it: leads
      // forget to name the terminal, and the task then opens none and shows no state.
      const marks = typeof patch.status === "string" && ["wip", "done", "blocked"].includes(patch.status.trim().toLowerCase());
      const claimed = by && sessions.has(by) && by !== current.lead && marks && !("session" in patch) && !task.session;
      if (claimed) task.session = by;
      // Checked as a whole, as a pushed board is: a new "after" may close a circle. The board keeps
      // when its lead last pushed it, which says whether the lead keeps up; the task gets its own stamp.
      const board = parseBoard({ title: current.title, tasks }, current.updatedAt, current.lead);
      const now = Date.now();
      board.version = nextVersion(current, now);
      stampTasks(board, current, now, by && sessions.has(by) ? by : undefined);
      meta.setBoard(tab.id, board);
      broadcastTabs();
      const changed = board.tasks.find((candidate) => candidate.id === id);
      const warnings =
        changed?.session && !sessions.has(changed.session)
          ? [`task "${id}": there is no terminal ${changed.session} (\`spectraweaver ls\` lists them)`]
          : [];
      if (claimed) warnings.push(`task "${id}" named no terminal: it names this one now (${by}), which marked it; --session ID says another`);
      return { tab: meta.tabs().find((candidate) => candidate.id === tab.id)!, warnings, ...(added ? { added: true } : {}) };
    },
    removeTask: (name, id) => {
      const tab = findTab(name);
      const current = tab?.board;
      if (!tab || !current) throw new BoardError(`${JSON.stringify(name)} has no board`);
      if (!current.tasks.some((task) => task.id === id)) throw new BoardError(`there is no task "${id}" on the board`);
      const waiting = current.tasks.filter((task) => task.after?.includes(id)).map((task) => task.id);
      if (waiting.length > 0) {
        throw new BoardError(
          `${waiting.join(", ")} wait${waiting.length === 1 ? "s" : ""} for "${id}": say first what ${waiting.length === 1 ? "it waits" : "they wait"} for instead ` +
            `(\`spectraweaver board update ${waiting[0]} --after IDS\`, or --after "" for nothing)`,
        );
      }
      const board = parseBoard({ title: current.title, tasks: current.tasks.filter((task) => task.id !== id) }, current.updatedAt, current.lead);
      board.version = nextVersion(current, Date.now());
      stampTasks(board, current, Date.now(), undefined);
      meta.setBoard(tab.id, board);
      broadcastTabs();
      return { tab: meta.tabs().find((candidate) => candidate.id === tab.id)!, warnings: [] };
    },
    reply: (id) => {
      const session = sessions.get(id);
      if (!session) return null;
      const running = session.exited ? null : foregroundProcess(session.pid);
      const agent = running && !running.isShell ? detectAgent(running.argv) : null;
      const recorded = meta.revival(id)?.agent;
      const name = agent?.name ?? (recorded && agentNamed(recorded.name)?.name);
      if (!name) throw new Error(`no coding agent runs in terminal ${id}, nor has one been seen there`);
      // The conversation noted for this very process; for an agent that has quit, its last one.
      const conversation = recorded && (!agent || recorded.pid === running?.pid) ? recorded.conversation : undefined;
      const found = statusReader.reply(name, agent ? running?.pid : undefined, conversation);
      if (!found) throw new Error(`${name} in terminal ${id} has not replied yet, or its conversation was not found`);
      return { agent: name, ...found };
    },
    clearBoard: (name) => {
      const tab = findTab(name);
      if (!tab) return null;
      if (meta.clearBoard(tab.id)) {
        // Nothing brings a window back without a board: the tab's windows put away come out.
        for (const id of sessions.keys()) {
          if (meta.tabOf(id) !== tab.id || !meta.hiddenOf(id)) continue;
          meta.setHidden(id, false);
          broadcastSession(id);
        }
        broadcastTabs();
      }
      return meta.tabs().find((candidate) => candidate.id === tab.id) ?? null;
    },
  };

  /** The highest window in a tab: its terminals' and its board's. */
  function topOfTab(tab: string): number {
    const frames: Frame[] = [];
    for (const id of sessions.keys()) {
      const frame = meta.tabOf(id) === tab ? meta.frameOf(id) : undefined;
      if (frame) frames.push(frame);
    }
    const board = meta.tabs().find((candidate) => candidate.id === tab)?.boardWindow?.frame;
    if (board) frames.push(board);
    return frames.reduce((top, frame) => Math.max(top, frame.z), 0);
  }

  /** Brings a terminal's window in front of the others in its tab, if it has a place yet. */
  function raise(id: string): void {
    const frame = meta.frameOf(id);
    if (frame) meta.setSessionFrame(id, { ...frame, z: topOfTab(meta.tabOf(id)) + 1 });
  }

  /**
   * A tab's first board: the board takes the left of the tab and the terminal that pushed it the
   * right, in front; the terminals the board assigns tasks to are put away, to come out from their tasks.
   */
  function layOutForBoard(tab: string, board: Board): void {
    const top = topOfTab(tab);
    meta.setBoardWindow(tab, { open: true, frame: { x: 0, y: 0, w: 0.6, h: 1, z: top + 1 } });
    for (const task of board.tasks) {
      if (task.session && task.session !== board.lead && sessions.has(task.session) && meta.tabOf(task.session) === tab) {
        meta.setHidden(task.session, true);
        broadcastSession(task.session);
      }
    }
    if (board.lead && meta.tabOf(board.lead) === tab) {
      meta.setSessionFrame(board.lead, { x: 0.6, y: 0, w: 0.4, h: 1, z: top + 2 });
      meta.setHidden(board.lead, false);
      broadcastSession(board.lead);
    }
  }

  const isAuthed = (request: Request) => {
    const value = readCookie(request, cookie);
    const expected = credentials.cookieValue();
    return value !== null && expected !== null && safeEqual(value, expected);
  };

  const cookieHeader = (request: Request, value: string, maxAge: number) => {
    const secure = request.headers.get("origin")?.startsWith("https:") ? "; Secure" : "";
    return `${cookie}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
  };

  const loggedIn = (request: Request) => {
    const value = credentials.cookieValue();
    if (value === null) {
      log(`sign-in refused: the token file ${options.paths.tokenFile} is missing`);
      return new Response("the server's token file is missing; restart it", { status: 503 });
    }
    return new Response(null, { status: 204, headers: { "Set-Cookie": cookieHeader(request, value, 31_536_000) } });
  };

  // A sign-in or a password: small, and read before anyone is known, so a large body is not read.
  const readJson = async (request: Request) =>
    Number(request.headers.get("content-length") ?? 0) > MAX_JSON_BYTES
      ? {}
      : (((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>);

  const server = Bun.serve({
    hostname: options.host,
    port: options.port,
    development: options.development ?? false,
    routes: {
      "/": indexPage,
      // `uid` lets `spectraweaver up` tell its own server from another user's on the same port.
      // Host-checked like everything else, so a page on a rebound DNS name cannot read who runs it.
      "/api/health": (request) =>
        guard.check(request, false)
          ? Response.json({ ok: true, version: VERSION, build: BUILD, uid: process.getuid?.() ?? null, pid: process.pid })
          : new Response("forbidden", { status: 403 }),
      "/api/login-info": (request) =>
        guard.check(request, false)
          ? Response.json({ ...owner, passwordSet: credentials.passwordHash() !== null })
          : new Response("forbidden", { status: 403 }),
      "/api/me": (request) =>
        isAuthed(request) ? Response.json({ ok: true }) : new Response("unauthorized", { status: 401 }),
      "/api/login": {
        POST: async (request) => {
          if (!guard.check(request, true)) return new Response("forbidden", { status: 403 });
          const body = await readJson(request);
          if (typeof body.password === "string") {
            const wait = throttle.retryAfterMs();
            if (wait > 0) {
              return new Response("too many attempts", {
                status: 429,
                headers: { "Retry-After": String(Math.ceil(wait / 1000)) },
              });
            }
            // Counted before it is checked: guesses sent at once must not all pass the lock while
            // the first ones are still being verified.
            throttle.failed();
            if (!(await credentials.verifyPassword(body.password))) return new Response("unauthorized", { status: 401 });
            throttle.succeeded();
            return loggedIn(request);
          }
          const token = credentials.token();
          if (token !== null && typeof body.token === "string" && safeEqual(body.token, token)) {
            return loggedIn(request);
          }
          await Bun.sleep(250);
          return new Response("unauthorized", { status: 401 });
        },
      },
      "/api/password": {
        POST: async (request) => {
          if (!guard.check(request, true)) return new Response("forbidden", { status: 403 });
          if (!isAuthed(request)) return new Response("unauthorized", { status: 401 });
          const body = await readJson(request);
          const password = typeof body.password === "string" ? body.password : "";
          const problem = validatePassword(password);
          if (problem) return new Response(problem, { status: 400 });
          await setPassword(options.paths.passwordFile, password);
          // Every other browser's cookie is now invalid; drop their sockets so they notice.
          for (const client of clients) client.close(4001, "password changed");
          return loggedIn(request);
        },
      },
      "/api/logout": {
        POST: (request) => {
          if (!guard.check(request, true)) return new Response("forbidden", { status: 403 });
          return new Response(null, { status: 204, headers: { "Set-Cookie": cookieHeader(request, "", 0) } });
        },
      },
      // A file dropped on a terminal or pasted into it: the body is the file, its name (URI-encoded)
      // in X-File-Name. Answers the path it was written to, which the browser types in.
      "/api/upload": {
        POST: async (request) => {
          if (!guard.check(request, true)) return new Response("forbidden", { status: 403 });
          if (!isAuthed(request)) return new Response("unauthorized", { status: 401 });
          // Read before it is judged: a reply sent while the browser is still sending can leave the
          // connection hanging. maxRequestBodySize bounds what is read.
          const bytes = new Uint8Array(await request.arrayBuffer());
          if (bytes.length === 0) return new Response("the file is empty", { status: 400 });
          if (bytes.length > MAX_UPLOAD_BYTES) return new Response(`files up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`, { status: 413 });
          let name = "";
          try {
            name = decodeURIComponent(request.headers.get("x-file-name") ?? "");
          } catch {
            // a name that is not valid URI encoding: none
          }
          try {
            const path = saveUpload(options.uploadDir ?? uploadDir(), bytes, name, request.headers.get("content-type") ?? "");
            return Response.json({ path });
          } catch (error) {
            log(`upload failed: ${(error as Error).message}`);
            return new Response((error as Error).message, { status: 500 });
          }
        },
      },
      ...controlRoutes(control, () => credentials.token(), (request) => guard.check(request, false)),
      "/ws": (request, srv) => {
        if (!guard.check(request, true)) return new Response("forbidden", { status: 403 });
        if (!isAuthed(request)) return new Response("unauthorized", { status: 401 });
        const data: ClientData = { id: randomBytes(4).toString("hex"), subs: new Set() };
        if (srv.upgrade(request, { data })) return undefined;
        return new Response("expected a WebSocket upgrade", { status: 400 });
      },
    },
    fetch: () => new Response("not found", { status: 404 }),
    // Bodies are small JSON (a sign-in, a board of at most 500 tasks), or an upload.
    maxRequestBodySize: MAX_UPLOAD_BYTES + 64 * 1024,
    websocket: {
      data: {} as ClientData,
      backpressureLimit: MAX_CLIENT_BACKLOG,
      closeOnBackpressureLimit: true,
      open(client) {
        clients.add(client);
        sendJson(client, { t: "hello", version: VERSION });
        sendJson(client, { t: "daemon", up: daemon.connected, features: [...daemonFeatures] });
        sendJson(client, { t: "tabs", tabs: meta.tabs() });
        sendJson(client, { t: "sessions", sessions: [...sessions.values()].map(view) });
        sendJson(client, { t: "lost", sessions: lostViews() });
      },
      message(client, raw) {
        if (typeof raw !== "string") return;
        let message: ClientMessage;
        try {
          message = JSON.parse(raw) as ClientMessage;
        } catch {
          return;
        }
        if (typeof message !== "object" || message === null) return;
        // A message that trips over something must not take the server, and every terminal's view, down.
        try {
          onClientMessage(client, message);
        } catch (error) {
          log(`a browser's ${String(message.t).slice(0, 40)} message failed: ${(error as Error).message}`);
        }
      },
      close(client) {
        clients.delete(client);
        for (const id of [...client.data.subs]) unsubscribe(client, id);
      },
    },
  });

  daemon.start();
  const port = server.port ?? options.port;
  log(`listening on http://${options.host}:${port}`);

  return {
    port,
    get token() {
      return credentials.token();
    },
    async stop() {
      clearInterval(revivalTimer);
      clearInterval(statusTimer);
      clearInterval(idleFanTimer);
      clearInterval(heldTimer);
      clearInterval(alarmTimer);
      daemon.stop();
      await server.stop(true);
      meta.flush();
    },
  };
}
