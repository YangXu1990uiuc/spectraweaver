// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// The terminal commands as a coordinating agent uses them, against a real daemon and server,
// with fake Claude Code and Codex programs that act out working, waiting and stopping.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD } from "../src/common/build.ts";
import type { AgentActivity, AgentStatus, Board, SessionView, TabView } from "../src/common/protocol.ts";
import { agentText, STALL_SETTLE_MS, stoppedWorking } from "../src/control.ts";
import { type DaemonHandle, startDaemon } from "../src/daemon/daemon.ts";
import { type ServerHandle, startServer } from "../src/server/server.ts";
import { fixture, TEST_SHELL, tempPaths } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

let temp: ReturnType<typeof tempPaths>;
let bin: string;
let log: string;
let project: string;
let env: Record<string, string | undefined>;
let daemon: DaemonHandle;
let server: ServerHandle;

beforeAll(async () => {
  temp = tempPaths();
  bin = realpathSync(mkdtempSync(join(tmpdir().length > 40 ? "/tmp" : tmpdir(), "sw-bin-")));
  for (const name of ["claude", "codex"]) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bun\nimport ${JSON.stringify(fixture("fake-agent.ts"))};\n`);
    chmodSync(join(bin, name), 0o755);
  }
  log = join(bin, "log.jsonl");
  project = join(bin, "project");
  mkdirSync(project);
  const claudeDir = join(bin, "claude-home");
  const codexDir = join(bin, "codex-home");
  env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_AGENT_LOG: log,
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: codexDir,
    SPECTRAWEAVER_CONFIG_DIR: temp.paths.configDir,
    SPECTRAWEAVER_STATE_DIR: temp.paths.stateBase,
    // Run from a SpectraWeaver terminal, the tests must not look for that terminal here.
    SPECTRAWEAVER_SESSION_ID: undefined,
  };
  daemon = await startDaemon({ paths: temp.paths, shellArgv: TEST_SHELL, env, log: () => {} });
  server = await startServer({
    paths: temp.paths,
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    revivalEveryMs: 200,
    statusEveryMs: 100,
    alarmEveryMs: 100,
    alarmMinMs: 1000,
    agentDirs: { claude: claudeDir, codex: codexDir },
  });
  // What `spectraweaver server` writes, so the commands find this one.
  writeFileSync(temp.paths.serverStateFile, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: server.port }));
});

afterAll(async () => {
  await server.stop();
  await daemon.stop();
  temp.cleanup();
  rmSync(bin, { recursive: true, force: true });
});

async function run(
  args: string[],
  stdin?: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn(["bun", CLI, ...args], {
    env: { ...env, ...extraEnv },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

async function cli(...args: string[]): Promise<string> {
  const result = await run(args);
  if (result.code !== 0) throw new Error(`spectraweaver ${args.join(" ")} failed: ${result.err}`);
  return result.out;
}

async function listing(): Promise<{ sessions: SessionView[]; tabs: TabView[] }> {
  const token = readFileSync(temp.paths.tokenFile, "utf8").trim();
  const response = await fetch(`http://127.0.0.1:${server.port}/api/v1/sessions`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return (await response.json()) as { sessions: SessionView[]; tabs: TabView[] };
}

async function session(id: string): Promise<SessionView | undefined> {
  return (await listing()).sessions.find((candidate) => candidate.id === id);
}

async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (check(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(value)}`);
    await Bun.sleep(50);
  }
}

const agentOf = async (id: string) => (await session(id))?.agent;
const typedLines = () =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { line?: string })
        .flatMap((entry) => (entry.line === undefined ? [] : [entry.line]))
    : [];

function expectAgent(agent: AgentStatus | undefined, expected: Partial<AgentStatus>): boolean {
  return agent !== undefined && Object.entries(expected).every(([key, value]) => agent[key as keyof AgentStatus] === value);
}

test("a command given as several words keeps each word whole", async () => {
  const id = (await cli("new", "--cwd", project, "--", "echo", "two  spaces", "it's")).trim();
  expect((await session(id))?.cmd).toBe("echo 'two  spaces' 'it'\\''s'");
  await cli("close", id);
});

test("terminals opened from the command line land in their tab, and their agents' states show", async () => {
  const id = (await cli("new", "--tab", "Workers", "--banner", "w1", "--cwd", project, "--", "claude")).trim();
  expect(id).toMatch(/^[0-9a-f]{8}$/);
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { name: "claude", activity: "idle" }), "claude idle");
  const listed = await listing();
  const created = listed.sessions.find((candidate) => candidate.id === id)!;
  expect(created.banner).toBe("w1");
  expect(listed.tabs.find((tab) => tab.id === created.tab)?.name).toBe("Workers");
  // A tab is found by name, whatever its case: no second "Workers".
  const second = (await cli("new", "--tab", "workers", "--", "true")).trim();
  expect((await session(second))?.tab).toBe(created.tab);
  await cli("close", second);

  expect(await cli("read", id)).toContain("claude (fake) working on");
  const table = await cli("ls");
  expect(table).toContain(id);
  // Under its tab's name.
  expect(table).toMatch(/Tab "Workers": 1 terminal\n\S+\s+claude idle\s+w1/);

  await cli("send", id, "/busy");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "working" }), "claude working");
  // Since when it works, its files do not say: as long as the server has watched, at least.
  expect((await agentOf(id))?.sinceSeen).toBe(true);
  expect(await cli("ls")).toMatch(/claude working\s+w1/);

  // Its hooks, where the person installed them, say what its files lack. As the agent runs one:
  // the event on standard input, in its terminal; it prints nothing, whatever it is given.
  const conversation = /working on (\S+)/.exec(await cli("read", id))![1]!;
  const hook = (payload: object) => run(["hook", "claude"], JSON.stringify({ session_id: conversation, ...payload }), { SPECTRAWEAVER_SESSION_ID: id });
  const began = Date.now();
  const told = await hook({ hook_event_name: "UserPromptSubmit", prompt: "fix it" });
  expect([told.code, told.out, told.err]).toEqual([0, "", ""]);
  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "bun test", description: "Run the tests" } });
  await hook({ hook_event_name: "PostModelSwitch", from_model: "claude-fake-1", to_model: "claude-fake-2" });
  const hooked = await eventually(() => agentOf(id), (agent) => agent?.tool !== undefined && agent.model === "claude-fake-2", "what its hooks told");
  expect(hooked).toMatchObject({ activity: "working", tool: { name: "Bash", what: "Run the tests · bun test" } });
  expect(hooked?.sinceSeen).toBeUndefined();
  expect(hooked!.since! - began).toBeLessThan(5000);
  await hook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1" });
  await eventually(() => agentOf(id), (agent) => agent?.tool === undefined && agent?.toolAt !== undefined, "the tool call over");
  // Events of another conversation are another agent's; nonsense, and a hook run outside any terminal, do nothing.
  await run(["hook", "claude"], JSON.stringify({ session_id: "another", hook_event_name: "PostModelSwitch", to_model: "claude-other" }), { SPECTRAWEAVER_SESSION_ID: id });
  expect([(await run(["hook", "claude"], "not json", { SPECTRAWEAVER_SESSION_ID: id })).code, (await run(["hook", "claude"], '{"hook_event_name":"Stop"}')).out]).toEqual([0, ""]);
  await Bun.sleep(500);
  expect((await agentOf(id))?.model).not.toBe("claude-other");
  // Text sent to an agent at work, or with a dialog open, is typed in all the same: send says what it met.
  expect((await run(["send", id, "/wait"])).err).toBe(`note: ${id}'s agent is in the middle of a turn: the text waits in its input until it takes it, and keys sent meanwhile are typed into that text\n`);
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "waiting", reason: "needs you" }), "claude waiting");
  expect((await run(["send", id, "/error", "overloaded"])).err).toBe(`note: ${id}'s agent has a dialog open (needs you): the text went into that dialog, not to the agent as a message\n`);
  const stopped = await eventually(() => agentOf(id), (agent) => agent?.activity === "stopped", "claude stopped");
  expect(stopped).toEqual({
    name: "claude",
    activity: "stopped",
    reason: "at capacity",
    detail: "API Error: fake overloaded",
    since: expect.any(Number),
  });
  expect(await cli("ls")).toContain("claude stopped: at capacity");
  await cli("send", id, "carry on");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "idle", model: "claude-fake-1" }), "claude idle again, its model known");
  expect(await cli("ls")).toMatch(/Tab "Workers": 1 terminal\n\S+\s+claude\/fake-1 idle/);
  // Its latest reply alone: both parts of the message, without the rest of the screen.
  expect(await cli("read", id, "--reply")).toBe("done\n\n(you said: carry on)\n");
  expect((await run(["send", id, "--no-enter", ""])).err).toBe("");

  // An alarm: typed into the terminal each time its agent has sat idle for its time, marked as the alarm's.
  const set = await run(["alarm", "--for", id, "--every", "1s", "look", "around"]);
  expect(set.out).toBe(`alarm of terminal ${id}: every 1s its agent sits idle, this is typed into it: look around\n`);
  await eventually(
    () => cli("read", id, "--reply"),
    (reply) => reply.includes("(you said: (alarm set on this terminal: every 0m idle) look around)"),
    "the alarm typed into the terminal",
  );
  expect((await session(id))?.alarm).toMatchObject({ everyMs: 1000, text: "look around", firedAt: expect.any(Number) });
  expect((await run(["alarm", "--for", id])).out).toContain("it last came");
  expect(await cli("alarm", "off", "--for", id)).toBe(`terminal ${id} has no alarm now\n`);
  expect((await session(id))?.alarm).toBeUndefined();
  // Without a text it is the reminder to patrol; too often is refused; a plain shell is told it will not come.
  expect((await run(["alarm", "--for", id, "--every", "0.5s"])).err).toContain("an alarm comes every 1 minute to 24 hours of sitting idle");
  expect((await run(["alarm"])).err).toContain("say which terminal: --for ID");

  // A shell left running in the background: still working, so a wait does not return.
  await cli("send", id, "/background");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "working", reason: "a shell in background" }), "a background shell");
  expect((await run(["wait", id, "--timeout", "1s"])).code).toBe(124);
  // A usage limit that has lifted: ls says so, and wait --until lifted returns.
  await cli("send", id, "/limit");
  await eventually(
    () => agentOf(id),
    (agent) => expectAgent(agent, { activity: "stopped", reason: "usage limit" }) && (agent?.resetsAt ?? Infinity) < Date.now(),
    "a limit that has lifted",
  );
  expect(await cli("ls")).toMatch(/claude\S* stopped: usage limit, lifted (\d{4}-\d\d-\d\d )?\d\d:\d\d/);
  expect(await cli("wait", id, "--until", "lifted", "--timeout", "5s")).toContain("usage limit");
  await cli("send", id, "continue");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "idle" }), "claude going on");

  // Several lines go in as one paste, then Enter.
  await run(["send", id, "-"], "first line\nsecond line\n");
  await eventually(async () => typedLines(), (lines) => lines.includes("first line\nsecond line"), "the paste");

  await cli("banner", id, "w1: login bug");
  expect((await session(id))?.banner).toBe("w1: login bug");

  // Keys: Ctrl+C twice quits the agent, and its terminal shows no agent any more.
  await cli("send", id, "--key", "ctrl-c", "--key", "ctrl-c");
  await eventually(() => session(id), (found) => found !== undefined && found.agent === undefined, "claude gone");

  await cli("close", id);
  await eventually(() => session(id), (found) => found === undefined, "the terminal closed");
}, 90_000);

test("status says which copy each part runs, and when the server runs older code than the commands", async () => {
  // The daemon of these tests was started from this very code: nothing to say of it.
  const now = await cli("status");
  expect(now).toMatch(new RegExp(`^daemon  running  pid \\d+  v${BUILD.replace(/[.+]/g, "\\$&")}  \\d+ session\\(s\\)$`, "m"));
  expect(now).toContain(`this    v${BUILD}  (the code these commands run)`);
  expect(now).not.toContain("the daemon");
  // Its server says nothing of where it started from (one from before builds named a commit): that is said, and what to do.
  expect(now).toMatch(/^server  running  pid \d+  v\?  http/m);
  expect(now).toContain("note:   the server was started from an earlier version, not from the code these commands run");
  expect(now).toContain("`spectraweaver down && spectraweaver up` picks it up, and ends no terminal");
  // One started from this code: nothing to say.
  const state = JSON.parse(readFileSync(temp.paths.serverStateFile, "utf8")) as object;
  writeFileSync(temp.paths.serverStateFile, JSON.stringify({ ...state, build: BUILD }));
  const same = await cli("status");
  expect(same).toContain(`v${BUILD}  http`);
  expect(same).not.toContain("note:");
  expect((await cli("version")).trim()).toBe(BUILD);
});

test("a wait ends at its timeout whatever becomes of the files and the server it reads", async () => {
  const tab = "Timeouts";
  const lead = (await cli("new", "--tab", tab, "--cwd", project)).trim();
  await run(["board", "set", "-"], JSON.stringify({ tasks: [{ id: "T1", title: "one", status: "todo" }] }), { SPECTRAWEAVER_SESSION_ID: lead });
  const wait = (timeout: string) => {
    const started = Date.now();
    const child = Bun.spawn(["bun", CLI, "wait", "--board", "--timeout", timeout], { env: { ...env, SPECTRAWEAVER_SESSION_ID: lead }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const ended = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(([code, out, err]) => ({ code, out, err, took: Date.now() - started }));
    const within = (ms: number) => Promise.race([ended, Bun.sleep(ms).then(() => (child.kill(9), { code: -1, out: "", err: "still running: killed by the test", took: Date.now() - started }))]);
    return { within };
  };
  // A file the wait reads stops answering in the middle of it, as one on a network filesystem that
  // has stalled does (a FIFO nobody writes to stands in for it: a read of it never returns). The
  // wait read where the server is and its token at every look, each read able to hold the whole
  // command, its timeout with it, for as long as the file kept silent.
  const where = temp.paths.serverStateFile;
  const stalled = wait("4s");
  await Bun.sleep(1500);
  renameSync(where, `${where}.kept`);
  expect(Bun.spawnSync(["mkfifo", where]).exitCode).toBe(0);
  const first = await stalled.within(15_000);
  rmSync(where);
  renameSync(`${where}.kept`, where);
  expect([first.code, first.err]).toEqual([124, ""]);
  expect(first.out).toContain("4s passed and nothing happened.");
  expect(first.took).toBeLessThan(8000);

  // A server that stops answering: connections are taken and nothing comes back. Through a relay
  // that can be told to do just that.
  const state = readFileSync(temp.paths.serverStateFile, "utf8");
  let stall = false;
  const held = new Set<Socket>();
  const relay = createServer((from) => {
    held.add(from);
    from.on("error", () => {}).on("close", () => held.delete(from));
    if (stall) return;
    const to = connect(server.port, "127.0.0.1");
    to.on("error", () => from.destroy());
    from.pipe(to).pipe(from);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const viaRelay = () => writeFileSync(temp.paths.serverStateFile, JSON.stringify({ ...(JSON.parse(state) as object), port: (relay.address() as AddressInfo).port }));
  const stopAnswering = () => {
    stall = true;
    for (const socket of held) socket.destroy();
  };
  try {
    viaRelay();
    const silent = wait("5s");
    await Bun.sleep(1500);
    stopAnswering();
    const second = await silent.within(20_000);
    // It ends at its timeout all the same, and says what it does not know and since when.
    expect(second.code).toBe(124);
    expect(second.out).toMatch(/^5s passed\. The server has not answered since \d\d:\d\d \(asked \d+ times?; the last: .+\), so what the agents are doing is not known/);
    expect(second.took).toBeLessThan(12_000);

    // A server restarted in the middle of a wait (on another port, here): the wait finds it again
    // and goes on, and wakes for what it was waiting for.
    stall = false;
    viaRelay();
    const across = wait("30s");
    await Bun.sleep(1500);
    stopAnswering();
    writeFileSync(temp.paths.serverStateFile, state);
    await Bun.sleep(2500);
    expect((await run(["board", "update", "T1", "--status", "wip", "--tab", tab])).code).toBe(0);
    const third = await across.within(20_000);
    expect([third.code, third.err]).toEqual([0, ""]);
    expect(third.out).toContain("T1 todo → wip");
  } finally {
    writeFileSync(temp.paths.serverStateFile, state);
    relay.close();
    for (const socket of held) socket.destroy();
  }
}, 90_000);

test("an agent's state in words says what is not the agent's own word", () => {
  const now = 1_800_000_000_000;
  const hour = 3_600_000;
  // A time the server only watched is at least that long.
  expect(agentText({ name: "claude", activity: "idle", since: now - 3 * hour, sinceSeen: true }, now)).toBe("claude idle 3h+");
  expect(agentText({ name: "claude", activity: "idle", since: now - 3 * hour }, now)).toBe("claude idle 3h");
  // A model a /model command may have changed since is its last reply's, not "the" model.
  expect(agentText({ name: "claude", activity: "working", model: "claude-sonnet-5-5", modelChanged: true }, now)).toBe("claude/sonnet-5-5 (its last reply's; a /model since) working");
  expect(agentText({ name: "codex", activity: "waiting", reason: "needs approval", fromScreen: true }, now)).toBe("codex waiting: needs approval (read off its screen)");
  // With hooks: the tool call it has been in for a while, or that it has ended none for a while.
  expect(agentText({ name: "claude", activity: "working", since: now - 3 * hour, tool: { name: "Bash", since: now - 2.5 * hour, what: "Run the sweep · bun sweep.ts" } }, now)).toBe(
    "claude working 3h, in Bash 2h30m: Run the sweep · bun sweep.ts",
  );
  expect(agentText({ name: "claude", activity: "working", since: now - 3 * hour, tool: { name: "Read", since: now - 2000 } }, now)).toBe("claude working 3h");
  expect(agentText({ name: "claude", activity: "working", since: now - 3 * hour, toolAt: now - 40 * 60_000 }, now)).toBe("claude working 3h, no tool call for 40m");
  expect(agentText({ name: "claude", activity: "unknown" }, now)).toBe("claude unknown");
});

test("hooks install writes the agents' own configuration, beside what is there, and uninstall takes it out", async () => {
  const settings = join(env.CLAUDE_CONFIG_DIR!, "settings.json");
  const codexHooks = join(env.CODEX_HOME!, "hooks.json");
  const theirs = `${JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }, null, 2)}\n`;
  writeFileSync(settings, theirs);
  expect(await cli("hooks")).toBe(`Claude Code: not installed (${settings})\nCodex: not installed (${codexHooks})\n`);
  const installed = await cli("hooks", "install");
  expect(installed).toContain(`Claude Code: installed in ${settings} (10 events; the file as it was: ${settings}.before-spectraweaver)`);
  expect(installed).toContain(`Codex: installed in ${codexHooks} (7 events`);
  expect(installed).toContain("run /hooks, and trust these");
  expect(readFileSync(`${settings}.before-spectraweaver`, "utf8")).toBe(theirs);
  const written = JSON.parse(readFileSync(settings, "utf8")) as { model: string; hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  expect(written.model).toBe("opus");
  expect(written.hooks.Stop!.map((group) => group.hooks[0]!.command)[0]).toBe("true");
  expect(await cli("hooks", "status", "claude")).toBe(`Claude Code: installed (${settings}), for 10 events\n`);
  expect(await cli("hooks", "install", "claude")).toContain("already installed, nothing changed");
  // The command as written runs: outside a SpectraWeaver terminal it ends at its first test, and in
  // one it passes the event on, silently either way.
  const command = written.hooks.PreToolUse![0]!.hooks[0]!.command;
  expect(command).toMatch(/^\[ -z "\$SPECTRAWEAVER_SESSION_ID" \] \|\| .* hook claude$/);
  for (const inTerminal of [{}, { SPECTRAWEAVER_SESSION_ID: "00000000" }]) {
    const child = Bun.spawn(["sh", "-c", command], { env: { ...env, ...inTerminal }, stdin: new TextEncoder().encode('{"hook_event_name":"Stop"}'), stdout: "pipe", stderr: "pipe" });
    expect([await child.exited, await new Response(child.stdout).text(), await new Response(child.stderr).text()]).toEqual([0, "", ""]);
  }
  expect(await cli("hooks", "print", "codex")).toContain('"PermissionRequest"');
  await cli("hooks", "uninstall");
  expect(readFileSync(settings, "utf8")).toBe(theirs);
  expect(JSON.parse(readFileSync(codexHooks, "utf8"))).toEqual({});
  expect((await run(["hooks", "install", "gemini"])).err).toContain("usage: spectraweaver hooks");
  // A file that is not JSON is left as it is.
  writeFileSync(settings, "{ not json");
  const refused = await run(["hooks", "install", "claude"]);
  expect([refused.code, readFileSync(settings, "utf8")]).toEqual([1, "{ not json"]);
  expect(refused.err).toContain("is not valid JSON");
  rmSync(settings);
});

test("wait returns once a terminal stops working, or gives up", async () => {
  const id = (await cli("new", "--tab", "Waits", "--cwd", project, "--", "claude")).trim();
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "idle" }), "claude idle");
  // Idle already: at once.
  expect(await cli("wait", id)).toMatch(new RegExp(`${id}\\s+Waits\\s+claude idle`));
  // Waiting for ever has to be asked for; idle already, it returns at once all the same.
  expect((await run(["wait", id, "--timeout", "none"])).code).toBe(0);
  expect((await run(["wait", id, "--timeout", "soon"])).err).toContain("--timeout takes a duration");
  const unknown = await run(["wait", "ffffffff"]);
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain("no such terminal: ffffffff");

  await cli("send", id, "/busy");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "working" }), "claude working");
  const timedOut = await run(["wait", id, "--timeout", "1s"]);
  expect(timedOut.code).toBe(124);
  expect(timedOut.out).toContain("1s passed and nothing happened. Look in on them");
  expect(timedOut.out).toContain("claude working");

  // A wait running when the agent stops returns then; --until picks the states that count.
  const waiting = run(["wait", id, "--until", "waiting", "--timeout", "20s"]);
  await Bun.sleep(1500);
  await cli("send", id, "/wait");
  const answered = await waiting;
  expect(answered.code).toBe(0);
  expect(answered.out).toContain("claude waiting");

  // --changed: a state the terminal was already in does not count until it has left it.
  await cli("send", id, "carry on");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "idle" }), "claude idle again");
  expect((await run(["wait", id, "--changed", "--timeout", "1500ms"])).code).toBe(1); // not a duration
  expect((await run(["wait", id, "--changed", "--timeout", "2s"])).code).toBe(124);
  const next = run(["wait", id, "--changed", "--timeout", "20s"]);
  await cli("send", id, "/busy");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "working" }), "claude working again");
  await Bun.sleep(1500); // the wait asks once a second
  await cli("send", id, "the next task");
  expect((await next).out).toMatch(/claude\S* idle/);

  // A terminal that closes is gone, which counts as exited.
  const gone = run(["wait", id, "--until", "exited", "--timeout", "20s"]);
  await Bun.sleep(1500);
  await cli("close", id);
  expect((await gone).out).toContain(`${id}   closed`);
}, 90_000);

test("Codex's approval prompts, warnings and errors show", async () => {
  const id = (await cli("new", "--tab", "Workers", "--cwd", project, "--", "codex")).trim();
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { name: "codex", activity: "idle" }), "codex idle");
  await cli("send", id, "/approve");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "waiting", reason: "needs approval" }), "codex asking");
  expect((await agentOf(id))?.detail).toBe("Would you like to run the following command? · $ rm -rf build");
  await cli("send", id, "go ahead");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "idle", warning: undefined, model: "gpt-fake-1" }), "codex idle again");
  expect(await cli("read", id, "--reply")).toBe("done (you said: go ahead)\n");
  await cli("send", id, "/warn");
  await eventually(() => agentOf(id), (agent) => expectAgent(agent, { activity: "idle", warning: "cyber flag" }), "the cyber warning");
  await cli("send", id, "/error", "usage_limit_exceeded");
  await eventually(
    () => agentOf(id),
    (agent) => expectAgent(agent, { activity: "stopped", reason: "usage limit", detail: "fake usage_limit_exceeded" }),
    "codex stopped",
  );
  await cli("close", id);
}, 60_000);

test("a coordinating agent's board: pushed from its terminal, with its workers put away", async () => {
  const lead = (await cli("new", "--tab", "Project", "--banner", "lead", "--cwd", project)).trim();
  const worker = (await cli("new", "--tab", "Project", "--banner", "w1", "--cwd", project)).trim();
  // Only a board brings a window back, so a tab without one puts none away.
  const nowhereToGo = await run(["hide", worker]);
  expect(nowhereToGo.code).toBe(1);
  expect(nowhereToGo.err).toContain("in a tab without a board");
  expect((await session(worker))?.hidden).toBeUndefined();
  // As the lead runs them: from its own terminal, so the tab is its tab.
  const asLead = { SPECTRAWEAVER_SESSION_ID: lead };
  const board = {
    title: "Login refactor",
    tasks: [
      { id: "T1", title: "Map the flow", status: "done" },
      { id: "T2", title: "Refresh API", status: "wip", after: ["T1"], session: worker },
      { id: "T3", title: "Login page", status: "blocked", after: ["T2"], note: "waits for the API" },
      { id: "T4", title: "Migration", status: "wip", after: ["T1"], session: "ffffffff" },
    ],
  };
  const set = await run(["board", "set", "-"], JSON.stringify(board), asLead);
  expect(set.code).toBe(0);
  expect(set.out.trim()).toBe('board of "Project": 4 tasks: 1 done, 2 wip, 1 blocked');
  expect(set.err).toContain('warning: task "T4": there is no terminal ffffffff');

  const listed = await listing();
  const tab = listed.tabs.find((candidate) => candidate.name === "Project")!;
  expect(tab.board).toMatchObject({ title: "Login refactor", lead, tasks: board.tasks });
  // The first board: the board on the left, its lead on the right, the workers put away.
  expect(tab.boardWindow).toEqual({ open: true, frame: { x: 0, y: 0, w: 0.6, h: 1, z: expect.any(Number) } });
  expect((await session(lead))?.frame).toMatchObject({ x: 0.6, y: 0, w: 0.4, h: 1 });
  expect((await session(lead))?.hidden).toBeUndefined();
  expect((await session(worker))?.hidden).toBe(true);
  // A shell waiting at its prompt says so, for the board to mark a task no one works on.
  await eventually(() => session(worker), (found) => found?.atPrompt === true, "the worker's shell at its prompt");

  // New terminals from the lead land in its tab, put away unless shown.
  const quiet = (await run(["new", "--banner", "w2"], undefined, asLead)).out.trim();
  const shown = (await run(["new", "--banner", "w3", "--show"], undefined, asLead)).out.trim();
  expect((await session(quiet))?.tab).toBe(tab.id);
  expect((await session(quiet))?.hidden).toBe(true);
  expect((await session(shown))?.hidden).toBeUndefined();
  await cli("show", quiet);
  expect((await session(quiet))?.hidden).toBeUndefined();
  await cli("hide", quiet);
  expect((await session(quiet))?.hidden).toBe(true);

  // One task at a time, from any terminal of the tab (a worker marking its own task, say).
  const asWorker = { SPECTRAWEAVER_SESSION_ID: worker };
  const beforeUpdates = new Date().toISOString();
  const updated = await run(["board", "update", "T3", "--status", "wip", "--note", "API merged, starting the page"], undefined, asWorker);
  expect(updated.out.trim()).toBe('T3 wip; board of "Project": 4 tasks: 1 done, 3 wip');
  // T3 named no terminal: the worker that marks it works on it, and is told it is named now.
  expect(updated.err).toBe(`warning: task "T3" named no terminal: it names this one now (${worker}), which marked it; --session ID says another\n`);
  const taskOf = async (id: string) => (await listing()).tabs.find((candidate) => candidate.id === tab.id)?.board?.tasks.find((task) => task.id === id);
  expect(await taskOf("T3")).toEqual({
    id: "T3",
    title: "Login page",
    status: "wip",
    after: ["T2"],
    note: "API merged, starting the page",
    session: worker,
    updatedAt: expect.any(Number),
    updatedBy: worker,
  });
  // The lead says otherwise, and a later note from the worker claims nothing: only marking a task does.
  await run(["board", "update", "T3", "--session", ""], undefined, asLead);
  expect((await taskOf("T3"))?.session).toBeUndefined();
  // The lead stays the lead, whoever changed a task.
  expect((await listing()).tabs.find((candidate) => candidate.id === tab.id)?.board?.lead).toBe(lead);
  await run(["board", "update", "T3", "--note", ""], undefined, asWorker);
  expect((await taskOf("T3"))?.note).toBeUndefined();
  // A task the board does not have is added, given its status.
  expect((await run(["board", "update", "T5", "--status", "todo", "--title", "Docs", "--after", "T3,T4"], undefined, asLead)).out).toBe(
    'T5 added (todo); board of "Project": 5 tasks: 1 done, 3 wip, 1 todo\n',
  );
  expect(await taskOf("T5")).toEqual({ id: "T5", title: "Docs", status: "todo", after: ["T3", "T4"], updatedAt: expect.any(Number), updatedBy: lead });
  const unknown = await run(["board", "update", "T9", "--note", "x"], undefined, asLead);
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain('there is no task "T9" on the board (it has T1, T2, T3, T4, T5); to add one, give both --title and --status');
  // A mistyped id with a status is no new task either: a worker marking "T33" done made one, and was named for it.
  const mistyped = await run(["board", "update", "T33", "--status", "done"], undefined, asWorker);
  expect([mistyped.code, mistyped.err]).toEqual([1, expect.stringContaining('there is no task "T33" on the board')]);
  expect(await taskOf("T33")).toBeUndefined();
  const circle = await run(["board", "update", "T1", "--after", "T5"], undefined, asLead);
  expect(circle.err).toContain("the task was not changed: these tasks wait for each other in a circle");
  expect((await run(["board", "update", "T5"], undefined, asLead)).err).toContain("say what to change");

  // Each task says when it changed and from which terminal; --since shows only those changed since.
  type Shown = { tasks: Array<{ id: string; updatedAt?: string; updatedBy?: string }> };
  const stamped = (JSON.parse(await cli("board", "show", "--tab", "Project")) as Shown).tasks.find((task) => task.id === "T3")!;
  expect(stamped.updatedBy).toBe(worker);
  expect(stamped.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  const since = JSON.parse(await cli("board", "show", "--tab", "Project", "--since", beforeUpdates)) as Shown;
  expect(since.tasks.map((task) => task.id)).toEqual(["T3", "T5"]);
  expect((await run(["board", "show", "--tab", "Project", "--since", "soon"])).err).toContain("--since takes");

  // wait --board wakes the lead when a worker changes a task, not when it changes one itself.
  const watching = run(["wait", "--board", "--timeout", "20s"], undefined, asLead);
  await Bun.sleep(1500);
  await run(["board", "update", "T5", "--note", "the lead's own"], undefined, asLead);
  await Bun.sleep(1500);
  await run(["board", "update", "T2", "--status", "done", "--note", "refresh API merged"], undefined, asWorker);
  const woken = await watching;
  expect(woken.code).toBe(0);
  expect(woken.out.trim()).toBe(`T2 wip → done · by ${worker} (w1) · note: refresh API merged`);
  // Nothing happening: it wakes anyway, listing the tab's terminals for a look.
  const nothing = await run(["wait", "--board", "--timeout", "1s"], undefined, asLead);
  expect(nothing.code).toBe(124);
  expect(nothing.out).toContain(lead);
  // It remembers what the lead last saw: what a worker changed between two waits, while the lead
  // was busy with the last wake-up, is told when the next wait begins, and told once.
  await run(["board", "update", "T3", "--note", "while the lead was busy"], undefined, asWorker);
  const caughtUp = await run(["wait", "--board", "--timeout", "20s"], undefined, asLead);
  expect(caughtUp.code).toBe(0);
  expect(caughtUp.out).toMatch(
    new RegExp(`^Since this terminal last looked at the board \\(\\d\\d:\\d\\d\\):\nT3 wip · by ${worker} \\(w1\\) · note: while the lead was busy\n$`),
  );
  expect((await run(["wait", "--board", "--timeout", "1s"], undefined, asLead)).code).toBe(124);
  // board status shows the whole board: what it showed is not news to the next wait.
  await run(["board", "update", "T3", "--note", "and again"], undefined, asWorker);
  await run(["board", "status"], undefined, asLead);
  expect((await run(["wait", "--board", "--timeout", "1s"], undefined, asLead)).code).toBe(124);

  // The lead is the terminal that first set the board. A worker that sets it stays a worker, and
  // is told; handing the board over is said in so many words, and asking who leads changes nothing.
  const boardLead = async () => (await listing()).tabs.find((candidate) => candidate.id === tab.id)?.board?.lead;
  const byWorker = await run(["board", "set", "-"], await cli("board", "show", "--tab", "Project"), asWorker);
  expect(byWorker.code).toBe(0);
  expect(byWorker.err).toContain(`warning: the board's lead stays terminal ${lead}; \`spectraweaver board lead --take\` makes this terminal its lead\n`);
  expect(await boardLead()).toBe(lead);
  expect((await run(["board", "lead"], undefined, asWorker)).out).toMatch(new RegExp(`^lead: terminal ${lead}: `));
  expect(await boardLead()).toBe(lead);
  expect((await run(["board", "lead", "--take"], undefined, asWorker)).out).toContain(`is terminal ${worker} now (this one)`);
  expect(await boardLead()).toBe(worker);
  expect((await run(["board", "lead", lead], undefined, asWorker)).out).toContain(`is terminal ${lead} now`);
  expect(await boardLead()).toBe(lead);
  expect((await run(["board", "lead", "ffffffff"], undefined, asLead)).err).toContain("the lead was not changed: there is no terminal ffffffff");
  await run(["hide", worker], undefined, asLead); // as it was: taking the board brought its window out
  expect(nothing.out).toContain(worker);

  // The board names the terminals it gives tasks: ls (and their windows) show that, not banners.
  // A plain shell no longer working on its task in progress is marked.
  // T2 is done: the worker is named by it, ticked, and nothing is marked.
  expect((await run(["ls"], undefined, asLead)).out).toMatch(new RegExp(`${worker}\\s+shell\\s+✓ T2 Refresh API`));
  await run(["board", "update", "T2", "--status", "wip"], undefined, asLead);
  const named = (await run(["ls"], undefined, asLead)).out;
  expect(named).toMatch(new RegExp(`${worker}\\s+shell, T2 in progress ⚠\\s+T2 Refresh API`));
  expect(named).toMatch(new RegExp(`${lead}\\*\\s+\\S+.*lead · Login refactor`));
  // whoami: each one's place on the board, and for a worker where its lead is.
  const leadIs = (await run(["whoami"], undefined, asLead)).out.split("\n");
  expect(leadIs[0]).toBe(`terminal ${lead}, in tab "Project"`);
  expect(leadIs[1]).toMatch(/^this tab has 4 terminals/);
  expect(leadIs[2]).toBe('board "Login refactor": this terminal is its lead');
  const workerIs = (await run(["whoami"], undefined, { SPECTRAWEAVER_SESSION_ID: worker })).out.split("\n");
  expect(workerIs[0]).toBe(`terminal ${worker}, in tab "Project"`);
  expect(workerIs[2]).toBe('board "Login refactor": this terminal works on T2 "Refresh API" (in progress)');
  expect(workerIs[3]).toMatch(new RegExp(`^its lead is terminal ${lead}, in /`));
  const listedTasks = (JSON.parse((await run(["ls", "--json"], undefined, asLead)).out) as { sessions: Array<SessionView & { tasks?: unknown }> }).sessions;
  expect(listedTasks.find((session) => session.id === worker)?.tasks).toEqual([{ id: "T2", status: "wip" }]);
  const noted = await run(["banner", worker, "w1 again"], undefined, asLead);
  expect(noted.err).toContain("the board names this terminal");

  // An agent on a task in progress that stops working wakes a wait on the board.
  const agentWorker = (await run(["new", "--cwd", project, "--", "claude"], undefined, asLead)).out.trim();
  await eventually(() => agentOf(agentWorker), (agent) => expectAgent(agent, { activity: "idle" }), "the agent worker idle");
  await run(["board", "update", "T6", "--status", "wip", "--title", "Agent work", "--session", agentWorker], undefined, asLead);
  const stalledWait = run(["wait", "--board", "--timeout", "30s"], undefined, asLead);
  await cli("send", agentWorker, "/busy");
  await eventually(() => agentOf(agentWorker), (agent) => expectAgent(agent, { activity: "working" }), "the agent worker working");
  await Bun.sleep(1500); // the wait asks once a second
  await cli("send", agentWorker, "all done, but the task is left in progress");
  const stalledOut = await stalledWait;
  expect(stalledOut.code).toBe(0);
  expect(stalledOut.out).toContain(`T6 in progress, but its terminal ${agentWorker} is no longer working: claude/fake-1 idle`);
  // One that worked and stopped between two waits, which no wait saw at work: the next wait tells
  // of it, from what the agent says of since when it has been idle.
  await cli("send", agentWorker, "/busy");
  await eventually(() => agentOf(agentWorker), (agent) => expectAgent(agent, { activity: "working" }), "the agent worker working again");
  await cli("send", agentWorker, "done again, and the task still in progress");
  await eventually(() => agentOf(agentWorker), (agent) => expectAgent(agent, { activity: "idle" }), "the agent worker idle again");
  const missed = await run(["wait", "--board", "--timeout", "20s"], undefined, asLead);
  expect(missed.code).toBe(0);
  expect(missed.out).toContain(`T6 in progress, but its terminal ${agentWorker} is no longer working: claude/fake-1 idle`);
  // Told once: it stays stopped, and the next wait says nothing of it.
  expect((await run(["wait", "--board", "--timeout", "1s"], undefined, asLead)).code).toBe(124);
  await run(["board", "update", "T6", "--status", "done"], undefined, asLead);
  await cli("close", agentWorker);

  // A shell has no reply to read.
  const noAgent = await run(["read", worker, "--reply"]);
  expect(noAgent.code).toBe(1);
  expect(noAgent.err).toContain(`no coding agent runs in terminal ${worker}`);

  // A question only the person can answer goes on its task; ls and the board's overview put it first.
  await run(["board", "update", "T3", "--ask", "Keep the old page for a release?"], undefined, asLead);
  expect((await taskOf("T3"))?.ask).toBe("Keep the old page for a release?");
  const asking = "Waiting for the person to decide:\n  T3 Login page: Keep the old page for a release?";
  expect((await run(["ls"], undefined, asLead)).out).toContain(asking);
  const overview = (await run(["board", "status"], undefined, asLead)).out;
  expect(overview).toMatch(/^Login refactor \(tab "Project"\): 6 tasks: /);
  expect(overview).toContain(asking);
  expect(overview).toContain("T4 Migration: terminal ffffffff: closed");
  expect(overview).toContain("note: refresh API merged");
  await run(["board", "update", "T3", "--ask", ""], undefined, asLead);
  expect((await taskOf("T3"))?.ask).toBeUndefined();

  // The board is the server's: a file made before a worker's change would undo it, and is refused.
  const file = await cli("board", "show", "--tab", "Project");
  await run(["board", "update", "T3", "--note", "page half done"], undefined, asWorker);
  const stale = await run(["board", "set", "-"], file, asLead);
  expect(stale.code).toBe(1);
  expect(stale.err).toContain("the board changed since this file was made");
  expect(stale.err).toMatch(new RegExp(`T3 \\(changed \\S+ from terminal ${worker}\\) would be changed back`));
  expect((await taskOf("T3"))?.note).toBe("page half done");
  // The same for a file that does not say which board it was made from.
  const bare = JSON.stringify({ title: "Login refactor", tasks: (JSON.parse(file) as { tasks: unknown[] }).tasks });
  expect((await run(["board", "set", "-"], bare, asLead)).code).toBe(1);
  // Made from the board as it is, it is set; and --force sets anything.
  const fresh = JSON.parse(await cli("board", "show", "--tab", "Project")) as { version: number; tasks: Array<{ id: string; note?: string }> };
  expect(fresh.version).toEqual(expect.any(Number));
  fresh.tasks.find((task) => task.id === "T3")!.note = "the lead's word";
  expect((await run(["board", "set", "-"], JSON.stringify(fresh), asLead)).code).toBe(0);
  expect((await taskOf("T3"))?.note).toBe("the lead's word");
  await run(["board", "update", "T3", "--note", "the worker's again"], undefined, asWorker);
  expect((await run(["board", "set", "--force", "-"], JSON.stringify(fresh), asLead)).code).toBe(0);
  expect((await taskOf("T3"))?.note).toBe("the lead's word");

  // One task removed, but not one another waits for.
  const held = await run(["board", "rm", "T3"], undefined, asLead);
  expect(held.code).toBe(1);
  expect(held.err).toContain('the task was not removed: T5 waits for "T3"');
  await run(["board", "update", "T7", "--status", "todo", "--title", "Scratch"], undefined, asLead);
  expect((await run(["board", "rm", "T7"], undefined, asLead)).out.trim()).toMatch(/^T7 removed; board of "Project": 6 tasks/);
  expect((await run(["board", "rm", "T7"], undefined, asLead)).err).toContain('there is no task "T7" on the board');

  // A worker's question is for its lead: on the board, listed apart from what waits for the person,
  // and the lead's own question is the person's.
  await run(["board", "update", "T3", "--ask", "Old page: delete or redirect?"], undefined, asWorker);
  expect(await taskOf("T3")).toMatchObject({ ask: "Old page: delete or redirect?", askBy: worker });
  await run(["board", "update", "T5", "--ask", "Ship before the freeze?"], undefined, asLead);
  expect((await taskOf("T5"))?.askBy).toBe(lead);
  const both = (await run(["ls"], undefined, asLead)).out;
  expect(both).toContain("Waiting for the person to decide:\n  T5 Docs: Ship before the freeze?");
  expect(both).toContain(`Workers ask the lead (answer, then close the question: board update ID --ask ""):\n  T3 Login page (terminal ${worker}): Old page: delete or redirect?`);
  const asked = (await run(["board", "status"], undefined, asLead)).out;
  expect(asked).toContain(`asks the lead (terminal ${worker}): Old page: delete or redirect?`);
  expect(asked).toContain("asks the person: Ship before the freeze?");
  // A change of something else leaves who asked as it was; the lead asking it again makes it the person's.
  await run(["board", "update", "T3", "--note", "waiting"], undefined, asLead);
  expect((await taskOf("T3"))?.askBy).toBe(worker);
  await run(["board", "update", "T3", "--ask", "Old page: delete, or redirect for a release?"], undefined, asLead);
  expect((await taskOf("T3"))?.askBy).toBe(lead);
  for (const id of ["T3", "T5"]) await run(["board", "update", id, "--ask", ""], undefined, asLead);
  expect((await taskOf("T3"))?.askBy).toBeUndefined();

  // What the overview points out besides: a task in progress that names no terminal, and a
  // terminal still open whose tasks are all done.
  await run(["board", "update", "T3", "--session", ""], undefined, asLead);
  await run(["board", "update", "T2", "--status", "done"], undefined, asLead);
  const pointed = (await run(["board", "status"], undefined, asLead)).out;
  expect(pointed).toContain("In progress, but naming no terminal (if one works on it: board update ID --session TERMINAL):\n  T3 Login page");
  expect(pointed).toContain(`Their tasks are done, their terminal is still open (if it is no longer needed: spectraweaver close ID):\n  terminal ${worker}: shell  ✓ T2`);

  // A direction given up is dropped: it stays on the board with why, is over as a done task is,
  // and its terminal can be closed with it.
  await run(["board", "update", "T9", "--status", "wip", "--title", "Distillation"], undefined, asLead);
  const forDropped = (await run(["new", "--task", "T9", "--cwd", project], undefined, asLead)).out.trim();
  const dropped = await run(["board", "update", "T9", "--status", "dropped", "--note", "worse than fine-tuning", "--close-terminal"], undefined, asLead);
  expect(dropped.out).toMatch(/^T9 dropped; board of "Project": \d+ tasks: .*1 dropped\nterminal \S+ closed\n$/);
  expect(await taskOf("T9")).toMatchObject({ status: "dropped", note: "worse than fine-tuning" });
  await eventually(() => session(forDropped), (found) => found === undefined, "the dropped task's terminal closed");
  expect((await run(["board", "update", "T9", "--status", "abandoned"], undefined, asLead)).err).toContain("must be one of todo, wip, done, blocked, dropped");
  await run(["board", "rm", "T9"], undefined, asLead);

  // A terminal made for a task: the task names it, and is in progress if it was to do.
  await run(["board", "update", "T8", "--status", "todo", "--title", "Cleanup"], undefined, asLead);
  const forTask = (await run(["new", "--task", "T8", "--cwd", project], undefined, asLead)).out.trim();
  expect(await taskOf("T8")).toMatchObject({ status: "wip", session: forTask });
  const noTask = await run(["new", "--task", "T99", "--cwd", project], undefined, asLead);
  expect([noTask.code, noTask.out]).toEqual([1, ""]);
  expect(noTask.err).toContain('there is no task "T99" on the board of "Project"');
  // Done, and its terminal closed with it; not a terminal another task not done still names, nor the lead's.
  const closing = await run(["board", "update", "T8", "--status", "done", "--close-terminal"], undefined, asLead);
  expect(closing.out).toContain(`terminal ${forTask} closed`);
  await eventually(() => session(forTask), (found) => found === undefined, "the task's terminal closed");
  const spare = (await run(["new", "--cwd", project], undefined, asLead)).out.trim();
  await run(["board", "update", "T8", "--status", "wip", "--session", spare], undefined, asLead);
  await run(["board", "update", "T9", "--status", "wip", "--session", spare, "--title", "More"], undefined, asLead);
  const shared = await run(["board", "rm", "T8", "--close-terminal"], undefined, asLead);
  expect(shared.err).toBe(`note: terminal ${spare} was not closed: T9 names it too and is not done\n`);
  expect((await session(spare))?.id).toBe(spare);
  expect((await run(["board", "update", "T9", "--status", "wip", "--close-terminal"], undefined, asLead)).err).toContain("--close-terminal goes with --status done");
  const lastOne = await run(["board", "rm", "T9", "--close-terminal"], undefined, asLead);
  expect(lastOne.out).toContain(`terminal ${spare} closed`);
  await eventually(() => session(spare), (found) => found === undefined, "the removed task's terminal closed");

  // Keys by name: ctrl- and a letter, so an input line can be cleared (ctrl-u).
  expect((await run(["send", worker, "--key", "ctrl-u"], undefined, asLead)).code).toBe(0);
  expect((await run(["send", worker, "--key", "ctrl-1"], undefined, asLead)).err).toContain("ctrl- and a letter such as ctrl-c or ctrl-u");

  // The guides, for the coordinating agent and for its workers.
  expect((await run(["guide"])).out).toContain("spectraweaver guide lead");
  expect((await run(["guide", "lead"])).out).toContain("Something must wake you.");
  expect((await run(["guide", "worker"])).out).toContain("Nobody reads your terminal.");
  expect((await run(["guide", "boss"])).err).toContain("there is a guide for lead and for worker");

  // Mistakes are refused with what to write instead, and the board stays as it was.
  const wrong = await run(["board", "set", "-"], JSON.stringify([{ id: "T9", status: "review" }]), asLead);
  expect(wrong.code).toBe(1);
  expect(wrong.err).toContain('the board was not set: task "T9": "status" must be one of todo, wip, done, blocked');
  const shownBoard = JSON.parse(await cli("board", "show", "--tab", "project")) as { tasks: unknown[] };
  expect(shownBoard.tasks).toHaveLength(6);
  const nowhere = await run(["board", "show"]);
  expect(nowhere.code).toBe(1);
  expect(nowhere.err).toContain("say which tab");

  expect((await cli("board", "clear", "--tab", "Project")).trim()).toBe('"Project" has no board now');
  const cleared = (await listing()).tabs.find((candidate) => candidate.id === tab.id)!;
  expect(cleared.board).toBeUndefined();
  expect(cleared.boardWindow?.open).toBe(false);
  // Without the board, the windows it would have brought back come out.
  expect((await session(worker))?.hidden).toBeUndefined();
  expect((await session(quiet))?.hidden).toBeUndefined();
  for (const id of [lead, worker, quiet, shown]) await cli("close", id);
}, 60_000);

test("a wait on the board is told once a task's terminal stops working, not while it stays stopped", () => {
  const board: Board = { tasks: [{ id: "T1", title: "Train", status: "wip", session: "w1" }], updatedAt: 0 };
  const doing = (activity: AgentActivity) => new Map([["w1", { id: "w1", agent: { name: "claude", activity } } as SessionView]]);
  const busy = new Map<string, number | null>();
  const told = "T1 in progress, but its terminal w1 is no longer working: claude idle (what it last said: spectraweaver read w1 --reply)";
  // Stopped already when the wait began: a wait in a loop is not woken again and again.
  expect(stoppedWorking(board, doing("idle"), busy, 0)).toEqual([]);
  expect(stoppedWorking(board, doing("idle"), busy, 60_000)).toEqual([]);
  // Between two turns for a moment: not stopped.
  expect(stoppedWorking(board, doing("working"), busy, 61_000)).toEqual([]);
  expect(stoppedWorking(board, doing("idle"), busy, 62_000)).toEqual([]);
  expect(stoppedWorking(board, doing("working"), busy, 63_000)).toEqual([]);
  // Stopped, and staying so: told once.
  expect(stoppedWorking(board, doing("idle"), busy, 64_000)).toEqual([]);
  expect(stoppedWorking(board, doing("idle"), busy, 64_000 + STALL_SETTLE_MS)).toEqual([told]);
  expect(stoppedWorking(board, doing("idle"), busy, 70_000 + STALL_SETTLE_MS)).toEqual([]);
  // Closed: told at once.
  expect(stoppedWorking(board, doing("working"), busy, 80_000)).toEqual([]);
  expect(stoppedWorking(board, new Map(), busy, 81_000)).toEqual(["T1 in progress, but its terminal w1 is no longer working: it closed"]);
});

test("ls from a terminal lists its own tab, and says how many it leaves out; --all lists every tab", async () => {
  const here = (await cli("new", "--tab", "Here", "--cwd", project)).trim();
  const there = (await cli("new", "--tab", "There", "--cwd", project)).trim();
  const fromHere = { SPECTRAWEAVER_SESSION_ID: here };
  const scoped = (await run(["ls"], undefined, fromHere)).out;
  expect(scoped).toContain(here);
  expect(scoped).not.toContain(there);
  expect(scoped.split("\n").slice(0, 3)).toEqual([`Tab "Here" (this terminal's tab): 1 terminal`, `${here}*  shell  ${project}`, "(* is this terminal)"]);
  expect(scoped).toMatch(/\(only this terminal's tab; \d+ more terminals? (is|are) in (another tab|\d+ other tabs): --all lists them\)/);
  const json = JSON.parse((await run(["ls", "--json"], undefined, fromHere)).out) as { sessions: SessionView[]; tabs: TabView[]; elsewhere: number };
  expect(json.sessions.map((session) => session.id)).toEqual([here]);
  expect(json.tabs.map((tab) => tab.name)).toEqual(["Here"]);
  expect(json.elsewhere).toBeGreaterThan(0);
  // Every tab under its name, this terminal's own first and said to be so.
  const everything = (await run(["ls", "--all"], undefined, fromHere)).out;
  expect(everything.startsWith(`Tab "Here" (this terminal's tab): 1 terminal\n${here}*`)).toBe(true);
  expect(everything).toContain(`\n\nTab "There": 1 terminal\n${there}   shell`);

  // whoami: this terminal, its tab, and that the others are not its tab's.
  const who = (await run(["whoami"], undefined, fromHere)).out.split("\n");
  expect(who[0]).toBe(`terminal ${here}, in tab "Here"`);
  expect(who[1]).toMatch(/^this tab has 1 terminal; (another tab has|\d+ other tabs have) \d+ more$/);
  expect(who[2]).toBe("this tab has no board");
  const whoJson = JSON.parse((await run(["whoami", "--json"], undefined, fromHere)).out) as { terminal: string; tab: { name: string; terminals: number }; elsewhere: number };
  expect([whoJson.terminal, whoJson.tab.name, whoJson.tab.terminals]).toEqual([here, "Here", 1]);
  expect(whoJson.elsewhere).toBeGreaterThan(0);
  const nowhere = await run(["whoami"]);
  expect(nowhere.code).toBe(1);
  expect(nowhere.err).toContain("this is not a SpectraWeaver terminal");
  expect((await run(["whoami"], undefined, { SPECTRAWEAVER_SESSION_ID: "00000000" })).err).toContain("which the server does not know");

  // A command given another tab's terminal says so; one given its own tab's, or its own, does not.
  const note = `note: ${there} is in tab "There", not in this terminal's tab "Here"\n`;
  expect((await run(["read", there], undefined, fromHere)).err).toBe(note);
  expect((await run(["send", there, "--no-enter", "x"], undefined, fromHere)).err).toBe(note);
  expect((await run(["banner", there, "theirs"], undefined, fromHere)).err).toBe(note);
  expect((await run(["read", here], undefined, fromHere)).err).toBe("");
  expect((await run(["read", there])).err).toBe("");
  const sibling = (await run(["new", "--cwd", project], undefined, fromHere)).out.trim();
  expect((await run(["send", sibling, "--no-enter", "x"], undefined, fromHere)).err).toBe("");
  // Closing ends what runs there, and a note after the fact came too late: refused, unless meant.
  const refused = await run(["close", there], undefined, fromHere);
  expect([refused.code, refused.err]).toEqual([
    1,
    `${there} is in tab "There", not in this terminal's tab "Here": not closed. If it is the one meant: spectraweaver close ${there} --other-tab\n`,
  ]);
  expect((await listing()).sessions.some((session) => session.id === there)).toBe(true);
  const closed = await run(["close", there, "--other-tab"], undefined, fromHere);
  expect([closed.code, closed.err]).toEqual([0, note]);
  await cli("close", sibling);

  // A terminal made where no terminal's tab says where it goes: it says where it went.
  const stray = await run(["new", "--cwd", project]);
  expect(stray.err).toMatch(/^note: created in the first tab, "[^"]+": this is not a SpectraWeaver terminal, whose tab it would join; --tab NAME says where\n$/);
  await cli("close", stray.out.trim());
  // A tab name no tab has makes a tab, and says so: a mistyped name made one without a word.
  const mistypedTab = await run(["new", "--tab", "Thre", "--cwd", project]);
  expect(mistypedTab.err).toMatch(/^note: there was no tab "Thre": it was made\. The tabs before: .*"There"/);
  await cli("close", mistypedTab.out.trim());
  // Ending every terminal of every tab is not done on one word from inside one of them.
  const endAll = await run(["down", "--all"], undefined, fromHere);
  expect([endAll.code, endAll.out]).toEqual([1, ""]);
  expect(endAll.err).toContain("That is the person's to decide: ask them.");
  expect((await listing()).sessions.some((session) => session.id === here)).toBe(true);
  const placed = await run(["new", "--tab", "There", "--cwd", project]);
  expect(placed.err).toBe("");
  const other = placed.out.trim();
  expect((await run(["ls", "--tab", "there"], undefined, fromHere)).out).toBe(`Tab "There": 1 terminal\n${other}   shell  ${project}\n`);
  expect((await run(["ls", "--tab", "There", "--all"], undefined, fromHere)).err).toContain("--tab or --all, not both");
  // Outside SpectraWeaver's terminals: every tab, none of them its own.
  const outside = await cli("ls");
  expect(outside).toContain('Tab "There": 1 terminal');
  expect(outside).not.toContain("this terminal's tab");
  for (const id of [here, other]) await cli("close", id);
});

test("commands say plainly what is wrong", async () => {
  const missing = await run(["read", "ffffffff"]);
  expect(missing.code).toBe(1);
  expect(missing.err).toContain("no such terminal: ffffffff");
  const send = await run(["send", "ffffffff", "hello"]);
  expect(send.code).toBe(1);
  expect(send.err).toContain("no such terminal: ffffffff");
  const key = await run(["send", "ffffffff", "--key", "hyperspace"]);
  expect(key.err).toContain("unknown key: hyperspace");
  const dashes = await run(["send", "ffffffff", "git", "push", "--force"]);
  expect(dashes.err).toContain("unknown option --force; to pass text that starts with --, put -- before the text");
  // An option a command does not take: said in a line, with those it takes; not followed by the whole usage.
  const stray = await run(["ls", "--wide"]);
  expect([stray.code, stray.err]).toEqual([1, "unknown option --wide (this command takes --json, --tab, --all); `spectraweaver help` lists every command\n"]);
  // A name given to ls without --tab is not quietly ignored.
  expect((await run(["ls", "Project"])).err).toBe('usage: spectraweaver ls [--json] [--tab NAME | --all] (for one tab: --tab "Project")\n');
  // Asking for help runs nothing; an argument a command does not take is refused.
  const help = await run(["down", "-h"]);
  expect(help.code).toBe(0);
  expect(help.out).toContain("Usage:");
  expect((await run(["board", "set", "--help"])).out).toContain("spectraweaver board: the task board of a tab");
  const extra = await run(["token", "extra"]);
  expect(extra.code).toBe(1);
  expect(extra.err).toContain('spectraweaver token takes no argument "extra"');
  expect((await run(["board", "sett"])).err).toContain("unknown board command: sett");
}, 30_000);
