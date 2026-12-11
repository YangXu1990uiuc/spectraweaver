// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// The agents' hooks (DESIGN.md §8.3). `spectraweaver hook claude|codex` is what an agent runs at
// its events: it passes the event on to the server, for the terminal it runs in, and says nothing.
// `spectraweaver hooks install` writes the entries that make the agents run it into their own
// configuration, which only the person does: it changes how every session of theirs starts.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fail, parseFlags } from "./cli-args.ts";
import { serverCall } from "./client.ts";
import { writeFileAtomic } from "./common/files.ts";
import { type HookAgent, type HookName, hookEvent } from "./common/hook-event.ts";
import { resolvePaths } from "./common/paths.ts";
import { shellQuote } from "./server/agents.ts";
import { agentDirs } from "./server/conversations.ts";

/** An agent's input is small; one that is not is not read to its end. */
const STDIN_MAX = 8 * 1024 * 1024;
/** A hook must not hold its agent up: the server is on this machine, and answers at once or not at all. */
const SEND_TIMEOUT_MS = 1500;

/**
 * `spectraweaver hook AGENT`: run by the agent, with the event as JSON on standard input. Outside
 * a SpectraWeaver terminal, with no server, or given anything it does not know, it does nothing.
 * It never prints (an agent reads a hook's output as an answer) and never fails.
 */
export async function cmdHook(args: string[]): Promise<void> {
  try {
    const agent = args[0];
    const id = process.env.SPECTRAWEAVER_SESSION_ID;
    if ((agent !== "claude" && agent !== "codex") || !id) return;
    const input = await Bun.stdin.text();
    if (input.length > STDIN_MAX) return;
    const event = hookEvent(agent, JSON.parse(input));
    if (!event) return;
    await serverCall(resolvePaths(), "POST", `/api/v1/sessions/${encodeURIComponent(id)}/hook`, { event }, SEND_TIMEOUT_MS);
  } catch {
    // The server is down, older than this command, or the terminal is another instance's: the
    // agent's files still say what it is doing.
  }
}

// ---- installing them ----------------------------------------------------------------------

/** The events each agent is asked to run the hook at (those it has, of HOOK_EVENTS). */
export const AGENT_HOOKS: Record<HookAgent, HookName[]> = {
  claude: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure", "PostModelSwitch", "SessionEnd"],
  codex: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd"],
};

/** What marks an entry as ours, whatever program it names: the test every one of them begins with. */
const MARK = '[ -z "$SPECTRAWEAVER_SESSION_ID" ] ||';

/**
 * The command an agent runs. Outside a SpectraWeaver terminal the shell's test ends it before
 * any program starts, so the hooks cost a session elsewhere nothing. The text is the same from
 * one version to the next (Codex asks the person to trust a hook again when its text changes).
 */
export function hookCommand(agent: HookAgent, self: string[]): string {
  return `${MARK} ${self.map(shellQuote).join(" ")} hook ${agent}`;
}

type Json = Record<string, unknown>;
interface Group {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string } & Json>;
}

const isOurs = (handler: unknown) => typeof (handler as Json | null)?.command === "string" && ((handler as Json).command as string).startsWith(MARK);

/** The agent's configuration without our entries: every other hook, and everything else, as it was. */
export function withoutHooks(config: Json): Json {
  const hooks = config.hooks;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return config;
  const kept: Json = {};
  for (const [event, groups] of Object.entries(hooks as Json)) {
    if (!Array.isArray(groups)) {
      kept[event] = groups;
      continue;
    }
    const left = (groups as Group[]).flatMap((group) => {
      if (!Array.isArray(group?.hooks) || !group.hooks.some(isOurs)) return [group];
      const others = group.hooks.filter((handler) => !isOurs(handler));
      return others.length > 0 ? [{ ...group, hooks: others }] : [];
    });
    if (left.length > 0) kept[event] = left;
  }
  const { hooks: _dropped, ...rest } = config;
  return Object.keys(kept).length > 0 ? { ...rest, hooks: kept } : rest;
}

/**
 * The agent's configuration with our entries, one per event, after any it has already. In the
 * background (`async`): the agent does not wait for them. The end of a session is the exception,
 * as nothing in the background outlives it; there the agent waits two seconds at most.
 */
export function withHooks(config: Json, agent: HookAgent, command: string): Json {
  const clean = withoutHooks(config);
  const hooks: Json = { ...((clean.hooks as Json | undefined) ?? {}) };
  for (const event of AGENT_HOOKS[agent]) {
    const handler = event === "SessionEnd" ? { type: "command", command, timeout: 2 } : { type: "command", command, async: true, timeout: 10 };
    hooks[event] = [...(Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []), { hooks: [handler] }];
  }
  return { ...clean, hooks };
}

/** The events our hook is entered for in a configuration, and the command entered. */
export function hooksIn(config: Json): { events: string[]; command?: string } {
  const events: string[] = [];
  let command: string | undefined;
  const hooks = config.hooks;
  if (typeof hooks === "object" && hooks !== null && !Array.isArray(hooks)) {
    for (const [event, groups] of Object.entries(hooks as Json)) {
      for (const group of Array.isArray(groups) ? (groups as Group[]) : []) {
        const ours = Array.isArray(group?.hooks) ? group.hooks.find(isOurs) : undefined;
        if (!ours) continue;
        events.push(event);
        command ??= ours.command;
      }
    }
  }
  return { events, command };
}

/** Where each agent reads its hooks from: Claude Code's settings, Codex's hooks file. */
export function hooksFile(agent: HookAgent, env: Record<string, string | undefined> = process.env): string {
  const dirs = agentDirs(env);
  return agent === "claude" ? join(dirs.claude, "settings.json") : join(dirs.codex, "hooks.json");
}

function readConfig(file: string): Json {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(`${file} is not valid JSON (${(error as Error).message}); nothing was changed. \`spectraweaver hooks print\` shows the entries, to add by hand.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) fail(`${file} does not hold a JSON object; nothing was changed`);
  return parsed as Json;
}

const AGENT_NAMES: Record<HookAgent, string> = { claude: "Claude Code", codex: "Codex" };

/**
 * `spectraweaver hooks [status | install | uninstall | print] [claude | codex]`. `self` is the
 * command line that runs this program again.
 */
export function cmdHooks(args: string[], self: string[]): void {
  const flags = parseFlags(args, []);
  const [action = "status", which, extra] = flags.rest;
  const usage = "usage: spectraweaver hooks [status | install | uninstall | print] [claude | codex]";
  if (extra !== undefined || !["status", "install", "uninstall", "print"].includes(action)) fail(usage);
  if (which !== undefined && which !== "claude" && which !== "codex") fail(usage);
  const agents: HookAgent[] = which ? [which] : ["claude", "codex"];
  for (const agent of agents) {
    const file = hooksFile(agent);
    const command = hookCommand(agent, self);
    const name = AGENT_NAMES[agent];
    if (action === "print") {
      console.log(`${name}, in ${file}:`);
      console.log(JSON.stringify(withHooks({}, agent, command), null, 2));
      continue;
    }
    const config = readConfig(file);
    const now = hooksIn(config);
    if (action === "status") {
      const wanted = AGENT_HOOKS[agent];
      const missing = wanted.filter((event) => !now.events.includes(event));
      if (now.events.length === 0) console.log(`${name}: not installed (${file})`);
      else if (now.command !== command) console.log(`${name}: installed in ${file}, for another copy of this program (${now.command}); \`spectraweaver hooks install ${agent}\` points them here`);
      else if (missing.length > 0) console.log(`${name}: installed in ${file}, but not for ${missing.join(", ")}; \`spectraweaver hooks install ${agent}\` adds them`);
      else console.log(`${name}: installed (${file}), for ${wanted.length} events`);
      continue;
    }
    const next = action === "install" ? withHooks(config, agent, command) : withoutHooks(config);
    if (JSON.stringify(next) === JSON.stringify(config)) {
      console.log(`${name}: ${action === "install" ? "already installed" : "not installed"}, nothing changed (${file})`);
      continue;
    }
    // The file as it was before our first change, kept beside it.
    const backup = `${file}.before-spectraweaver`;
    if (existsSync(file) && !existsSync(backup)) copyFileSync(file, backup);
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, existsSync(file) ? statSync(file).mode & 0o777 : 0o600);
    if (action === "uninstall") {
      console.log(`${name}: removed from ${file}`);
      continue;
    }
    console.log(`${name}: installed in ${file} (${AGENT_HOOKS[agent].length} events; the file as it was: ${backup})`);
    console.log(
      agent === "claude"
        ? "  Sessions started from now on run them; one already running does once restarted (or after a look at /hooks in it)."
        : "  Codex runs a hook only once you have trusted it: open Codex, run /hooks, and trust these, once for this machine.",
    );
  }
  if (action === "install") {
    console.log("They run only in SpectraWeaver's terminals: elsewhere the first test of the command ends it. `spectraweaver hooks uninstall` removes them.");
  }
}
