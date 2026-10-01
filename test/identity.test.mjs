/**
 * Run-time identity: everything the plugin needs to know about the process it is
 * running in, derived rather than hardcoded, so a clone contains no machine path.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';

import { dshHome, describeIdentity, identityOf, isLoopbackHost, pluginDataDir, pluginRoot, portFromWebUrl, restartsDir } from '../lib/identity.js';

test('the Host port is read back from the origin DSH publishes to its children', () => {
  assert.equal(portFromWebUrl('http://127.0.0.1:19387'), 19387);
  assert.equal(portFromWebUrl('http://localhost:8080/'), 8080);
  assert.equal(portFromWebUrl('  https://127.0.0.1:65535  '), 65535);
});

test('an origin that cannot be trusted yields no port rather than a guess', () => {
  for (const value of ['', '   ', 'not a url', 'file:///tmp/x', 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:99999', 'http://127.0.0.1:abc', null, 42]) {
    assert.equal(portFromWebUrl(value), undefined, `${JSON.stringify(value)} must not produce a port`);
  }
});

test('loopback is recognised in both spellings', () => {
  for (const value of ['127.0.0.1', 'localhost', 'LOCALHOST', '::1', '[::1]']) {
    assert.equal(isLoopbackHost(value), true, value);
  }
  for (const value of ['0.0.0.0', 'example.com', '', null]) {
    assert.equal(isLoopbackHost(value), false, String(value));
  }
});

test('the DSH home directory follows the environment and falls back to a default', () => {
  // The value is resolved, so the separator is the platform's; the assertion is
  // written the same way rather than pinning one platform's style. The fixture
  // names are places no machine has, so no test ever reads like a real home
  // directory - which is also what the repository boundary checker looks for.
  assert.equal(dshHome({ env: { DSH_HOME: 'C:/placeholder/custom' }, home: 'C:/placeholder/user' }), resolve('C:/placeholder/custom'));
  assert.equal(dshHome({ env: {}, home: 'C:/placeholder/user' }), ['C:', 'placeholder', 'user', '.dsh'].join(sep));
  assert.equal(dshHome({ env: { DSH_HOME: '   ' }, home: 'C:/placeholder/user' }).endsWith('.dsh'), true);
});

test('plugin data lives under the DSH home, never inside a clone', () => {
  const home = ['C:', 'placeholder', 'user', '.dsh'].join(sep);
  const data = pluginDataDir({ home });
  assert.equal(data, ['C:', 'placeholder', 'user', '.dsh', 'plugin-data', 'dsh-self-restart'].join(sep));
  assert.equal(restartsDir(data), `${data}${sep}restarts`);
  assert.throws(() => pluginDataDir({}), /needs the DSH home directory/);
});

test('this package knows its own directory without being told', () => {
  // Not "the directory is called dsh-self-restart": a checkout may be named
  // anything, and a suite that only passes in a directory of the author's
  // choosing is a suite that fails in somebody else's. The property that matters
  // is that the module locates the package root - the directory holding this
  // package's own manifest - with no working directory involved.
  const root = pluginRoot();
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'dsh-self-restart');
  assert.equal(existsSync(join(root, 'lib', 'index.js')), true);
  assert.equal(existsSync(join(root, 'tools', 'restarter.ps1')), true);
});

test('identity is derived from the process, and every field is optional by construction', () => {
  const identity = identityOf({
    env: {
      DSH_HOME: 'C:/placeholder/user/.dsh',
      DSH_WEB_URL: 'http://127.0.0.1:19387',
      DSH_PROFILE: 'desktop',
      DSH_PROFILE_DIR: 'C:/placeholder/user/.dsh/profiles/desktop',
    },
    pid: 16932,
    ppid: 4384,
    execPath: 'C:/placeholder/Application.exe',
    cwd: 'C:/placeholder/work',
  });
  assert.equal(identity.hostPid, 16932);
  assert.equal(identity.shellPid, 4384);
  assert.equal(identity.appPath, 'C:/placeholder/Application.exe');
  assert.equal(identity.appCwd, 'C:/placeholder/work');
  assert.equal(identity.port, 19387);
  assert.equal(identity.profile, 'desktop');
  assert.equal(identity.profileDir.endsWith('desktop'), true);

  // Nothing here throws when the environment says nothing: the caller is the one
  // that decides whether an incomplete identity is fatal.
  const bare = identityOf({ env: {}, pid: 1, ppid: 0, execPath: '', cwd: '' });
  assert.equal(bare.hostPid, 1);
  assert.equal(bare.shellPid, undefined, 'pid 0 is not a usable parent');
  assert.equal(bare.appPath, undefined);
  assert.equal(bare.port, undefined);
  assert.equal(bare.profile, undefined);
});

test('the identity renders as lines a status tool can show', () => {
  const text = describeIdentity(identityOf({ env: {}, pid: 7, ppid: 5, execPath: 'C:/placeholder/app.exe', cwd: 'C:/placeholder/work' }));
  assert.match(text, /Host process: 7/);
  assert.match(text, /Window shell process: 5/);
  assert.match(text, /Plugin directory: /);
});
