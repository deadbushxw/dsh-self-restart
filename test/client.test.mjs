/**
 * The browser half, driven through a fake module loader and a fake page.
 *
 * This file is the one thing in the package that cannot be exercised by importing
 * it normally: a client half registers itself with `window.__ModuleLoader__`, and
 * its services arrive through `ctx.get`. So the suite builds exactly those two
 * fakes, which is also the best available check that the module-loader contract is
 * what DSH expects rather than what the author remembered.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

/** Everything the fake page recorded. */
function fakePage() {
  const reloads = [];
  const storage = new Map();
  const confirmations = [];
  let confirmAnswer = true;
  const win = {
    __ModuleLoader__: { load: (spec) => win.loads.push(spec) },
    loads: [],
    location: {
      pathname: '/app',
      reload: () => reloads.push(Date.now()),
    },
    sessionStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    confirm: (message) => {
      confirmations.push(message);
      return confirmAnswer;
    },
  };
  return {
    win,
    reloads,
    storage,
    confirmations,
    setConfirm: (value) => {
      confirmAnswer = value;
    },
  };
}

/**
 * A React stand-in that records elements instead of rendering them.
 *
 * @returns `{ createElement }`
 */
function fakeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  };
}

/**
 * The module table a client half is handed.
 *
 * It throws for anything other than React, which is the check that the half
 * imports no Harness Client package: the real loader would resolve one, and this
 * plugin is written so that it never asks.
 *
 * @returns the `require` function a client factory receives
 */
function fakeRequire() {
  const react = fakeReact();
  return (id) => {
    if (id === 'react') return react;
    throw new Error(`a client half must not require ${JSON.stringify(id)}`);
  };
}

/** Import counter, so each case gets a freshly evaluated client half. */
let importCount = 0;

/**
 * Load `lib/client.js` against a fresh fake page and return its registration.
 *
 * The module registers itself as a side effect at evaluation time, and ES modules
 * are evaluated once per URL, so each case imports it through a unique query. That
 * is also why this file mutates `globalThis.window` rather than using a sandbox:
 * the client half is a script, not a module, and it reads the page's globals.
 *
 * @returns the load spec and the fake page
 */
async function loadClientHalf() {
  const page = fakePage();
  globalThis.window = page.win;
  importCount += 1;
  await import(`../lib/client.js?case=${importCount}`);
  assert.equal(page.win.loads.length, 1, 'a client half registers exactly one factory');
  const spec = page.win.loads[0];
  return { spec, page };
}

/**
 * Build a browser plugin context and mount the half into it.
 *
 * The default `callHost` models the real Host faithfully for the one endpoint that
 * matters: `reloadPending` is a long poll, so it stays unanswered until something
 * happens. A fake that answered immediately would turn the poll into a hot loop,
 * which is exactly the behaviour the plugin's minimum poll gap exists to prevent.
 *
 * @param options - wiring
 * @param options.callHost - what the Host RPC should answer
 * @returns everything the mount captured
 */
function mountClient({ callHost } = {}) {
  const pending = () => new Promise(() => {});
  const answer = callHost ?? ((endpoint) => (endpoint === 'reloadPending' ? pending() : Promise.resolve(null)));
  const calls = [];
  const registered = [];
  const injected = [];
  const effects = [];
  const retries = [];
  const disposers = [];
  let capturedApi;

  const locale = {
    register: (ns, dictionaries) => {
      registered.push({ ns, dictionaries });
      return () => {};
    },
    bind: (ns) => (key) => {
      const dictionary = registered.find((entry) => entry.ns === ns)?.dictionaries;
      return dictionary?.en?.[key] ?? key;
    },
  };

  const ctx = {
    get: (key) => {
      if (key === 'locale') return locale;
      if (key === 'connection') {
        return {
          rpc: {
            call: async (channel, endpoint, payload) => {
              calls.push({ channel, endpoint, payload });
              const value = await answer(endpoint, payload);
              return value === undefined ? { ok: true, value: null } : { ok: true, value };
            },
          },
        };
      }
      if (key === 'modules') {
        return {
          entries: {
            retry: () => {
              retries.push(Date.now());
              return true;
            },
          },
        };
      }
      return undefined;
    },
    effect: (fn, label) => {
      const dispose = fn();
      effects.push(label);
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => dispose?.();
    },
    slots: {
      inject: (name, factory) => {
        injected.push(name);
        return factory();
      },
      register: (options, Component) => {
        registered.push({ options, Component });
        return () => {};
      },
    },
  };

  return {
    ctx,
    calls,
    registered,
    injected,
    effects,
    retries,
    disposers,
    api: () => capturedApi,
    setApi: (value) => {
      capturedApi = value;
    },
    /**
     * Unmount the half.
     *
     * A test that mounts with *real* timers has to call this before it finishes.
     * The half arms a twenty-second fallback-delivery timer, and the runner waits
     * for the event loop to drain, so an unmounted test holds the whole suite open
     * for that long. Disposing is also the promise the plugin makes on unload, so
     * doing it here tests something rather than only cleaning up.
     */
    disposeAll: () => {
      for (const dispose of disposers) dispose();
    },
  };
}

test('the client half registers a factory under the package name', async () => {
  const { spec } = await loadClientHalf();
  assert.equal(spec.id, 'dsh-self-restart');
  assert.equal(typeof spec.factory, 'function');

  const api = spec.factory(fakeRequire());
  assert.deepEqual(api.inject, ['slots']);
  assert.equal(typeof api.apply, 'function');
});

test('mounting a client half registers into a real slot and starts talking to the Host', async () => {
  const { spec, page } = await loadClientHalf();
  page.storage.set('dsh-self-restart.pending-reload', 'from-the-host');
  const mounted = mountClient();

  spec.factory(fakeRequire()).apply(mounted.ctx);

  const occupant = mounted.registered.find((entry) => entry.options !== undefined);
  assert.ok(occupant !== undefined, 'the reload control must be registered into a slot');
  assert.equal(occupant.options.name, 'sidebar.footer.action');
  assert.equal(occupant.options.id, 'dsh-self-restart');
  assert.equal(typeof occupant.Component, 'function');
  assert.deepEqual(mounted.injected, ['sidebar.footer.action']);
  assert.equal(mounted.effects.some((label) => label.includes('host contact')), true);
  // The host was called on mount, and the reload that a previous page asked for
  // was acknowledged with the id that page left behind.
  assert.equal(
    mounted.calls.some((call) => call.endpoint === 'reloadAck' && call.payload.requestId === 'from-the-host'),
    true,
  );
  assert.equal(page.storage.has('dsh-self-restart.pending-reload'), false, 'the id is consumed once');
  mounted.disposeAll();
});

test('the control never renders a dictionary key, whatever the slot hands it', async (t) => {
  // A real report from the running plugin: the sidebar button read `buttonLabel`.
  // The slot had handed the component a `t` bound to a namespace that did not
  // contain this plugin's keys, so the lookup returned the key and it went
  // straight onto the screen.
  const { spec } = await loadClientHalf();
  const mounted = mountClient();
  // Unmount however this test ends: the half arms a twenty-second timer, and the
  // runner waits for the event loop to drain.
  t.after(() => mounted.disposeAll());
  spec.factory(fakeRequire()).apply(mounted.ctx);
  const occupant = mounted.registered.find((entry) => entry.options !== undefined);

  const broken = occupant.Component({ t: (key) => key });
  const rendered = [broken.children.join(''), broken.props.title, broken.props['aria-label']].join(' ');
  assert.equal(/buttonLabel|buttonTitle|confirm/u.test(rendered), false, `the control rendered a key: ${rendered}`);
  assert.match(rendered, /[\w\u4e00-\u9fff]/u, 'it needs to say something a person can read');

  // A lookup that does resolve still wins, so a working deployment gets its
  // translation rather than the literal.
  const chinese = occupant.Component({ t: (key) => ({ buttonTitle: '刷新界面', buttonLabel: '刷新', confirm: '确定吗' })[key] ?? key });
  assert.equal(chinese.children.join(''), '刷新');

  // And a lookup that throws must not take the sidebar down with it.
  assert.doesNotThrow(() => occupant.Component({ t: () => { throw new Error('no locale service'); } }));
});

test('the reload control confirms before it acts, and does nothing when declined', async (t) => {
  const { spec, page } = await loadClientHalf();
  const mounted = mountClient();
  t.after(() => mounted.disposeAll());
  const api = spec.factory(fakeRequire());
  api.apply(mounted.ctx);

  const occupant = mounted.registered.find((entry) => entry.options !== undefined);
  // Deliberately handed a lookup with nothing in it, because that is what the
  // running plugin was doing when the button read `buttonLabel`. Which language
  // the literal comes back in depends on the machine's locale, so the assertion
  // is "one of the real labels, never the key" rather than one exact string.
  const element = occupant.Component({ t: (key) => key });
  assert.equal(element.type, 'button');
  assert.equal(element.props.type, 'button');
  assert.equal(typeof element.props.onClick, 'function');
  assert.equal(
    ['Reload the interface', '刷新界面'].includes(element.props['aria-label']),
    true,
    `a key must never reach the screen, but the control said ${JSON.stringify(element.props['aria-label'])}`,
  );
  assert.equal(['Reload', '刷新'].includes(element.children.join('')), true, `the control said ${JSON.stringify(element.children.join(''))}`);

  page.setConfirm(false);
  element.props.onClick();
  assert.equal(page.confirmations.length, 1);
  assert.equal(page.reloads.length, 0, 'a declined reload must not reload');
  assert.equal(page.storage.has('dsh-self-restart.pending-reload'), false);

  page.setConfirm(true);
  element.props.onClick();
  assert.equal(page.reloads.length, 1);
  assert.match(String(page.storage.get('dsh-self-restart.pending-reload')), /^user-/);
});

test('a reload request from the Host is performed and remembered across the reload', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spec, page } = await loadClientHalf();
  const mounted = mountClient({
    callHost: async (endpoint) => (endpoint === 'reloadPending' ? { request: { requestId: 'abc-1', mode: 'reload' } } : null),
  });
  spec.factory(fakeRequire()).apply(mounted.ctx);

  // The first poll is deliberately delayed so a page load is not competing with
  // its own boot work.
  assert.equal(page.reloads.length, 0);
  t.mock.timers.tick(1_500);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(page.reloads.length, 1, 'the requested reload must happen');
  assert.equal(page.storage.get('dsh-self-restart.pending-reload'), 'abc-1');
});

test('an entries-retry request is served in place, with no reload at all', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spec, page } = await loadClientHalf();
  const mounted = mountClient({
    callHost: async (endpoint) => (endpoint === 'reloadPending' ? { request: { requestId: 'abc-2', mode: 'entries-retry' } } : null),
  });
  spec.factory(fakeRequire()).apply(mounted.ctx);

  t.mock.timers.tick(1_500);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(mounted.retries.length, 1, 'the module loader is asked to retry rather than the page reloading');
  assert.equal(page.reloads.length, 0);
  const ack = mounted.calls.find((call) => call.endpoint === 'reloadAck' && call.payload.requestId === 'abc-2');
  assert.ok(ack !== undefined, 'the Host has to learn what happened');
  assert.equal(ack.payload.ok, true);
});

test('the polling survives a Host that is not listening yet', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spec, page } = await loadClientHalf();
  let attempts = 0;
  const mounted = mountClient({
    callHost: async (endpoint) => {
      if (endpoint !== 'reloadPending') return null;
      attempts += 1;
      throw new Error('host-missing');
    },
  });
  spec.factory(fakeRequire()).apply(mounted.ctx);

  t.mock.timers.tick(1_500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);
  // It re-arms rather than giving up: the Host may simply not be up yet.
  t.mock.timers.tick(3_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(page.reloads.length, 0);
});

test('an immediately-empty answer does not become a hot loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spec } = await loadClientHalf();
  let attempts = 0;
  const mounted = mountClient({
    callHost: async (endpoint) => {
      if (endpoint !== 'reloadPending') return null;
      attempts += 1;
      return { request: null };
    },
  });
  spec.factory(fakeRequire()).apply(mounted.ctx);

  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };

  t.mock.timers.tick(1_500);
  await flush();
  assert.equal(attempts, 1);

  // A Host that answers "nothing pending" straight away - an older build, a
  // proxy, an error page - must not be hammered for the life of the tab.
  t.mock.timers.tick(200);
  await flush();
  assert.equal(attempts, 1, 'the next poll has to wait for the minimum gap');

  t.mock.timers.tick(600);
  await flush();
  assert.equal(attempts, 2);
});

test('a resume message the Host could not deliver is asked for again, later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spec } = await loadClientHalf();
  const mounted = mountClient({
    callHost: async (endpoint) => {
      if (endpoint === 'status') return { undeliveredTickets: ['20261001T221500-000a'] };
      // The long poll parks, so only the fallback timer is in play.
      if (endpoint === 'reloadPending') return new Promise(() => {});
      return null;
    },
  });
  spec.factory(fakeRequire()).apply(mounted.ctx);

  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };

  // Nothing is asked before the delay: the Host's own attempt gets its chance.
  t.mock.timers.tick(1_500);
  await flush();
  assert.equal(
    mounted.calls.some((call) => call.endpoint === 'deliverRetry'),
    false,
    'the page must not race the Host to the same delivery',
  );

  t.mock.timers.tick(19_000);
  await flush();
  const retry = mounted.calls.find((call) => call.endpoint === 'deliverRetry');
  assert.ok(retry !== undefined, 'an undelivered resume message has to be asked for');
  assert.equal(retry.payload.ticketId, '20261001T221500-000a');
});

test('nothing is asked for when every resume message was already delivered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spec } = await loadClientHalf();
  const mounted = mountClient({
    callHost: async (endpoint) => {
      if (endpoint === 'status') return { undeliveredTickets: [] };
      if (endpoint === 'reloadPending') return new Promise(() => {});
      return null;
    },
  });
  spec.factory(fakeRequire()).apply(mounted.ctx);

  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    mounted.calls.some((call) => call.endpoint === 'deliverRetry'),
    false,
    'a delivery that already happened must not be repeated',
  );
});

test('unmounting stops the polling instead of leaving a timer behind', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { spec } = await loadClientHalf();
  let attempts = 0;
  const mounted = mountClient({
    callHost: async (endpoint) => {
      if (endpoint !== 'reloadPending') return null;
      attempts += 1;
      throw new Error('host-missing');
    },
  });
  spec.factory(fakeRequire()).apply(mounted.ctx);

  t.mock.timers.tick(1_500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);

  for (const dispose of mounted.disposers) dispose();
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, 'an unloaded plugin must stop talking to the Host');
});
