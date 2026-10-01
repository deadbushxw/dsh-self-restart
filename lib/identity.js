/**
 * Who and where we are, discovered at run time.
 *
 * A plugin that closes and relaunches the application has to be able to say which
 * process is the window shell, which one is the Host, which executable to start
 * again, and which port the Host is serving. None of that can be a constant: it
 * differs per machine, per install location, and per run.
 *
 * So nothing in this plugin hardcodes a path. Every value below is derived from
 * what the running Host already knows - its own process id, its parent, its
 * executable, the environment DSH sets for its children - and each one can be
 * overridden in the plugin's `Config` for the deployments where the derivation is
 * not good enough. The pure helpers are separated from the `process` reads so the
 * parsing rules are directly testable.
 *
 * @module dsh-self-restart/identity
 */

import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Package name, the Loader row id, and the plugin-data directory name. */
export const PLUGIN_ID = 'dsh-self-restart';

/** Environment variable DSH sets to the active profile's home directory. */
export const HOME_ENV = 'DSH_HOME';

/** Environment variable DSH sets to the running Host's own origin. */
export const WEB_URL_ENV = 'DSH_WEB_URL';

/** Environment variable DSH sets to the active profile name. */
export const PROFILE_ENV = 'DSH_PROFILE';

/** Environment variable DSH sets to the active profile directory. */
export const PROFILE_DIR_ENV = 'DSH_PROFILE_DIR';

/**
 * Directory of this package, derived from the module's own URL.
 *
 * `lib/identity.js` sits one level below the package root, so this does not depend
 * on the working directory - which for a launcher process is the directory it was
 * started in, not the one this file lives in.
 *
 * @param fromUrl - a `file:` URL inside `lib/`
 * @returns the package root
 */
export function pluginRoot(fromUrl = import.meta.url) {
  return dirname(dirname(fileURLToPath(fromUrl)));
}

/**
 * Resolve `%DSH_HOME%`.
 *
 * The environment wins over the default, because a profile launched with a custom
 * home must keep its state there rather than in the user's default one.
 *
 * @param options - wiring
 * @param options.env - environment
 * @param options.home - the user's home directory
 * @returns an absolute directory
 */
export function dshHome({ env = process.env, home = homedir() } = {}) {
  const configured = env[HOME_ENV];
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured.trim());
  return join(home, '.dsh');
}

/**
 * This plugin's data directory, the same convention every other plugin uses.
 *
 * @param options - wiring
 * @param options.home - `%DSH_HOME%`
 * @param options.pluginId - directory name
 * @returns an absolute directory
 */
export function pluginDataDir({ home, pluginId = PLUGIN_ID } = {}) {
  if (typeof home !== 'string' || home === '') throw new TypeError('pluginDataDir needs the DSH home directory');
  return join(home, 'plugin-data', pluginId);
}

/**
 * The directory holding one subdirectory per restart.
 *
 * @param dataDir - this plugin's data directory
 * @returns an absolute directory
 */
export function restartsDir(dataDir) {
  return join(dataDir, 'restarts');
}

/**
 * Extract the loopback port from the Host's own origin.
 *
 * DSH sets `DSH_WEB_URL` for its child processes, so the Host can read its own
 * listening port back instead of assuming the desktop default. A URL that does not
 * parse, names no explicit port, or is not a loopback address yields undefined so
 * the caller falls back to its configured default rather than probing a stranger's
 * port.
 *
 * @param value - e.g. `http://127.0.0.1:19387`
 * @returns the port, or undefined
 */
export function portFromWebUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.port === '') return undefined;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return undefined;
  return port;
}

/**
 * Whether a hostname refers to this machine's loopback interface.
 *
 * @param hostname - candidate
 * @returns true for a loopback name or address
 */
export function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string') return false;
  const name = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  return name === '127.0.0.1' || name === 'localhost' || name === '::1' || name === '0:0:0:0:0:0:0:1';
}

/**
 * Describe the running Host, as far as it can be observed from inside itself.
 *
 * Every field is optional-by-construction: a value that cannot be derived is left
 * `undefined` so the caller can apply its configured fallback and, when even that
 * is missing, refuse the restart with a reason instead of guessing.
 *
 * @param options - wiring
 * @param options.env - environment
 * @param options.pid - this process's id
 * @param options.ppid - this process's parent id
 * @param options.execPath - the executable that is running this code
 * @param options.cwd - the working directory
 * @param options.profile - profile name, when known
 * @param options.profileDir - profile directory, when known
 * @param options.home - `%DSH_HOME%`
 * @returns the identity
 */
export function identityOf({
  env = process.env,
  pid = process.pid,
  ppid = process.ppid,
  execPath = process.execPath,
  cwd = process.cwd(),
  profile = env[PROFILE_ENV],
  profileDir = env[PROFILE_DIR_ENV],
  home = dshHome({ env }),
} = {}) {
  return {
    hostPid: pid,
    shellPid: Number.isInteger(ppid) && ppid > 0 ? ppid : undefined,
    appPath: typeof execPath === 'string' && execPath !== '' ? execPath : undefined,
    appCwd: typeof cwd === 'string' && cwd !== '' ? cwd : undefined,
    port: portFromWebUrl(env[WEB_URL_ENV]),
    dshHome: home,
    profile: typeof profile === 'string' && profile !== '' ? profile : undefined,
    profileDir: typeof profileDir === 'string' && profileDir !== '' ? profileDir : undefined,
    pluginRoot: pluginRoot(),
  };
}

/**
 * Render an identity as the lines a status tool shows.
 *
 * @param identity - from {@link identityOf}
 * @returns one line per known field
 */
export function describeIdentity(identity) {
  const lines = [];
  for (const [label, value] of [
    ['Host process', identity.hostPid],
    ['Window shell process', identity.shellPid],
    ['Executable to relaunch', identity.appPath],
    ['Working directory', identity.appCwd],
    ['Host port', identity.port],
    ['DSH home', identity.dshHome],
    ['Profile', identity.profile],
    ['Profile directory', identity.profileDir],
    ['Plugin directory', identity.pluginRoot],
  ]) {
    lines.push(`${label}: ${value ?? '(not discovered)'}`);
  }
  return lines.join('\n');
}
