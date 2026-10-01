/**
 * "Did my change actually take effect, and what is the cheapest way to make it?"
 *
 * DSH loads plugins in three different ways, and which one applies depends on
 * *what* changed. Getting that wrong costs a restart that was not needed, or -
 * worse - a confident "done" for a change that never loaded. This module owns that
 * judgement as a pure function over a list of changed paths, so the decision is
 * testable and the tool that reports it can also show its reasoning.
 *
 * The classification follows what DSH itself does:
 *
 *   - a rewritten client artifact (`lib/client.js`) is swapped in by
 *     `dsh-client-hmr` without a reload, and by a reload at worst;
 *   - a rewritten Host module (`lib/index.js` and friends) needs a new process,
 *     because Host module watching is off in the shipped composition;
 *   - `package.json` is read once, and the Loader remembers `dsh.client` and
 *     `exports["./client"]` for the lifetime of the process, so touching it always
 *     needs a new process;
 *   - `cordis.patch.yml`, locale files and the icon are loader-visible and
 *     hot-applied;
 *   - a plugin whose client half failed to load is repaired by asking the module
 *     loader to retry its entries, which needs neither a reload nor a restart;
 *   - and if the installed copy has drifted from the source directory, no amount
 *     of reloading helps: the change has to be installed first.
 *
 * @module dsh-self-restart/staleness
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

/**
 * The actions this plugin can take, cheapest first.
 *
 * The order is the contract: `dsh_apply` executes the first one the
 * classification recommends, and never escalates past it without being asked.
 */
export const ACTIONS = ['none', 'entries-retry', 'reload-ui', 'restart'];

/** A fourth outcome that is not an escalation but a precondition. */
export const SYNC = 'sync';

/** Client artifacts: replaced live by `dsh-client-hmr`. */
const CLIENT_ARTIFACT = /^lib\/client(?:\.|$)/u;

/** Host artifacts: a new process is the only way to load a new generation. */
const HOST_ARTIFACT = /^lib\//u;

/** Files that only affect how the bundle is presented or patched, not how it runs. */
const LOADER_VISIBLE = new Set(['cordis.patch.yml']);

/**
 * Normalize a path to forward slashes relative to a package root.
 *
 * @param value - candidate path
 * @returns the normalized path, or undefined when it is not usable
 */
export function normalizePath(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+/u, '');
  if (trimmed === '' || trimmed.includes('\0')) return undefined;
  const normalized = posix.normalize(trimmed);
  if (normalized.startsWith('..')) return undefined;
  return normalized;
}

/**
 * Whether a path belongs to the client half.
 *
 * @param path - normalized path
 * @returns true for a client artifact
 */
export function isClientArtifact(path) {
  return CLIENT_ARTIFACT.test(path);
}

/**
 * Whether a path belongs to the Host half.
 *
 * @param path - normalized path
 * @returns true for a Host module
 */
export function isHostArtifact(path) {
  return HOST_ARTIFACT.test(path) && !isClientArtifact(path);
}

/**
 * Whether a path changes nothing about how the loaded code runs.
 *
 * `tools/` is in this group on purpose: the restarter is launched fresh from disk
 * every time, so editing it takes effect on the next restart without loading
 * anything new into this process.
 *
 * @param path - normalized path
 * @returns true when no action is required
 */
export function isInert(path) {
  return (
    LOADER_VISIBLE.has(path) ||
    path.startsWith('locale/') ||
    path.startsWith('test/') ||
    path.startsWith('tools/') ||
    path.startsWith('.github/') ||
    path === 'icon.svg' ||
    path === 'README.md' ||
    path === 'README.zh.md' ||
    path === 'LICENSE' ||
    path === '.gitignore' ||
    path === '.gitattributes'
  );
}

/**
 * Classify a set of changed paths inside one plugin package.
 *
 * @param options - the observation
 * @param options.paths - changed paths, relative to the package root
 * @param options.entriesFailed - whether the client module loader reported failed entries
 * @param options.diverged - whether the installed copy differs from the source directory
 * @param options.clientChanges - how to treat a client-only change: `auto`, `reload-ui`, or `none`
 * @returns `{ action, reasons, groups }`
 */
export function classifyChanges({ paths = [], entriesFailed = false, diverged = false, clientChanges = 'auto' } = {}) {
  const groups = { client: [], host: [], metadata: [], inert: [], unknown: [] };
  const reasons = [];

  for (const raw of paths) {
    const path = normalizePath(raw);
    if (path === undefined) {
      groups.unknown.push(String(raw));
      continue;
    }
    if (path === 'package.json') groups.metadata.push(path);
    else if (isInert(path)) groups.inert.push(path);
    else if (isClientArtifact(path)) groups.client.push(path);
    else if (isHostArtifact(path)) groups.host.push(path);
    else groups.unknown.push(path);
  }

  if (groups.host.length > 0) {
    reasons.push(
      `${groups.host.length} Host module(s) changed (${preview(groups.host)}): Host module watching is off in the shipped composition, so a new process is the only way to load them`,
    );
  }
  if (groups.metadata.length > 0) {
    reasons.push(
      'package.json changed: the Loader reads it once at load and remembers dsh.client and exports["./client"] for the lifetime of the process',
    );
  }
  if (groups.unknown.length > 0) {
    reasons.push(
      `${groups.unknown.length} path(s) are not part of a plugin layout this tool knows (${preview(groups.unknown)}), so they are treated as needing a restart rather than guessed at`,
    );
  }
  if (groups.client.length > 0) {
    reasons.push(
      `${groups.client.length} client artifact(s) changed (${preview(groups.client)}): dsh-client-hmr swaps them in without a reload`,
    );
  }
  if (groups.inert.length > 0) {
    reasons.push(`${groups.inert.length} path(s) are loader-visible or not loaded at all (${preview(groups.inert)}) and take effect on their own`);
  }
  if (entriesFailed) {
    reasons.push('the client module loader reported failed entries, which the module loader can retry without a reload or a restart');
  }

  const clientOnlyChange = groups.client.length > 0 && groups.host.length === 0 && groups.metadata.length === 0 && groups.unknown.length === 0;

  let action;
  if (diverged) {
    action = SYNC;
    reasons.unshift('the installed copy differs from the source directory, so no reload or restart can pick the change up');
  } else if (entriesFailed && groups.host.length === 0 && groups.metadata.length === 0 && groups.unknown.length === 0) {
    action = 'entries-retry';
  } else if (groups.host.length > 0 || groups.metadata.length > 0 || groups.unknown.length > 0) {
    action = 'restart';
  } else if (clientOnlyChange) {
    action = clientChanges === 'none' ? 'none' : 'reload-ui';
    if (clientChanges !== 'none') {
      reasons.push('a reload is offered because it is the only way to guarantee the page is running the new client bundle');
    }
  } else {
    action = 'none';
  }

  return { action, reasons, groups };
}

/**
 * Render a short, stable preview of a path list for a human-readable reason.
 *
 * @param paths - paths to preview
 * @returns a comma-separated preview, elided past three entries
 */
function preview(paths) {
  const shown = paths.slice(0, 3).join(', ');
  return paths.length > 3 ? `${shown}, +${paths.length - 3} more` : shown;
}

/**
 * One sentence a reader can act on.
 *
 * @param action - result of {@link classifyChanges}
 * @returns the sentence
 */
export function describeAction(action) {
  switch (action) {
    case 'none':
      return 'Nothing needs to be done: the change is already live, or it will be applied by the loader on its own.';
    case 'entries-retry':
      return 'Ask the client module loader to retry its failed entries. No reload and no restart.';
    case 'reload-ui':
      return 'Reload the page. Session history, drafts and any running turn survive it; embedded browser tabs do not.';
    case 'restart':
      return 'Restart DSH: the Host runs in a process that has to be replaced, and this plugin can bring it back and resume the conversation.';
    case SYNC:
      return 'Install the bundle again first: the copy DSH loads is not the copy that was edited.';
    default:
      return 'Unknown action.';
  }
}

/**
 * SHA-256 of a file, or undefined when it cannot be read.
 *
 * @param path - file
 * @returns lowercase hex digest
 */
export function sha256File(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return undefined;
  }
}

/**
 * Hash a named set of files under one directory.
 *
 * A file that is absent is recorded as `null` rather than omitted, because "this
 * expected file is gone" is exactly the observation a restart has to catch.
 *
 * @param dir - directory
 * @param files - relative file names
 * @returns `{ [relative]: sha256 | null }`
 */
export function hashFiles(dir, files) {
  const result = {};
  for (const file of files) {
    const relative = normalizePath(file);
    if (relative === undefined) continue;
    result[relative] = sha256File(join(dir, relative)) ?? null;
  }
  return result;
}

/**
 * Compare a set of files between a source directory and an installed copy.
 *
 * DSH installs a workspace package with pnpm, which hard-links the files instead
 * of copying them. The two directories can therefore be the *same bytes* under two
 * names, and editing the source then editing the installed copy is how the link
 * gets broken. This compares content, not identity, and reports the link state
 * separately so the difference is visible in the evidence.
 *
 * @param options - the comparison
 * @param options.sourceDir - the directory the user edits
 * @param options.installedDir - the directory DSH loads
 * @param options.files - relative file names to compare
 * @returns `{ diverged, deltas, linked }`
 */
export function compareTrees({ sourceDir, installedDir, files }) {
  const deltas = [];
  let linked = true;
  for (const file of files) {
    const relative = normalizePath(file);
    if (relative === undefined) continue;
    const from = join(sourceDir, relative);
    const to = join(installedDir, relative);
    const a = sha256File(from);
    const b = sha256File(to);
    if (a !== b) deltas.push({ file: relative, source: a ?? null, installed: b ?? null });
    if (a !== undefined && b !== undefined && !sameFileIdentity(from, to)) linked = false;
  }
  return { diverged: deltas.length > 0, deltas, linked };
}

/**
 * Whether two paths are the same file on disk, as opposed to equal in content.
 *
 * On Windows this is a file index, which a hard link shares; on POSIX it is the
 * inode. It answers "would editing one change the other", which is a different
 * question from the hashes above and the one pnpm's link mode turns on.
 *
 * @param a - first path
 * @param b - second path
 * @returns true when both paths name the same file
 */
export function sameFileIdentity(a, b) {
  try {
    const left = statSync(a, { bigint: true });
    const right = statSync(b, { bigint: true });
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

/**
 * Fold a list of per-plugin classifications into one answer.
 *
 * The strongest action wins, because the actions are ordered from cheapest to most
 * disruptive and a plan must cover everything in it. `restart` therefore subsumes
 * everything else, which is exactly right: one restart loads every change at once.
 *
 * @param actions - per-plugin actions
 * @returns the action that covers all of them
 */
export function strongest(actions) {
  let best = 'none';
  for (const action of actions) {
    const rank = ACTIONS.indexOf(action);
    if (rank > ACTIONS.indexOf(best)) best = action;
  }
  return best;
}
