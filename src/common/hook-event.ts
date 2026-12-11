// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// What an agent's hook tells the server (DESIGN.md §8.3). Claude Code and Codex run a command at
// points of their own choosing (a turn begins, a tool call is about to run, it asks for approval,
// the turn ends) and hand it JSON; `spectraweaver hook` passes on the few fields the server acts
// on, and nothing else: no prompt, no reply, no tool output, a command only by its first words.

export type HookAgent = "claude" | "codex";

/** The events the server acts on; anything else an agent sends is dropped by the command. */
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "PostModelSwitch",
  "SessionEnd",
] as const;
export type HookName = (typeof HOOK_EVENTS)[number];

export interface HookEvent {
  agent: HookAgent;
  name: HookName;
  /** The conversation, as the agent names it (`session_id`). */
  conversation?: string;
  /** The model, where the event says (Codex: every event; Claude Code: a start, a switch). */
  model?: string;
  /** The tool a call is of, with its id where the agent gives one, and what it runs in a few words. */
  tool?: { id?: string; name: string; what?: string };
  /** StopFailure: the kind of error (`rate_limit`, `billing_error`, `server_error`, …), and the error as the agent words it. */
  error?: string;
  message?: string;
  /** Stop: the shells the agent started that still run in the background. */
  shells?: number;
  /** A tool call made inside a subagent: it is work, but not the main conversation's own call. */
  subagent?: true;
}

const WHAT_MAX = 200;
const MESSAGE_MAX = 300;

function words(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = value.replace(/\s+/g, " ").trim();
  if (!flat) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * What a tool call runs, in a few words: a command, a file, a pattern, with what the agent says
 * it is for in front ("Run the tests · bun test"). Tool inputs differ by tool and by agent; the
 * fields looked for are the ones that name what is touched.
 */
function toolWhat(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return words(input, WHAT_MAX);
  const fields = input as Record<string, unknown>;
  const command = Array.isArray(fields.command) ? fields.command.join(" ") : fields.command;
  const what = words(command ?? fields.cmd ?? fields.file_path ?? fields.path ?? fields.pattern ?? fields.url ?? fields.query, WHAT_MAX);
  const why = words(fields.description, 80);
  return why && what ? `${why} · ${what}`.slice(0, WHAT_MAX) : (what ?? why);
}

const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The conversation an event is of, as its file is named: both agents name the file after it
 * (`<id>.jsonl`, `rollout-<time>-<id>.jsonl`) and hand the hook its path, and that id is the one
 * the conversation is resumed by and its file found by. The `session_id` they also give is the
 * same for Claude Code; where there is no path, it stands in.
 */
function conversationOf(fields: Record<string, unknown>): string | undefined {
  const path = typeof fields.transcript_path === "string" ? fields.transcript_path : "";
  const named = path.slice(path.lastIndexOf("/") + 1).match(UUIDS)?.at(-1);
  if (named) return named.toLowerCase();
  const said = typeof fields.session_id === "string" ? fields.session_id.trim() : "";
  return said ? said.slice(0, 200).toLowerCase() : undefined;
}

/** The event to send for what an agent handed its hook; null for an event the server has no use for. */
export function hookEvent(agent: HookAgent, payload: unknown): HookEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const fields = payload as Record<string, unknown>;
  const name = fields.hook_event_name;
  if (typeof name !== "string" || !(HOOK_EVENTS as readonly string[]).includes(name)) return null;
  const event: HookEvent = { agent, name: name as HookName };
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const conversation = conversationOf(fields);
  if (conversation) event.conversation = conversation;
  // A switch names the model it went to; other events, the one in use.
  const model = text(name === "PostModelSwitch" ? fields.to_model : fields.model);
  if (model) event.model = model.slice(0, 100);
  if (typeof fields.tool_name === "string" && fields.tool_name) {
    event.tool = { name: fields.tool_name.slice(0, 80) };
    const id = text(fields.tool_use_id);
    if (id) event.tool.id = id.slice(0, 100);
    const what = toolWhat(fields.tool_input);
    if (what) event.tool.what = what;
  }
  if (name === "StopFailure") {
    const error = text(fields.error);
    if (error) event.error = error.slice(0, 60);
    // Its last message is the error's own words there ("You've hit your 5-hour limit · resets 10:30pm"), not a reply.
    const message = words(fields.last_assistant_message, MESSAGE_MAX) ?? words(fields.error_details, MESSAGE_MAX);
    if (message) event.message = message;
  }
  if (name === "Stop" && Array.isArray(fields.background_tasks)) {
    event.shells = fields.background_tasks.filter((task) => {
      const one = task as Record<string, unknown> | null;
      return one?.type === "shell" && one.status === "running";
    }).length;
  }
  if (text(fields.agent_id)) event.subagent = true;
  return event;
}

/** An event as the server was sent it, checked: null for anything that is not one. */
export function parseHookEvent(input: unknown): HookEvent | null {
  if (typeof input !== "object" || input === null) return null;
  const fields = input as Record<string, unknown>;
  if (fields.agent !== "claude" && fields.agent !== "codex") return null;
  if (typeof fields.name !== "string" || !(HOOK_EVENTS as readonly string[]).includes(fields.name)) return null;
  const event: HookEvent = { agent: fields.agent, name: fields.name as HookName };
  const text = (value: unknown, max: number) => (typeof value === "string" && value ? value.slice(0, max) : undefined);
  const conversation = text(fields.conversation, 200);
  if (conversation) event.conversation = conversation;
  const model = text(fields.model, 100);
  if (model) event.model = model;
  const tool = fields.tool as Record<string, unknown> | null | undefined;
  const toolName = typeof tool === "object" && tool !== null ? text(tool.name, 80) : undefined;
  if (toolName) {
    event.tool = { name: toolName };
    const id = text(tool!.id, 100);
    if (id) event.tool.id = id;
    const what = text(tool!.what, WHAT_MAX);
    if (what) event.tool.what = what;
  }
  const error = text(fields.error, 60);
  if (error) event.error = error;
  const message = text(fields.message, MESSAGE_MAX);
  if (message) event.message = message;
  if (typeof fields.shells === "number" && Number.isInteger(fields.shells) && fields.shells >= 0) event.shells = Math.min(fields.shells, 999);
  if (fields.subagent === true) event.subagent = true;
  return event;
}
