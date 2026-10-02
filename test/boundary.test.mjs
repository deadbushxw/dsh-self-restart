/**
 * The seams between the files.
 *
 * Everything here is a property that no single module can check about itself: two
 * halves agreeing on a route name, a manifest agreeing with its own patch, a
 * PowerShell script that will run under an older engine than the author's, and the
 * promise that a profile-installed plugin does not import a second copy of a Host
 * runtime package. These are exactly the mistakes that survive review and fail on
 * a user's machine.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** The package root, derived from this file's own URL. */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Read a file inside the package as text.
 *
 * @param relative - path relative to the package root
 * @returns the file's contents
 */
function read(relative) {
  return readFileSync(join(ROOT, relative), 'utf8');
}

/** @returns the parsed manifest */
function manifest() {
  return JSON.parse(read('package.json'));
}

test('the manifest describes a bundle that DSH can actually install', () => {
  const pkg = manifest();
  assert.equal(pkg.name, 'dsh-self-restart');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true, 'the reload path has to be available before a session exists');
  assert.equal(pkg.exports['.'], './lib/index.js');
  assert.equal(pkg.exports['./client'], './lib/client.js');
  assert.equal(pkg.exports['./package.json'], './package.json');
  assert.equal(typeof pkg.icon, 'string');
  assert.equal(existsSync(join(ROOT, pkg.icon)), true, 'a declared icon must exist');
  for (const entry of ['lib', 'tools', 'locale', 'cordis.patch.yml', 'icon.svg', 'README.md', 'README.en.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(entry), `${entry} must be in files[]`);
  }
});

test('the plugin has no runtime dependencies at all', () => {
  const pkg = manifest();
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.optionalDependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
});

test('the patch inserts exactly the row the manifest names', () => {
  const patch = read('cordis.patch.yml');
  const name = manifest().name;
  assert.match(patch, new RegExp(`^\\s*- id: ${name}$`, 'mu'));
  assert.match(patch, new RegExp(`^\\s*name: '${name}'$`, 'mu'));
  assert.equal(/^\s*disabled:/mu.test(patch), false, 'the bundle installs enabled');
});

test('both halves agree on the private route', () => {
  const host = /export const CHANNEL = '([^']+)'/u.exec(read('lib/channel.js'));
  const client = /const CHANNEL = '([^']+)'/u.exec(read('lib/client.js'));
  assert.ok(host !== null, 'lib/channel.js must declare CHANNEL');
  assert.ok(client !== null, 'lib/client.js must declare CHANNEL');
  assert.equal(client[1], host[1], 'the browser half would call a route the Host never registered');
  assert.match(host[1], /^\/[A-Za-z0-9._~-]+$/u);
  assert.notEqual(host[1], '/api');
});

test('the host half never imports a Host runtime package', () => {
  // Those packages resolve from the DSH installation, not from a profile-installed
  // plugin. Importing one binds a second module instance whose constants and
  // `instanceof` checks disagree with the running Host's.
  for (const file of ['lib/index.js', 'lib/channel.js', 'lib/ticket.js', 'lib/detect.js', 'lib/config.js', 'lib/staleness.js', 'lib/template.js', 'lib/identity.js']) {
    const source = read(file);
    const specifiers = [...source.matchAll(/(?:from\s+|import\()\s*'([^']+)'/gu)].map((match) => match[1]);
    for (const specifier of specifiers) {
      assert.equal(specifier.startsWith('@deepseek-ai/'), false, `${file} imports ${specifier}`);
    }
  }
});

test('the browser half is a module-loader factory, not an ES module', () => {
  const source = read('lib/client.js');
  assert.equal(/^\s*import\s/mu.test(source), false, 'a client half cannot use static imports');
  assert.equal(/^\s*export\s/mu.test(source), false);
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/);
  const id = /id: '([^']+)'/u.exec(source);
  assert.equal(id[1], manifest().name, 'client halves are registered by package id');
  assert.match(source, /return \{ inject: \['slots'\], apply \};/);
  // React and the connection come from the module table and the service registry,
  // never from an import of a Harness client package.
  assert.match(source, /require\('react'\)/);
  assert.equal(/@deepseek-ai\/dsh-client/u.test(source), false);
});

test('the host half declares the services it cannot work without', () => {
  const source = read('lib/index.js');
  const inject = /export const inject = \[([^\]]*)\]/u.exec(source);
  assert.ok(inject !== null);
  const services = inject[1].split(',').map((entry) => entry.trim().replace(/^'|'$/gu, '')).filter(Boolean);
  assert.deepEqual([...services].sort(), ['sessionController', 'sessions', 'tools']);
});

test('the five tools are named exactly once each', () => {
  const source = read('lib/index.js');
  const names = [...source.matchAll(/^\s{8}name: '([a-z_]+)',$/gmu)].map((match) => match[1]);
  const unique = new Set(names);
  assert.deepEqual(
    [...unique].sort(),
    ['dsh_apply', 'dsh_restart', 'dsh_selfcheck', 'dsh_stale_check', 'dsh_status', 'dsh_ui_reload'],
  );
  assert.equal(names.length, unique.size, 'two tools with one name would make one of them unreachable');
});

test('every declared tool result has a renderer, because the registry requires one', () => {
  const source = read('lib/index.js');
  const definitions = source.split('definition: {').slice(1, 7);
  assert.equal(definitions.length, 6);
  for (const definition of definitions) {
    assert.match(definition, /output: \{/);
    assert.match(definition, /render: \(_args, value\) => \[/);
  }
});

test('the PowerShell scripts run under an engine that reads only ASCII without a BOM', () => {
  const tools = readdirSync(join(ROOT, 'tools'));
  assert.deepEqual(tools.filter((name) => name.endsWith('.ps1')).sort(), ['job-probe.ps1', 'restarter.ps1']);
  for (const name of tools) {
    if (!name.endsWith('.ps1')) continue;
    const bytes = readFileSync(join(ROOT, 'tools', name));
    for (const [index, byte] of bytes.entries()) {
      assert.ok(byte <= 0x7f, `tools/${name} has a non-ASCII byte 0x${byte.toString(16)} at offset ${index}: add a BOM and say so in .gitattributes, or keep it ASCII`);
    }
  }
});

test('no published file hardcodes a machine-specific absolute path', () => {
  const offenders = [];
  const walk = (relative) => {
    for (const entry of readdirSync(join(ROOT, relative), { withFileTypes: true })) {
      const next = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(next);
        continue;
      }
      if (!/\.(mjs|js|json|yml|md|ps1|svg|txt)$/u.test(entry.name)) continue;
      const text = readFileSync(join(ROOT, next), 'utf8');
      // A drive-letter path is a machine path unless it is a Windows shell
      // variable or a documented placeholder, which use %VAR% instead.
      for (const match of text.matchAll(/\b[A-Za-z]:[\\/][^\s`'"()]*/gu)) {
        const value = match[0];
        if (/^[A-Za-z]:[\\/](example|path|tmp|sounds|ps\.exe|data|plugin|work|app|home|users|home\/user)/iu.test(value)) continue;
        offenders.push(`${next}: ${value}`);
      }
    }
  };
  walk('lib');
  walk('tools');
  assert.deepEqual(offenders, [], `machine paths that must be derived at run time instead:\n${offenders.join('\n')}`);
});

test('the restarter takes its instructions only from the ticket', () => {
  const source = read('tools/restarter.ps1');
  assert.match(source, /\[Parameter\(Mandatory = \$true\)\]\s*\n\s*\[string\]\$TicketDir/u);
  for (const field of ['shellPid', 'hostPid', 'appPath', 'appCwd', 'port', 'gracefulMs', 'deadlineMs', 'bootMs', 'readyMode', 'closeMode']) {
    assert.match(source, new RegExp(`Ticket\\.${field}`, 'u'), `the restarter must read ${field} from the ticket`);
  }
  // The graceful path is the Windows session-end dance, and it must stay in the
  // script rather than being replaced by an unconditional kill.
  assert.match(source, /WM_ENDSESSION/u);
  assert.match(source, /WM_CLOSE/u);
  assert.match(source, /taskkill\.exe \/F \/T \/PID/u);
  assert.match(source, /Test-PortListening/u, 'the port has to be released before a second instance starts');
  assert.match(
    source,
    /Get-NetTCPConnection -State Listen -OwningProcess \$hostPid/u,
    'a port the Host could not discover has to be resolved by the restarter, or the release check silently does nothing',
  );
});

test('the locale files carry the metadata the plugins surface reads', () => {
  for (const locale of ['en', 'zh']) {
    const dictionary = JSON.parse(read(`locale/${locale}.json`));
    assert.equal(typeof dictionary.meta.title, 'string');
    assert.ok(dictionary.meta.description.length > 20, `${locale} needs a real description`);
  }
});

test('the scripts a reader is told to run exist', () => {
  const scripts = manifest().scripts;
  assert.equal(scripts.test, 'node --test test/*.test.mjs');
  assert.equal(scripts['verify-boundary'], 'node tools/verify-repo-boundary.mjs');
  assert.equal(scripts['verify-clone'], 'node tools/verify-fresh-clone.mjs');
  assert.equal(existsSync(join(ROOT, 'tools', 'verify-repo-boundary.mjs')), true);
  assert.equal(existsSync(join(ROOT, 'tools', 'verify-fresh-clone.mjs')), true);
  assert.equal(existsSync(join(ROOT, 'tools', 'job-probe.ps1')), true);
  assert.equal(existsSync(join(ROOT, 'tools', 'restarter.ps1')), true);
  assert.equal(existsSync(join(ROOT, 'README.en.md')), true);
  assert.equal(existsSync(join(ROOT, 'LICENSE')), true);
});

test('nothing in the package depends on what the checkout directory is called', () => {
  // Cloning into a differently named directory is normal, and a test that asserts
  // the folder name turns a green suite red for everyone but the author. The
  // suite is run under a foreign name by `npm run verify-clone`; this is the same
  // property stated where it can be read.
  const sources = [...readdirSync(join(ROOT, 'lib')).map((name) => `lib/${name}`), ...readdirSync(join(ROOT, 'test')).map((name) => `test/${name}`)];
  for (const relative of sources) {
    if (!relative.endsWith('.js') && !relative.endsWith('.mjs')) continue;
    const text = read(relative);
    assert.equal(
      /endsWith\(\s*['"]dsh-self-restart['"]\s*\)/u.test(text),
      false,
      `${relative} asserts the package directory's name; locate the package by its manifest instead`,
    );
    assert.equal(
      /(?:basename|dirname)\([^)]*\)\s*===\s*['"]dsh-self-restart['"]/u.test(text),
      false,
      `${relative} compares a directory to the package name`,
    );
  }
});

test('the internal design notes are excluded from the published set', () => {
  const ignore = read('.gitignore');
  assert.match(ignore, /^\/DESIGN\.md$/mu);
  // The runtime artefacts this plugin produces are named in both the ignore file
  // and the boundary checker, so a copied receipt cannot slip into a commit.
  for (const artefact of ['ticket.json', 'receipt.json', 'restarter.log', 'boot.json', 'delivered.json']) {
    assert.match(ignore, new RegExp(`^${artefact.replace('.', '\\.')}$`, 'mu'), `${artefact} must be ignored`);
  }
});

test('the restarter never lets the engine choose an encoding for the files it reads', () => {
  // Windows PowerShell 5.1 decodes a file without a byte-order mark using the ANSI
  // code page, so `Get-Content -Raw` on the Host's UTF-8 ticket turns a non-ASCII
  // reason into mojibake, ConvertFrom-Json refuses the whole ticket, and
  // $ErrorActionPreference = 'Stop' kills the restarter before it closes anything.
  // That is not a theory: it is why the first real restart attempt did nothing at
  // all, which is how this test came to exist.
  const source = read('tools/restarter.ps1');
  for (const line of source.split(/\r?\n/u)) {
    if (!line.includes('Get-Content')) continue;
    assert.match(line.trim(), /^#/u, `the restarter must not decode a file with the engine's default encoding: ${line.trim()}`);
  }
  assert.equal(source.includes('[System.IO.File]::ReadAllText($ticketPath'), true, 'the ticket has to be read as explicit UTF-8');
  assert.equal(source.includes('[System.IO.File]::ReadAllText($bootPath'), true, 'so does the boot record');
  assert.match(source, /UTF8Encoding\(\$false\)/u, 'and written without a byte-order mark');
  assert.match(source, /trap \{/u, 'an unhandled error has to leave a reason on the trail');
  assert.match(source, /unhandled-error/u);
});
