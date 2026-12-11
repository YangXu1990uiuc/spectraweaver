// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// What a terminal's agent has said of itself through its hooks (DESIGN.md §8.3): where its turn
// stands, the tool calls it is in, an approval it asked for, its model. Events as they happen,
// from the agent's own program, with nothing read off a screen; kept in memory per terminal and
// built up again from the next events after the server restarts. `status.ts` puts it together
// with the agents' files.

import type { HookAgent, HookEvent } from "../common/hook-event.ts";

export interface HookTool {
  name: string;
  since: number;
  what?: string;
  subagent?: true;
}

export interface HookState {
  agent: HookAgent;
  /** When its last event came (ms since the epoch). */
  at: number;
  /** The conversation the events are of: those of another are another agent's, and start anew. */
  conversation?: string;
  /** Where the turn stands: begun, over, or ended by an error (with its kind and the agent's words). */
  turn?: { activity: "working" | "idle" | "stopped"; since: number; error?: string; message?: string };
  /** An approval it asked for, with no event since: whether its prompt is still up, only the screen says. */
  asked?: { at: number; tool: string; what?: string };
  /** The tool calls begun and not yet over, by their id (by name, for one given none). */
  tools: Map<string, HookTool>;
  /** When a tool call last ended. */
  toolAt?: number;
  model?: string;
  /** The shells it left running in the background when its last turn ended. */
  shells?: number;
}

/** The state after an event; undefined once the agent's session has ended. */
export function applyHook(state: HookState | undefined, event: HookEvent, now: number): HookState | undefined {
  if (event.name === "SessionEnd") return undefined;
  const same = state !== undefined && state.agent === event.agent && (!event.conversation || !state.conversation || state.conversation === event.conversation);
  // A start, or events of a conversation not seen yet: nothing known of the one before holds.
  const next: HookState = same && event.name !== "SessionStart" ? { ...state, tools: new Map(state.tools) } : { agent: event.agent, at: now, tools: new Map() };
  next.at = now;
  if (event.conversation) next.conversation = event.conversation;
  if (event.model) next.model = event.model;
  const key = event.tool ? (event.tool.id ?? event.tool.name) : "";
  switch (event.name) {
    case "UserPromptSubmit":
      next.turn = { activity: "working", since: now };
      next.tools.clear();
      delete next.asked;
      delete next.shells;
      break;
    case "PreToolUse":
      if (event.tool) next.tools.set(key, { name: event.tool.name, since: now, ...(event.tool.what ? { what: event.tool.what } : {}), ...(event.subagent ? { subagent: true as const } : {}) });
      // A tool call is a turn at work, whether or not its beginning was seen (the server may have started since).
      if (next.turn?.activity !== "working") next.turn = { activity: "working", since: now };
      break;
    case "PermissionRequest":
      if (event.tool) next.asked = { at: now, tool: event.tool.name, ...(event.tool.what ? { what: event.tool.what } : {}) };
      break;
    case "PostToolUse":
    case "PostToolUseFailure":
      next.tools.delete(key);
      next.toolAt = now;
      delete next.asked;
      break;
    case "Stop":
      next.turn = { activity: "idle", since: now };
      next.tools.clear();
      delete next.asked;
      if (event.shells !== undefined) next.shells = event.shells;
      break;
    case "StopFailure":
      next.turn = { activity: "stopped", since: now, ...(event.error ? { error: event.error } : {}), ...(event.message ? { message: event.message } : {}) };
      next.tools.clear();
      delete next.asked;
      break;
  }
  return next;
}

/** The tool call of the main conversation begun longest ago and not over; one of a subagent's if there is no other. */
export function runningTool(state: HookState): HookTool | undefined {
  let found: HookTool | undefined;
  for (const tool of state.tools.values()) {
    const better = !found || (found.subagent && !tool.subagent) || (found.subagent === tool.subagent && tool.since < found.since);
    if (better) found = tool;
  }
  return found;
}
