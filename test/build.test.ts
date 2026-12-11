// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { behindNote, BUILD, changedSince, codeOf, commitIn, commitOf, daemonCode, serverCode } from "../src/common/build.ts";
import { VERSION } from "../src/common/version.ts";

const root = mkdtempSync(join(tmpdir(), "sw-build-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const HASH = "184d712aa5bd1e3a7a1b6f0b1c2d3e4f5a6b7c8d";

function checkout(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), contents);
  }
  return dir;
}

test("the commit a checkout is at is read from its .git, however that keeps it", () => {
  expect(commitOf(checkout("branch", { ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": `${HASH}\n` }))).toBe("184d712");
  expect(commitOf(checkout("packed", { ".git/HEAD": "ref: refs/heads/main\n", ".git/packed-refs": `# pack-refs\n${"0".repeat(40)} refs/heads/other\n${HASH} refs/heads/main\n` }))).toBe("184d712");
  expect(commitOf(checkout("detached", { ".git/HEAD": `${HASH}\n` }))).toBe("184d712");
  // A worktree's .git is a file naming its directory, and its branches are kept in the repository's.
  const main = checkout("repo", { ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/topic": `${HASH}\n`, ".git/worktrees/wt/HEAD": "ref: refs/heads/topic\n", ".git/worktrees/wt/commondir": "../..\n" });
  expect(commitOf(checkout("wt", { ".git": `gitdir: ${join(main, ".git", "worktrees", "wt")}\n` }))).toBe("184d712");
  // Not a checkout, or one whose .git says nothing readable: not known, and nothing is made up.
  expect(commitOf(checkout("plain", { "README.md": "x" }))).toBeUndefined();
  expect(commitOf(checkout("odd", { ".git/HEAD": "ref: refs/heads/gone\n" }))).toBeUndefined();
  expect(commitOf(checkout("junk", { ".git/HEAD": "not a hash\n" }))).toBeUndefined();
});

test("this copy says its version and, from a checkout, its commit", () => {
  expect(BUILD.startsWith(VERSION)).toBe(true);
  expect(commitIn("0.1.0+184d712")).toBe("184d712");
  expect(commitIn("0.1.0")).toBeUndefined();
  expect(commitIn(undefined)).toBeUndefined();
});

test("the daemon and the server are each made of their own files", () => {
  const daemon = daemonCode();
  expect(daemon).toContain("src/daemon/daemon.ts");
  expect(daemon).toContain("src/daemon/engine.ts");
  expect(daemon).toContain("src/common/protocol.ts");
  // Not the server's, the page's or the commands': a change there is no reason to restart the daemon.
  expect(daemon.filter((file) => /^src\/(server|web)\/|^src\/[a-z-]+\.ts$/.test(file))).toEqual([]);
  // Nor package.json, which every release changes for its version: the packages are in bun.lock.
  expect(daemon).not.toContain("package.json");
  const server = serverCode();
  expect(server).toContain("src/server/status.ts");
  expect(server).toContain("src/web");
  expect(server).not.toContain("src/daemon/daemon.ts");
  expect(codeOf("src/common/words.ts")).toEqual(["src/common/protocol.ts", "src/common/words.ts"]);
});

test("a daemon or server is said to run older code only when its own code has changed since", () => {
  const dir = checkout("live", { "src/daemon.ts": "one\n", "src/server.ts": "one\n" });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  const started = git("rev-parse", "--short=7", "HEAD");
  writeFileSync(join(dir, "src/server.ts"), "two\n");
  git("commit", "-q", "-am", "two");
  const now = `0.1.0+${git("rev-parse", "--short=7", "HEAD")}`;
  expect(changedSince(started, ["src/daemon.ts"], dir)).toEqual([]);
  expect(changedSince(started, ["src/server.ts"], dir)).toEqual(["src/server.ts"]);
  // The same copy: nothing to say. Another commit, and none of its files touched: nothing either.
  expect(behindNote("daemon", now, ["src/daemon.ts"], dir, now)).toBeUndefined();
  expect(behindNote("daemon", `0.1.0+${started}`, ["src/daemon.ts"], dir, now)).toBeUndefined();
  expect(behindNote("server", `0.1.0+${started}`, ["src/server.ts"], dir, now)).toBe("note:   the server runs older code: 1 of its files changed since it started (src/server.ts).");
  // An edit not committed yet is what the commands run too.
  writeFileSync(join(dir, "src/daemon.ts"), "edited\n");
  expect(behindNote("daemon", `0.1.0+${started}`, ["src/daemon.ts"], dir, now)).toContain("1 of its files changed");
  // Started before builds named a commit, or from a commit this checkout does not have: only that they differ is known.
  expect(behindNote("server", undefined, ["src/server.ts"], dir, now)).toBe(`note:   the server was started from an earlier version, not from the code these commands run (v${now}).`);
  expect(behindNote("server", "0.0.9+0000000", ["src/server.ts"], dir, now)).toContain("was started from v0.0.9+0000000");
});
