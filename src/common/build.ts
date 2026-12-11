// Copyright 2026 The SpectraWeaver Authors
// SPDX-License-Identifier: Apache-2.0
// Part of SpectraWeaver: https://github.com/YangXu1990uiuc/spectraweaver

// Which copy of the program this is: its version and the commit it runs from, "0.1.0+184d712".
// A version alone does not tell two pulls of a checkout apart, and that is how SpectraWeaver is
// updated; the commit needs no one to keep it up. The daemon and the server each say theirs as
// they start, so `spectraweaver status` can tell when what runs is older than the code the
// commands run from, and whether its own part of the code changed since.

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { VERSION } from "./version.ts";

// Set when a single-file binary is built (scripts/build.ts), where there is no checkout to ask.
declare const SPECTRAWEAVER_COMMIT: string | undefined;

/** The checkout this source runs from (src/common/build.ts -> ../..); meaningless in a built binary. */
export const CHECKOUT = resolve(import.meta.dir, "..", "..");

/**
 * The commit a checkout is at, short, read from its .git without running git (every command
 * would pay for that); undefined if it is not a checkout or its .git says nothing readable.
 */
export function commitOf(root: string): string | undefined {
  try {
    let gitDir = join(root, ".git");
    // A worktree's .git is a file that names its directory.
    if (statSync(gitDir).isFile()) {
      const named = /^gitdir: (.+)$/m.exec(readFileSync(gitDir, "utf8"))?.[1]?.trim();
      if (!named) return undefined;
      gitDir = isAbsolute(named) ? named : resolve(root, named);
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    if (!ref) return short(head);
    // A worktree keeps its branches in the repository's own directory.
    const common = existsSync(join(gitDir, "commondir")) ? resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()) : gitDir;
    for (const dir of [gitDir, common]) {
      if (existsSync(join(dir, ref))) return short(readFileSync(join(dir, ref), "utf8").trim());
    }
    const packed = join(common, "packed-refs");
    if (!existsSync(packed)) return undefined;
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const [hash, name] = line.split(" ");
      if (name === ref && hash) return short(hash);
    }
  } catch {
    // not a checkout
  }
  return undefined;
}

function short(hash: string): string | undefined {
  return /^[0-9a-f]{7,64}$/.test(hash) ? hash.slice(0, 7) : undefined;
}

/** The commit this program runs from, or was built from. */
export const COMMIT: string | undefined = typeof SPECTRAWEAVER_COMMIT === "string" && SPECTRAWEAVER_COMMIT ? SPECTRAWEAVER_COMMIT : commitOf(CHECKOUT);

/** "0.1.0+184d712"; the version alone where the commit cannot be told. */
export const BUILD: string = COMMIT ? `${VERSION}+${COMMIT}` : VERSION;

/** The commit a build names ("0.1.0+184d712" -> "184d712"); undefined for one that names none. */
export function commitIn(build: string | undefined): string | undefined {
  return build?.includes("+") ? build.slice(build.indexOf("+") + 1) || undefined : undefined;
}

/**
 * The files under `paths` that differ between a commit and the checkout as it is now, edits not
 * committed included; undefined if that cannot be told (no checkout, no git, a commit it does not
 * have). It is what says whether a daemon or a server started from that commit runs code that
 * has changed since, which a difference in commits alone does not: most commits touch neither.
 */
export function changedSince(commit: string, paths: string[], root = CHECKOUT): string[] | undefined {
  try {
    if (!existsSync(join(root, ".git"))) return undefined;
    const result = Bun.spawnSync(["git", "-C", root, "diff", "--name-only", commit, "--", ...paths], { stdout: "pipe", stderr: "ignore" });
    if (result.exitCode !== 0) return undefined;
    return result.stdout.toString().split("\n").filter(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * The source files a part of the program is made of: its entry and all it imports, by path from
 * the checkout. What has to change for a restart of that part to matter: the daemon runs a
 * handful of files, and most commits touch none of them.
 */
export function codeOf(entry: string, root = CHECKOUT): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    let source: string;
    try {
      source = readFileSync(join(root, file), "utf8");
    } catch {
      return;
    }
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = join(file, "..", match[1]!);
      if (/\.(ts|json)$/.test(target)) visit(target);
    }
  };
  visit(entry);
  return [...seen].sort();
}

/** The daemon's code, and the server's (with the page it serves); the packages both run on. */
export const daemonCode = (root = CHECKOUT): string[] => [...code("src/daemon/daemon.ts", root), "bun.lock"];
export const serverCode = (root = CHECKOUT): string[] => [...code("src/server/server.ts", root), "src/web", "bun.lock"];

/** Without package.json, which every part reads its version from and every release changes: the packages are in bun.lock. */
function code(entry: string, root: string): string[] {
  return codeOf(entry, root).filter((file) => file !== "package.json");
}

/**
 * What to say of a daemon or server that runs older code than the commands do; undefined if it
 * runs the same, or nothing of its own code has changed since it started. A different commit is
 * not enough to say so: most commits change neither, and a restart that changes nothing is a
 * restart for nothing. `code` is the files it is made of.
 */
export function behindNote(what: string, build: string | undefined, code: string[], root = CHECKOUT, mine = BUILD): string | undefined {
  if (build === mine) return undefined;
  const commit = commitIn(build);
  const changed = commit ? changedSince(commit, code, root) : undefined;
  if (changed === undefined) {
    // No commit to compare (started before builds named one, or a built binary): only that they differ is known.
    return `note:   the ${what} was started from ${build ? `v${build}` : "an earlier version"}, not from the code these commands run (v${mine}).`;
  }
  if (changed.length === 0) return undefined;
  const files = changed.length > 6 ? `${changed.slice(0, 6).join(", ")} and ${changed.length - 6} more` : changed.join(", ");
  return `note:   the ${what} runs older code: ${changed.length} of its files changed since it started (${files}).`;
}
