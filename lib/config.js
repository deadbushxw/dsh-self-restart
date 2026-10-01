/**
 * Configuration: defaults, one optional file, and the rules that reject nonsense.
 *
 * The plugin deliberately declares no dependencies and no Schemastery `Config`
 * schema. Both would work, but both drag a second copy of a Host runtime package
 * into the profile: a plugin resolves its own `import`s, so anything it imports
 * from `@deepseek-ai/*` is a *different* module instance from the one DSH is
 * running, and constants and `instanceof` checks silently disagree across that
 * boundary. This plugin registers tools through the plain object shape
 * `ctx.tools.register` accepts, and validates its own settings here.
 *
 * The consequence is spelled out in README.md: there is no settings *page*
 * rendered from a schema. Configuration is the row's `config` block plus one
 * optional JSON file this plugin reads while DSH runs, and the schema below is
 * the contract both are checked against.
 *
 * @module dsh-self-restart/config
 */

import { readFileSync, statSync } from 'node:fs';

/** Milliseconds in one day. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Every setting, its default, and its accepted type.
 *
 * `kind` is the whole validation vocabulary; anything not described here is not a
 * setting, and a key that is not described is reported rather than ignored
 * silently, because a mistyped key is the failure mode that costs an hour.
 */
export const SHAPE = {
  enabled: { kind: 'boolean', default: true },

  restart: {
    appPath: { kind: 'string', default: '' },
    appArgs: { kind: 'stringList', default: [] },
    appCwd: { kind: 'string', default: '' },
    port: { kind: 'port', default: 0 },
    readyMode: { kind: 'enum', values: ['turn-end', 'immediate'], default: 'turn-end' },
    closeMode: { kind: 'enum', values: ['graceful-then-force', 'force'], default: 'graceful-then-force' },
    primitive: { kind: 'enum', values: ['auto', 'detached', 'wmi', 'scheduled-task'], default: 'auto' },
    powershellPath: { kind: 'string', default: '' },
    allowScheduledTask: { kind: 'boolean', default: false },
    gracefulMs: { kind: 'duration', default: 15_000, min: 1_000, max: 600_000 },
    deadlineMs: { kind: 'duration', default: 90_000, min: 1_000, max: 3_600_000 },
    bootMs: { kind: 'duration', default: 120_000, min: 1_000, max: 3_600_000 },
    ttlMs: { kind: 'duration', default: DAY_MS, min: 60_000, max: 30 * DAY_MS },
  },

  resume: {
    enabled: { kind: 'boolean', default: true },
    locale: { kind: 'enum', values: ['auto', 'en', 'zh'], default: 'auto' },
  },

  guard: {
    refuseWhenOthersAreActive: { kind: 'boolean', default: true },
    activeWindowMs: { kind: 'duration', default: 120_000, min: 0, max: 3_600_000 },
  },

  watchdog: {
    // How long a queued ticket may sit undelivered before the next generation
    // stops retrying it. Independent of `restart.ttlMs`, which is about how long
    // the request itself stays meaningful.
    retryCooldownMs: { kind: 'duration', default: 5_000, min: 0, max: 600_000 },
  },

  ui: {
    reloadButton: { kind: 'boolean', default: true },
    statusInToolOnly: { kind: 'boolean', default: false },
  },

  staleness: {
    clientChanges: { kind: 'enum', values: ['auto', 'reload-ui', 'none'], default: 'auto' },
  },
};

/**
 * Build the default settings object from {@link SHAPE}.
 *
 * @returns a fresh, deeply-writable copy
 */
export function defaultConfig() {
  const build = (node) => {
    const result = {};
    for (const [key, spec] of Object.entries(node)) {
      if (spec.kind === undefined) result[key] = build(spec);
      else result[key] = structuredClone(spec.default);
    }
    return result;
  };
  return build(SHAPE);
}

/**
 * Validate and merge one candidate layer over a base.
 *
 * Unknown keys and wrong-typed values are collected as issues and skipped, so one
 * bad field never discards an otherwise usable configuration. That matters more
 * here than in a plugin whose worst case is a missed notification: the settings
 * this validates decide which process gets killed.
 *
 * @param base - the object to merge onto; mutated and returned
 * @param node - the matching part of {@link SHAPE}
 * @param candidate - the layer
 * @param prefix - dotted path, for issue messages
 * @param issues - collected problems
 * @returns the merged object
 */
export function mergeLayer(base, node, candidate, prefix = '', issues = []) {
  if (candidate === null || candidate === undefined) return base;
  if (typeof candidate !== 'object' || Array.isArray(candidate)) {
    issues.push(`${prefix || '(root)'} must be an object`);
    return base;
  }
  for (const [key, value] of Object.entries(candidate)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    const spec = node[key];
    if (spec === undefined) {
      issues.push(`${path} is not a setting`);
      continue;
    }
    if (spec.kind === undefined) {
      if (typeof base[key] !== 'object' || base[key] === null) base[key] = {};
      mergeLayer(base[key], spec, value, path, issues);
      continue;
    }
    const coerced = coerce(spec, value);
    if (coerced.ok) base[key] = coerced.value;
    else issues.push(`${path}: ${coerced.error}`);
  }
  return base;
}

/**
 * Check one value against one setting specification.
 *
 * @param spec - a leaf entry from {@link SHAPE}
 * @param value - the candidate
 * @returns `{ ok: true, value }` or `{ ok: false, error }`
 */
export function coerce(spec, value) {
  switch (spec.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, value } : { ok: false, error: `expected true or false, got ${describe(value)}` };
    case 'string':
      return typeof value === 'string' ? { ok: true, value: value.trim() } : { ok: false, error: `expected a string, got ${describe(value)}` };
    case 'stringList':
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        return { ok: false, error: `expected an array of strings, got ${describe(value)}` };
      }
      return { ok: true, value: [...value] };
    case 'port':
      if (value === 0 || value === null) return { ok: true, value: 0 };
      if (!Number.isInteger(value) || value < 1 || value > 65535) return { ok: false, error: `expected a TCP port or 0 to mean "discover it", got ${describe(value)}` };
      return { ok: true, value };
    case 'duration':
      if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
        return { ok: false, error: `expected an integer number of milliseconds between ${spec.min} and ${spec.max}, got ${describe(value)}` };
      }
      return { ok: true, value };
    case 'enum':
      return spec.values.includes(value) ? { ok: true, value } : { ok: false, error: `expected one of ${spec.values.map((entry) => JSON.stringify(entry)).join(', ')}, got ${describe(value)}` };
    default:
      return { ok: false, error: `unknown setting kind ${JSON.stringify(spec.kind)}` };
  }
}

/**
 * Describe a rejected value for an issue message, without dumping a whole object.
 *
 * @param value - the candidate
 * @returns a short description
 */
function describe(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array of ${value.length}`;
  if (typeof value === 'object') return 'an object';
  return `${typeof value} ${JSON.stringify(value)}`;
}

/**
 * Merge a candidate over the defaults.
 *
 * @param candidate - the layer
 * @param base - the object to merge onto, defaults when omitted
 * @returns `{ config, issues, unknownKeys }`
 */
export function normalizeConfig(candidate, base = defaultConfig()) {
  const issues = [];
  const config = mergeLayer(base, SHAPE, candidate ?? {}, '', issues);
  return { config, issues };
}

/**
 * Read a configuration file, distinguishing "absent" from "broken".
 *
 * @param path - the file
 * @param readFile - injectable read
 * @returns `{ present, value?, error? }`
 */
export function readConfigFile(path, readFile = (target) => readFileSync(target, 'utf8')) {
  let text;
  try {
    text = readFile(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return { present: false };
    return { present: false, error: `cannot read ${path}: ${String(error?.message ?? error)}` };
  }
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { present: true, error: `${path} must contain a JSON object` };
    }
    return { present: true, value };
  } catch (error) {
    return { present: true, error: `${path} is not valid JSON: ${String(error?.message ?? error)}` };
  }
}

/**
 * The effective configuration, re-derived from files that may change while DSH runs.
 *
 * The row layer is read once - it comes from a patch that only a reload can
 * change - while the file layer is re-read whenever its modification time moves,
 * so a user can correct a value and have the next tool call use it. A broken file
 * is reported and then ignored: the last good configuration stays in force, which
 * is strictly better than refusing to restart at all.
 */
export class ConfigStore {
  /**
   * @param options - wiring
   * @param options.rowConfig - the Loader row's `config`
   * @param options.filePath - the optional JSON file, or undefined to skip it
   * @param options.readFile - injectable read
   * @param options.statFile - injectable stat
   * @param options.log - logger
   */
  constructor({ rowConfig, filePath, readFile = (path) => readFileSync(path, 'utf8'), statFile = (path) => statSync(path), log } = {}) {
    this.filePath = filePath;
    this.readFile = readFile;
    this.statFile = statFile;
    this.log = log;

    const row = normalizeConfig(rowConfig);
    this.rowIssues = row.issues;
    this.rowConfig = row.config;
    this.fileIssues = [];
    this.mtimeMs = undefined;
    this.effective = row.config;
    // A problem in the patch layer has to reach the log as well as `dsh_status`:
    // a rejected setting that only shows up if somebody thinks to ask is a
    // setting the user believes is in force.
    for (const issue of this.rowIssues) this.log?.warn?.(`dsh-self-restart: configuration issue: ${issue}`);
    this.reload();
  }

  /**
   * Re-read the file layer if it has changed.
   *
   * The file layer is merged *into a copy of the row layer*, so a file that
   * mentions one nested field leaves its siblings from the patch in place. A
   * shallow spread here would silently discard them, which is the kind of bug a
   * user finds by wondering why their patch setting stopped working.
   *
   * @returns the effective configuration
   */
  reload() {
    if (typeof this.filePath !== 'string' || this.filePath === '') return this.effective;

    let mtimeMs;
    try {
      mtimeMs = this.statFile(this.filePath).mtimeMs;
    } catch {
      mtimeMs = undefined;
    }
    if (mtimeMs === this.mtimeMs) return this.effective;
    this.mtimeMs = mtimeMs;

    const file = readConfigFile(this.filePath, this.readFile);
    this.fileIssues = [];
    if (file.error !== undefined) {
      this.fileIssues.push(file.error);
      this.log?.warn?.(`dsh-self-restart: ignoring its configuration file: ${file.error}`);
      return this.effective;
    }
    if (file.present !== true) {
      this.effective = structuredClone(this.rowConfig);
      return this.effective;
    }

    const merged = normalizeConfig(file.value, structuredClone(this.rowConfig));
    this.fileIssues.push(...merged.issues);
    for (const issue of merged.issues) this.log?.warn?.(`dsh-self-restart: configuration issue: ${issue}`);
    this.effective = merged.config;
    return this.effective;
  }

  /**
   * The effective configuration, refreshed from disk first.
   *
   * @returns the configuration
   */
  get config() {
    return this.reload();
  }

  /**
   * Every issue seen so far, for a status tool.
   *
   * @returns issue messages
   */
  get issues() {
    return [...this.rowIssues, ...this.fileIssues];
  }
}
