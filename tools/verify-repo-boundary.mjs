#!/usr/bin/env node
/**
 * Fails when the tracked file set would publish something it should not.
 *
 * This is the machine-checkable half of the repository boundary described in
 * README.md > "Repository boundary". `npm run verify-boundary` scans every file
 * git would publish and reports:
 *
 *   1. machine-specific absolute paths (a user profile directory, the author's
 *      private projects, the installation directory of the application);
 *   2. credential-shaped text (private keys, common token prefixes, secret
 *      assignments);
 *   3. runtime state, restart evidence, and generated artefacts that should never
 *      be committed - a ticket, a receipt, a restarter log, a boot record;
 *   4. PowerShell scripts that are not plain ASCII, which would silently depend
 *      on a byte-order mark that this repository does not commit;
 *   5. unexpectedly large files.
 *
 * It deliberately reads the *tracked* set rather than the working tree: untracked
 * local files - your own plugin-data, a copy of a receipt kept for diagnosis, the
 * internal design notes - are exactly what the boundary is supposed to keep out.
 *
 * Several search patterns below are assembled from fragments. That is not
 * obfuscation: it keeps this file from matching the very strings it looks for, so
 * the scan needs no exception list and can stay honest about its own source.
 *
 * Usage: node tools/verify-repo-boundary.mjs [--verbose]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Largest tracked file that is still plausible for a plugin like this. */
const MAX_TRACKED_BYTES = 2 * 1024 * 1024;
/** Extensions treated as binary: content rules do not apply to them. */
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.ico', '.gif', '.zip', '.pdf', '.wav']);
/** Files above this size are not read as text even when the extension allows it. */
const MAX_TEXT_BYTES = 1024 * 1024;

/**
 * User-profile directory shapes, in both separator styles.
 * Assembled from fragments so this file is not itself a match.
 */
const PROFILE_PATH_PATTERNS = [
  new RegExp(`[A-Za-z]:\\\\${'Us'}ers\\\\`, 'u'),
  new RegExp(`[A-Za-z]:/${'Us'}ers/`, 'u'),
  new RegExp(`/${'c'}/${'Us'}ers/`, 'u'),
  new RegExp(`/${'mn'}t/c/${'Us'}ers/`, 'u'),
  new RegExp(`/${'ho'}me/[a-z0-9._-]+/`, 'u'),
];

/** Markers of the author's machine that must never appear. */
const MACHINE_MARKERS = [
  'xia' + 'ow',
  'Index-' + 'TTS',
  '\\.z' + 'code',
  'Deepseek Harness ' + 'EAC',
  'Program Files\\\\' + 'DSH',
];

/**
 * Credential shapes. Prefixes are split so this file does not match itself.
 */
const SECRET_PATTERNS = [
  new RegExp(`-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}`, 'u'),
  new RegExp(`\\b${'s'}k-[A-Za-z0-9]{16,}`, 'u'),
  new RegExp(`\\b${'gh'}p_[A-Za-z0-9]{20,}`, 'u'),
  new RegExp(`\\b${'AK'}IA[0-9A-Z]{12,}`, 'u'),
  new RegExp(`\\b${'xo'}xb-[A-Za-z0-9-]{10,}`, 'u'),
  new RegExp(`\\b${'pass'}word\\s*[:=]\\s*\\S`, 'iu'),
  new RegExp(`\\b${'sec'}ret\\s*[:=]\\s*\\S`, 'iu'),
  new RegExp(`\\b${'api'}Key\\s*[:=]\\s*\\S`, 'u'),
  new RegExp(`\\b${'tok'}en\\s*[:=]\\s*[A-Za-z0-9._-]{12,}`, 'u'),
];

/**
 * File names this plugin produces while restarting something. They are written
 * under the plugin's own data directory at runtime, never into a clone, and they
 * carry process ids, session ids, absolute paths, and session content fragments.
 */
const RESTART_ARTEFACTS = [
  'ticket.json',
  'ready.json',
  'receipt.json',
  'delivered.json',
  'boot.json',
  'ui-reload.json',
  'restarter.log',
  'restarter.log.jsonl',
];

/** Paths that indicate runtime state or build output slipped into the commit. */
const FORBIDDEN_TRACKED = [
  { label: 'installed dependencies', test: (path) => /(^|\/)node_modules\//u.test(path) },
  { label: 'build output', test: (path) => /(^|\/)(dist|build|coverage)\//u.test(path) },
  { label: 'runtime configuration', test: (path) => /(^|\/)config\.json$/u.test(path) },
  { label: 'a lockfile this project does not use', test: (path) => /(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/u.test(path) },
  { label: 'a local backup', test: (path) => /\.(bak|orig|rej)(-|$)/u.test(path) || /\.bak$/u.test(path) },
  { label: 'a log file', test: (path) => /\.log$/u.test(path) },
  { label: 'a machine-readable trace', test: (path) => /\.jsonl$/u.test(path) },
  { label: 'internal planning notes', test: (path) => /(^|\/)DESIGN\.md$/u.test(path) || /^(docs|research|notes)\//u.test(path) },
  {
    label: 'restart evidence',
    test: (path) => RESTART_ARTEFACTS.includes(path.split('/').pop() ?? ''),
  },
  {
    label: 'a captured plugin-data directory',
    test: (path) => /(^|\/)plugin-data\//u.test(path) || /(^|\/)restarts\//u.test(path),
  },
  {
    label: 'local test scratch',
    test: (path) => /(^|\/)\.test-tmp\//u.test(path) || /(^|\/)\.dsh-tmp\//u.test(path),
  },
];

/**
 * @param cwd repository directory
 * @returns the repository root reported by git
 */
function repoRoot(cwd) {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();
}

/**
 * @param root repository root
 * @returns tracked paths relative to the root, with forward slashes
 */
function trackedFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return output
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => entry.replace(/\\/gu, '/'));
}

/**
 * Scan one file.
 *
 * @param root repository root
 * @param relative path relative to the root
 * @returns a list of findings
 */
function scanFile(root, relative) {
  const findings = [];
  const absolute = join(root, relative);

  for (const rule of FORBIDDEN_TRACKED) {
    if (rule.test(relative)) findings.push({ file: relative, line: 0, kind: 'tracked', message: rule.label });
  }

  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    findings.push({ file: relative, line: 0, kind: 'missing', message: 'listed by git but not present in the working tree' });
    return findings;
  }

  if (stats.size > MAX_TRACKED_BYTES) {
    findings.push({
      file: relative,
      line: 0,
      kind: 'size',
      message: `${(stats.size / 1024 / 1024).toFixed(1)} MiB is larger than the ${MAX_TRACKED_BYTES / 1024 / 1024} MiB limit`,
    });
  }

  if (BINARY_EXTENSIONS.has(extname(relative).toLowerCase())) return findings;
  if (stats.size > MAX_TEXT_BYTES) return findings;

  let bytes;
  try {
    bytes = readFileSync(absolute);
  } catch {
    return findings;
  }

  const text = bytes.toString('utf8');

  if (/\.ps1$/iu.test(relative)) {
    // The scripts here run under both Windows PowerShell 5.1 and PowerShell 7.
    // Without a BOM, 5.1 falls back to the ANSI code page, so any non-ASCII byte
    // would be read as mojibake. This repository keeps them ASCII-only instead of
    // depending on a BOM, and this rule is what keeps that true.
    for (const [index, byte] of bytes.entries()) {
      if (byte > 0x7f) {
        findings.push({
          file: relative,
          line: 0,
          kind: 'encoding',
          message: `non-ASCII byte 0x${byte.toString(16)} at offset ${index}: keep PowerShell scripts ASCII-only, or commit a BOM and say so in .gitattributes`,
        });
        break;
      }
    }
  }

  const lines = text.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    for (const pattern of PROFILE_PATH_PATTERNS) {
      if (pattern.test(line)) {
        findings.push({ file: relative, line: index + 1, kind: 'path', message: `absolute user path matching ${pattern}` });
      }
    }
    for (const marker of MACHINE_MARKERS) {
      if (new RegExp(marker, 'u').test(line)) {
        findings.push({ file: relative, line: index + 1, kind: 'path', message: `machine-specific marker ${JSON.stringify(marker)}` });
      }
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(line)) {
        findings.push({ file: relative, line: index + 1, kind: 'secret', message: `credential-shaped text matching ${pattern}` });
      }
    }
  }

  return findings;
}

function main() {
  const verbose = process.argv.includes('--verbose');
  const cwd = dirname(fileURLToPath(import.meta.url));
  let root;
  try {
    root = repoRoot(cwd);
  } catch {
    console.error('verify-repo-boundary: not inside a git repository');
    return 2;
  }

  let files;
  try {
    files = trackedFiles(root);
  } catch (error) {
    console.error(`verify-repo-boundary: cannot list tracked files (${error.message})`);
    return 2;
  }

  const findings = [];
  let bytes = 0;
  for (const relative of files) {
    try {
      bytes += statSync(join(root, relative)).size;
    } catch {
      /* reported by scanFile */
    }
    findings.push(...scanFile(root, relative));
  }

  if (verbose) {
    for (const relative of files) console.log(`  tracked  ${relative}`);
  }

  console.log(`verify-repo-boundary: ${files.length} tracked file(s), ${(bytes / 1024).toFixed(0)} KiB`);

  if (findings.length === 0) {
    console.log('OK - no machine-specific path, credential, restart evidence, runtime state, or oversized file in the published set.');
    return 0;
  }

  console.error(`\nFAIL - ${findings.length} problem(s) would be published:\n`);
  for (const finding of findings) {
    const location = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
    console.error(`  [${finding.kind}] ${location} - ${finding.message}`);
  }
  console.error('\nFix the file, or add it to .gitignore if it should stay local.');
  return 1;
}

process.exitCode = main();
