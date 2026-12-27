/**
 * The Host plugin driven through a fake cordis context.
 *
 * `lib/index.js` is the largest file in the package and the one that decides
 * whether a process gets killed, so leaving it to code review alone would be the
 * wrong trade. A fake context is enough to exercise the registration surface, every
 * tool's refusal paths, the staleness scan, the self-check, and the private route -
 * without starting anything, sending a window message, or touching a real DSH.
 *
 * What this file deliberately does not reach: anything past the point where a real
 * restart would be created. That boundary is the process-creation machinery, whose
 * correctness is measured rather than assumed (see `test/detect.test.mjs` for the
 * measurement logic, and README.md for the on-machine spike that covers the rest).
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { CHANNEL } from '../lib/channel.js';
import { RESTARTER_GONE_WAIT_MS, apply, processAlive, restarterArgs, restarterBudgetMs } from '../lib/index.js';
import { FILES, appendJsonLine, writeJsonAtomic } from '../lib/ticket.js';
import { cleanupTempDirs, makeTempDir, recordingLogger, ticket } from './helpers.mjs';

after(cleanupTempDirs);

/**
 * Build a cordis-shaped context that records what the plugin registers.
 *
 * @param options - wiring
 * @param options.services - what `ctx.get` should resolve
 * @param options.connection - the Connection service, or `{}` to model its absence
 * @param options.sessionList - what the session controller reports
 * @param options.promptImpl - how the session controller should admit a prompt
 * @returns the context and everything it captured
 */
function fakeContext({ services = {}, connection = { requestRejection: () => undefined }, sessionList = async () => ({ items: [] }), promptImpl = async () => ({ accepted: true }) } = {}) {
  const log = recordingLogger();
  const tools = new Map();
  const listeners = [];
  const routes = [];
  const disposers = [];
  const effects = [];
  const flushes = [];
  const prompts = [];

  const scoped = {
    effect: (fn, label) => {
      const dispose = fn();
      disposers.push({ label, dispose });
      return () => dispose?.();
    },
    webServer: {
      register: (route) => {
        routes.push(route);
        return () => {};
      },
    },
    connection,
  };

  const ctx = {
    logger: log,
    effect: (fn, label) => {
      effects.push(label);
      const dispose = fn();
      disposers.push({ label, dispose });
      return () => dispose?.();
    },
    on: (name, listener, options) => {
      listeners.push({ name, listener, options });
      return () => {};
    },
    inject: (_keys, callback) => {
      callback(scoped);
      return { dispose: () => {} };
    },
    tools: {
      register: (definition) => {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    sessions: {
      flush: async (session) => {
        flushes.push(session?.id);
        return true;
      },
      get: () => undefined,
      list: () => [],
    },
    sessionController: {
      list: sessionList,
      prompt: async (request, signal) => {
        prompts.push({ request, hasSignal: typeof signal?.throwIfAborted === 'function' });
        return promptImpl(request, signal);
      },
      resolveAgent: async (sessionId) => ({ agent: { session: { id: sessionId } } }),
    },
    get: (key) => services[key],
  };

  return { ctx, log, tools, listeners, routes, disposers, effects, flushes, prompts, scoped };
}

/**
 * Mount the plugin against a fresh data home.
 *
 * The plugin reads `%DSH_HOME%` when it mounts, so the override has to be in place
 * for the call and restored immediately afterwards - tests must not leak state
 * into each other or into the runner's own environment.
 *
 * @param options - wiring
 * @param options.rowConfig - the Loader row's config
 * @param options.services - what `ctx.get` should resolve
 * @param options.connection - the Connection service, or `{}` to model its absence
 * @param options.sessionList - what the session controller reports
 * @param options.promptImpl - how the session controller should admit a prompt
 * @returns the capture plus the data home
 */
function mount({ rowConfig = {}, services = {}, connection, sessionList, promptImpl } = {}) {
  const home = makeTempDir();
  const saved = new Map();
  for (const key of ['DSH_HOME', 'DSH_SESSION_ID', 'DSH_PROFILE_DIR', 'DSH_LOCALE']) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.DSH_HOME = home;
  try {
    const captured = fakeContext({ services, connection, sessionList, promptImpl });
    apply(captured.ctx, rowConfig);
    return { ...captured, home, dataDir: join(home, 'plugin-data', 'dsh-self-restart') };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Drive one request through a mounted plugin's private route.
 *
 * @param captured - a result of {@link mount}
 * @param endpoint - operation name
 * @param payload - request payload
 * @returns the parsed response
 */
async function callRoute(captured, endpoint, payload) {
  const text = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: endpoint, payload });
  const request = {
    method: 'POST',
    url: `${CHANNEL}/${endpoint}`,
    headers: { 'content-type': 'application/json' },
    on: (event, listener) => {
      if (event === 'data') listener(Buffer.from(text));
      if (event === 'end') listener();
      return request;
    },
    destroy: () => {},
  };
  const response = {};
  await captured.routes[0].handler(request, {
    writeHead: (code) => {
      response.code = code;
    },
    end: (body) => {
      response.body = JSON.parse(body);
    },
  });
  return response;
}

/**
 * Put one deliverable ticket in a mounted plugin's data directory.
 *
 * @param captured - a result of {@link mount}
 * @param overrides - ticket fields to replace
 * @returns the ticket directory
 */
function stageTicket(captured, overrides = {}) {
  const normalized = ticket({ createdAt: Date.now(), hostPid: 111, ...overrides });
  const dir = join(captured.dataDir, 'restarts', normalized.ticketId);
  writeJsonAtomic(join(dir, FILES.ticket), normalized);
  writeJsonAtomic(join(dir, FILES.receipt), { phase: 'done' });
  return { dir, ticket: normalized };
}

/**
 * Walk every schema node in a tool schema.
 *
 * @param node - a schema value
 * @param visit - called with each schema node
 */
function walkSchema(node, visit) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
  visit(node);
  for (const child of Object.values(node.properties ?? {})) walkSchema(child, visit);
  if (node.items !== undefined) walkSchema(node.items, visit);
  for (const branch of node.oneOf ?? []) walkSchema(branch, visit);
}

/** Keywords the registry's schema subset recognises. */
const CONSTRAINT_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
/** Annotation keywords, which must hold lossless JSON. */
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples']);
/** The closed set of allowed types. */
const SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
/** Keywords that are invalid beside `oneOf`. */
const ONE_OF_SIBLING_KEYWORDS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const'];

/** @returns whether a value is a plain object */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @returns whether a value is a JSON number */
function isJsonNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0);
}

/** @returns whether a scalar matches one declared type */
function scalarMatches(type, value) {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return isJsonNumber(value);
    case 'integer':
      return isJsonNumber(value) && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

/**
 * Mirror of the registry's `assertSupportedJsonSchema`, collecting violations.
 *
 * This is a deliberate copy of a rule set that lives in DSH rather than in this
 * package. It exists because the first version of these tools passed every test
 * here and was still refused by the real registry:
 *
 *   JsonSchemaError: unsupported JSON schema:
 *   schema.properties.hostPid.required is not supported on type "integer"
 *
 * A fake context cannot catch that, because `ctx.tools.register` is the thing
 * that enforces it. The mirror can, and it fails at test time instead of at
 * install time.
 *
 * @param node - the schema node
 * @param path - its path, for the message
 * @param violations - collected problems
 */
function checkSchemaNode(node, path, violations) {
  if (!isPlainObject(node)) {
    violations.push(`${path} must be a schema object`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (CONSTRAINT_KEYWORDS.has(key)) continue;
    if (ANNOTATION_KEYWORDS.has(key)) {
      try {
        if (node[key] === undefined || JSON.stringify(node[key]) === undefined) violations.push(`${path}.${key} annotation must be lossless JSON data`);
      } catch {
        violations.push(`${path}.${key} annotation must be lossless JSON data`);
      }
      continue;
    }
    violations.push(`${path}.${key} is not a supported keyword (subset: type/oneOf/properties/required/additionalProperties/items/enum/const + annotations)`);
  }
  if (node.description !== undefined && typeof node.description !== 'string') violations.push(`${path}.description must be a string`);

  const hasType = Object.hasOwn(node, 'type');
  const hasOneOf = Object.hasOwn(node, 'oneOf');
  if (hasType && hasOneOf) {
    violations.push(`${path} cannot declare both type and oneOf`);
    return;
  }
  if (!hasType && !hasOneOf) {
    for (const key of ONE_OF_SIBLING_KEYWORDS) {
      if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`);
    }
    return;
  }
  if (hasOneOf) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) violations.push(`${path}.oneOf must be an array of at least two schemas`);
    else node.oneOf.forEach((branch, index) => checkSchemaNode(branch, `${path}.oneOf[${index}]`, violations));
    for (const key of ONE_OF_SIBLING_KEYWORDS) {
      if (Object.hasOwn(node, key)) violations.push(`${path}.${key} is not supported beside oneOf`);
    }
    return;
  }

  const type = node.type;
  if (typeof type !== 'string' || !SCHEMA_TYPES.includes(type)) {
    violations.push(`${path}.type must be one of ${SCHEMA_TYPES.join('/')}, got ${JSON.stringify(type)}`);
    return;
  }
  for (const [key, allowed] of Object.entries({
    properties: ['object'],
    required: ['object'],
    additionalProperties: ['object'],
    items: ['array'],
    enum: ['string', 'number', 'integer', 'boolean', 'null'],
    const: ['string', 'number', 'integer', 'boolean', 'null'],
  })) {
    if (Object.hasOwn(node, key) && !allowed.includes(type)) {
      violations.push(`${path}.${key} is not supported on type "${type}"`);
    }
  }

  if (type === 'object') {
    const properties = Object.hasOwn(node, 'properties') ? node.properties : undefined;
    if (Object.hasOwn(node, 'properties')) {
      if (!isPlainObject(properties)) violations.push(`${path}.properties must be an object of schemas`);
      else for (const [key, child] of Object.entries(properties)) checkSchemaNode(child, `${path}.properties.${key}`, violations);
    }
    if (Object.hasOwn(node, 'required')) {
      if (!Array.isArray(node.required) || node.required.some((entry) => typeof entry !== 'string')) {
        violations.push(`${path}.required must be an array of strings`);
      } else {
        const declared = isPlainObject(properties) ? properties : {};
        for (const key of node.required) {
          if (!Object.hasOwn(declared, key)) violations.push(`${path}.required names "${key}" which is not in properties`);
        }
      }
    }
    if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties must be a boolean`);
    }
    return;
  }
  if (type === 'array') {
    if (Object.hasOwn(node, 'items')) checkSchemaNode(node.items, `${path}.items`, violations);
    return;
  }
  const hasEnum = Object.hasOwn(node, 'enum');
  const declaredEnum = hasEnum ? node.enum : undefined;
  const enumValid = Array.isArray(declaredEnum) && declaredEnum.length > 0 && declaredEnum.every((entry) => scalarMatches(type, entry));
  if (hasEnum && !enumValid) violations.push(`${path}.enum must be a non-empty array of ${type} values`);
  if (Object.hasOwn(node, 'const')) {
    if (!scalarMatches(type, node.const)) violations.push(`${path}.const must be a ${type} value`);
    else if (enumValid && !declaredEnum.includes(node.const)) violations.push(`${path}.const must be one of ${path}.enum`);
  }
}

test('every tool schema stays inside the JSON Schema subset the registry enforces', () => {
  // This one is not hypothetical: the first version of these tools used the
  // per-property `required: true` form that the authoring DSL accepts, passed
  // every test in this suite, and was refused by the real registry at install
  // time. The mirror above is the same rule set, so the next mistake fails here.
  const { tools } = mount();
  assert.equal(tools.size, 6);

  for (const [name, definition] of tools) {
    for (const [where, schema] of [
      ['parameters', definition.parameters],
      ['output.schema', definition.output.schema],
    ]) {
      const violations = [];
      checkSchemaNode(schema, `${name}.${where}`, violations);
      assert.deepEqual(violations, [], `the registry would refuse ${name}.${where}:\n  ${violations.join('\n  ')}`);
    }
  }
});

test('the mirror rejects the mistake it was written for', () => {
  // A checker that cannot fail is not a checker.
  const violations = [];
  checkSchemaNode({ type: 'object', properties: { hostPid: { type: 'integer', required: true } } }, 'schema', violations);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /required is not supported on type "integer"/);

  const dangling = [];
  checkSchemaNode({ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] }, 'schema', dangling);
  assert.match(dangling.join(' '), /names "b" which is not in properties/);

  const good = [];
  checkSchemaNode({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }, 'schema', good);
  assert.deepEqual(good, []);
});

test('every tool parameter and result schema describes itself to the model', () => {
  const { tools } = mount();
  for (const [name, definition] of tools) {
    assert.equal(typeof definition.description, 'string');
    assert.ok(definition.description.length > 60, `${name} needs a description the model can act on`);
    walkSchema(definition.parameters, (node) => {
      // A parameter without a description is a parameter the model has to guess at.
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        if (child.type === 'object' || child.type === 'array') continue;
        assert.equal(typeof child.description, 'string', `${name}: parameter ${key} has no description`);
      }
    });
  }
});

test('mounting registers the tools, the route and the readiness gate', () => {
  const { tools, routes, listeners, effects } = mount();

  assert.deepEqual(
    [...tools.keys()].sort(),
    ['dsh_apply', 'dsh_restart', 'dsh_selfcheck', 'dsh_stale_check', 'dsh_status', 'dsh_ui_reload'],
  );
  for (const [name, definition] of tools) {
    assert.equal(definition.name, name);
    assert.equal(typeof definition.execute, 'function');
    assert.equal(typeof definition.output.render, 'function');
    assert.equal(typeof definition.parameters, 'object');
  }

  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, CHANNEL);
  assert.equal(routes[0].kind, 'prefix');
  assert.equal(typeof routes[0].handler, 'function');

  const gate = listeners.find((entry) => entry.name === 'session/event');
  assert.ok(gate !== undefined, 'the readiness gate must listen for session events');
  assert.deepEqual(gate.options, { global: true }, 'without global:true another session is invisible');
  assert.equal(
    effects.some((label) => label === 'dsh-self-restart lifecycle'),
    true,
  );
});

test('dsh_status reports the running process rather than a configured one', async () => {
  const { tools, home } = mount();
  const value = await tools.get('dsh_status').execute({}, {});

  assert.equal(value.hostPid, process.pid);
  assert.equal(value.platform, process.platform);
  assert.equal(value.dshHome, home);
  // The plugin locates its own package root from its module URL, not from the
  // working directory and not from what the checkout happens to be called.
  const manifest = JSON.parse(readFileSync(join(value.pluginRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'dsh-self-restart');
  assert.deepEqual(value.configurationIssues, []);
  assert.deepEqual(value.tickets, []);
  assert.equal(value.restartPending, false);
  assert.equal(value.browserHalfReachable, false);
  // Nothing has asked for a restart, so no primitive has been measured yet - which
  // is a different state from "every primitive was measured and none escapes", and
  // the report has to say which one it is.
  assert.equal(value.outOfJobPrimitive, undefined);
  assert.equal(value.outOfJobMeasured, false);
  assert.match(value.outOfJobReason, /not measured yet/);

  const rendered = tools.get('dsh_status').output.render({}, value);
  assert.equal(rendered[0].type, 'text');
  assert.match(rendered[0].text, /No restart has been recorded/);
  assert.match(rendered[0].text, /not measured yet/);
  assert.equal(/none available/.test(rendered[0].text), false, 'a healthy plugin must not read as a broken one');
});

test('the staleness scan reports nothing to do for a fresh installation', async () => {
  const { tools } = mount();
  const check = await tools.get('dsh_stale_check').execute({}, {});
  assert.equal(check.action, 'none');
  assert.match(check.explanation, /Nothing needs to be done/);
  assert.deepEqual(check.plugins.map((entry) => entry.plugin), ['dsh-self-restart']);
  assert.deepEqual(check.plugins[0].changed, []);
  assert.deepEqual(check.plugins[0].reasons, []);
});

test('a dry run reports the decision without acting on it', async () => {
  const { tools } = mount();
  const applied = await tools.get('dsh_apply').execute({ dryRun: true }, {});
  assert.equal(applied.dryRun, true);
  assert.equal(applied.performed, false);
  assert.equal(applied.action, 'none');
  assert.deepEqual(applied.plugins, ['dsh-self-restart']);
});

test('a configuration problem is reported by dsh_status instead of stopping the plugin', async () => {
  const { tools, log } = mount({ rowConfig: { restart: { gracefulMs: 5 } } });
  const value = await tools.get('dsh_status').execute({}, {});
  assert.equal(value.configurationIssues.length, 1);
  assert.match(value.configurationIssues[0], /restart\.gracefulMs/);
  assert.match(tools.get('dsh_status').output.render({}, value)[0].text, /Configuration issues/);
  assert.equal(log.entries.some((entry) => entry.level === 'warn'), true);

  // And the default is still in force, so the plugin remains usable.
  const applied = await tools.get('dsh_apply').execute({ dryRun: true }, {});
  assert.equal(applied.action, 'none');
});

test('dsh_restart refuses without a reason, without a session, and when disabled', async () => {
  const noReason = await mount().tools.get('dsh_restart').execute({}, { agent: { session: { id: 's' } } });
  assert.equal(noReason.ok, false);
  assert.equal(noReason.code, 'reason-required');
  assert.match(noReason.reason, /written into the ticket/);

  const blankReason = await mount().tools.get('dsh_restart').execute({ reason: '   ' }, { agent: { session: { id: 's' } } });
  assert.equal(blankReason.code, 'reason-required');

  const noSession = await mount().tools.get('dsh_restart').execute({ reason: 'x' }, {});
  assert.equal(noSession.ok, false);
  assert.equal(noSession.code, 'no-session');

  const disabled = await mount({ rowConfig: { enabled: false } }).tools
    .get('dsh_restart')
    .execute({ reason: 'x' }, { agent: { session: { id: 's' } } });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'disabled');
  assert.match(disabled.reason, /disabled in its configuration/);

  // Every refusal still renders as a readable line, because the model reads these.
  const rendered = mount().tools.get('dsh_restart').output.render({}, noSession);
  assert.match(rendered[0].text, /not armed: no-session/);
});

test('dsh_restart refuses on a platform it has no implementation for', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const refused = await mount().tools.get('dsh_restart').execute({ reason: 'x' }, { agent: { session: { id: 's' } } });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'unsupported-platform');
    assert.match(refused.reason, /Windows only/);
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
});

test('dsh_restart refuses while another session is in the way, and says how to override', async () => {
  const signals = [];
  const sessionList = async (_request, signal) => {
    signals.push(signal);
    return {
      items: [
        { sessionId: 'another-session', running: true, agentAvailable: true, updatedAt: Date.now() },
        { sessionId: 'mine', running: true, agentAvailable: true, updatedAt: Date.now() },
      ],
    };
  };
  const { tools } = mount({ sessionList });
  const refused = await tools.get('dsh_restart').execute({ reason: 'x' }, { agent: { session: { id: 'mine' } } });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'others-active');
  assert.match(refused.reason, /force: true/);
  assert.deepEqual(refused.activeSessions, ['another-session (running)'], 'the caller is not "another session"');
  // The controller's methods take a required AbortSignal, and a tool execution may
  // not carry one, so a real signal must always be supplied.
  assert.equal(signals.length, 1);
  assert.equal(typeof signals[0]?.throwIfAborted, 'function');
});

test('dsh_restart refuses when the guard itself cannot run', async () => {
  const sessionList = async () => {
    throw new Error('the session index is unavailable');
  };
  const { tools } = mount({ sessionList });
  const refused = await tools.get('dsh_restart').execute({ reason: 'x' }, { agent: { session: { id: 'mine' } } });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'guard-unavailable');
  assert.match(refused.reason, /refused rather than risking/);
});

test('dsh_ui_reload reports an unconfirmed reload rather than pretending', async () => {
  const { tools } = mount();
  const result = await tools.get('dsh_ui_reload').execute({ waitMs: 60 }, {});
  assert.equal(result.reloaded, false);
  assert.equal(typeof result.requestId, 'string');
  assert.equal(result.waitedMs, 60);
  assert.match(result.detail, /no browser page answered/);
  assert.match(tools.get('dsh_ui_reload').output.render({}, result)[0].text, /NOT confirmed/);
});

test('dsh_selfcheck says so when there is no ticket to check', async () => {
  const { tools } = mount();
  const result = await tools.get('dsh_selfcheck').execute({}, {});
  assert.equal(result.found, false);
  assert.equal(result.effective, 'unknown');
  assert.match(tools.get('dsh_selfcheck').output.render({}, result)[0].text, /No restart ticket was found/);

  const named = await tools.get('dsh_selfcheck').execute({ ticketId: '20261001T221500-7f3a' }, {});
  assert.equal(named.found, false);
});

test('dsh_selfcheck judges effectiveness from the fingerprint, the receipt and the boot record', async () => {
  const { tools, dataDir } = mount();
  const normalized = ticket({ ticketId: '20261001T221500-7f3a', hostPid: 111, createdAt: Date.now() });
  const dir = join(dataDir, 'restarts', normalized.ticketId);
  writeJsonAtomic(join(dir, FILES.ticket), normalized);
  writeJsonAtomic(join(dir, FILES.ready), { readyAt: Date.now(), flushed: true });
  writeJsonAtomic(join(dir, FILES.receipt), { phase: 'done', forced: true });

  const withoutBoot = await tools.get('dsh_selfcheck').execute({}, {});
  assert.equal(withoutBoot.found, true);
  assert.equal(withoutBoot.phase, 'released');
  assert.equal(withoutBoot.receiptPhase, 'done');
  assert.equal(withoutBoot.effective, 'no', 'the recorded fingerprint is a placeholder, so it cannot match');
  assert.deepEqual(withoutBoot.changedFiles, ['lib/index.js']);
  const reasons = withoutBoot.reasons.join(' ');
  assert.match(reasons, /no boot record/);
  assert.match(reasons, /forced restart/);
  assert.equal(withoutBoot.sameProcessGeneration, false);

  // A boot record from a different generation is what a real restart produces.
  writeJsonAtomic(join(dir, FILES.boot), { hostPid: 222, bootedAt: Date.now() });
  const laterGeneration = await tools.get('dsh_selfcheck').execute({ ticketId: normalized.ticketId }, {});
  assert.equal(laterGeneration.sameProcessGeneration, false);
  assert.equal(/names the running Host process id/.test(laterGeneration.reasons.join(' ')), false);
  assert.equal(/no boot record/.test(laterGeneration.reasons.join(' ')), false);

  // A ticket naming this process is the generation that asked for the restart,
  // and the check has to say so rather than implying a restart happened.
  writeJsonAtomic(join(dir, FILES.ticket), { ...normalized, hostPid: process.pid });
  const sameGeneration = await tools.get('dsh_selfcheck').execute({ ticketId: normalized.ticketId }, {});
  assert.equal(sameGeneration.sameProcessGeneration, true);
  assert.match(sameGeneration.reasons.join(' '), /names the running Host process id/);
});

test('the readiness gate ignores a turn end belonging to a session it is not waiting on', () => {
  const { listeners, dataDir } = mount();
  const gate = listeners.find((entry) => entry.name === 'session/event');

  gate.listener({ id: 'session-other' }, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } });
  gate.listener({ id: 'session-mine' }, { type: 'turn/start', seq: 5, data: { turn: 2 } });
  // No restart was requested, so nothing may be written and nothing may throw.
  assert.equal(existsSync(dataDir), false, 'an unrelated session must not create state');
});

test('the Host delivers a pending resume message under a deterministic request id', async () => {
  const captured = mount();
  const { dir, ticket: staged } = stageTicket(captured, { ticketId: '20261001T221500-000a' });

  const before = await callRoute(captured, 'status', {});
  assert.deepEqual(before.body.result.value.undeliveredTickets, [staged.ticketId]);
  assert.equal(before.body.result.value.pendingRestartTicket, null, 'nothing has armed a restart in this generation');

  const retry = await callRoute(captured, 'deliverRetry', { ticketId: staged.ticketId });
  assert.equal(retry.body.result.ok, true);
  assert.equal(retry.body.result.value.requestId, `self-restart:${staged.ticketId}`);

  // The message is admitted as an ordinary prompt, with a real AbortSignal,
  // because the controller's `prompt` dereferences it before doing anything.
  assert.equal(captured.prompts.length, 1);
  assert.equal(captured.prompts[0].request.requestId, `self-restart:${staged.ticketId}`);
  assert.equal(captured.prompts[0].request.sessionId, staged.sessionId);
  assert.equal(captured.prompts[0].request.mode, 'queue', 'the resume must open a new turn, not steer the current one');
  assert.equal(captured.prompts[0].request.content[0].type, 'text');
  assert.match(captured.prompts[0].request.content[0].text, /dsh_selfcheck/);
  assert.equal(captured.prompts[0].hasSignal, true);

  // Both receipts exist: the boot record that proves a new generation ran, and
  // the delivery record that proves the message was admitted.
  assert.equal(existsSync(join(dir, FILES.boot)), true);
  assert.equal(existsSync(join(dir, FILES.delivered)), true);
  const delivered = JSON.parse(readFileSync(join(dir, FILES.delivered), 'utf8'));
  assert.equal(delivered.requestId, `self-restart:${staged.ticketId}`);
  assert.equal(delivered.flushed, true, 'the flush is the durability barrier the delivery waits on');

  // A second ask is a no-op: the ticket is no longer undelivered.
  const again = await callRoute(captured, 'deliverRetry', { ticketId: staged.ticketId });
  assert.equal(again.body.result.ok, false);
  assert.equal(again.body.result.error.code, 'nothing-pending');
  assert.equal(captured.prompts.length, 1, 'a retry must never add a second copy of the resume message');

  const after = await callRoute(captured, 'status', {});
  assert.deepEqual(after.body.result.value.undeliveredTickets, []);
});

test('two delivery attempts at once still produce exactly one resume message', async () => {
  // The request id makes a *sequential* retry safe, so this is about concurrency:
  // without the lock both attempts would find an empty inbox before either had
  // appended to it, and the session would receive two copies.
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const captured = mount({
    promptImpl: async () => {
      await gate;
      return { accepted: true };
    },
  });
  stageTicket(captured, { ticketId: '20261001T221500-000b' });

  const first = callRoute(captured, 'deliverRetry', {});
  const second = callRoute(captured, 'deliverRetry', {});
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(captured.prompts.length, 1, 'a concurrent retry must not duplicate the message');
  const codes = [a.body.result, b.body.result].filter((result) => result.ok !== true).map((result) => result.error.code);
  assert.deepEqual(codes, ['nothing-pending'], 'the losing attempt reports that nothing is pending');
});

test('resume delivery switched off is honoured by both the status report and the retry', async () => {
  const captured = mount({ rowConfig: { resume: { enabled: false } } });
  stageTicket(captured, { ticketId: '20261001T221500-000c' });

  const status = await callRoute(captured, 'status', {});
  assert.deepEqual(status.body.result.value.undeliveredTickets, [], 'the page must not be asked for what the Host will not do');

  const retry = await callRoute(captured, 'deliverRetry', {});
  assert.equal(retry.body.result.ok, false);
  assert.equal(retry.body.result.error.code, 'resume-disabled');
  assert.equal(captured.prompts.length, 0);
});

test('a delivery that the session refuses is reported, and the ticket stays for a later try', async () => {
  const refused = Object.assign(new Error('the log is held by another writer'), { code: 'session/writer-held' });
  const captured = mount({
    promptImpl: async () => {
      throw refused;
    },
  });
  const { dir, ticket: staged } = stageTicket(captured, { ticketId: '20261001T221500-000d' });

  const retry = await callRoute(captured, 'deliverRetry', { ticketId: staged.ticketId });
  assert.equal(retry.body.result.ok, false);
  assert.equal(retry.body.result.error.code, 'session/writer-held');
  assert.equal(existsSync(join(dir, FILES.delivered)), false, 'nothing may claim a delivery that did not happen');
  assert.equal(existsSync(join(dir, FILES.boot)), true, 'but the ticket still knows a new generation ran');
  assert.match(readFileSync(join(dir, FILES.log), 'utf8'), /delivery-failed/);

  // The ticket is offered again, which is what makes the watchdog and the page's
  // fallback layer able to fix a transient refusal.
  const status = await callRoute(captured, 'status', {});
  assert.deepEqual(status.body.result.value.undeliveredTickets, [staged.ticketId]);
});

test('a boot record left behind by the replaced generation cannot make a real restart report itself as unchanged', async () => {
  // The exact failure this plugin was fixed for: the generation about to be
  // replaced delivered its own ticket on the way out and wrote its own boot
  // record, so every later reader - including the resume message - saw "the ticket
  // names the running process and the boot record agrees" about a restart that
  // really happened.
  const captured = mount();
  const replacedHostPid = 22412;
  const { dir, ticket: staged } = stageTicket(captured, { ticketId: '20261001T221500-0010', hostPid: replacedHostPid });
  writeJsonAtomic(join(dir, FILES.boot), {
    v: 1,
    ticketId: staged.ticketId,
    bootedAt: Date.now() - 5_000,
    hostPid: replacedHostPid,
    startedAt: Date.now() - 900_000,
  });

  const retry = await callRoute(captured, 'deliverRetry', { ticketId: staged.ticketId });
  assert.equal(retry.body.result.ok, true);

  // The record now describes the process that delivered, and it names what it
  // replaced instead of losing it.
  const boot = JSON.parse(readFileSync(join(dir, FILES.boot), 'utf8'));
  assert.equal(boot.hostPid, process.pid, 'the boot record must belong to the generation that spoke');
  assert.equal(boot.previousHostPid, replacedHostPid, 'what it overwrote is evidence, not noise');
  assert.equal(boot.rewrote, true);

  const text = captured.prompts[0].request.content[0].text;
  assert.match(text, new RegExp(`was ${replacedHostPid} -> now ${process.pid}`), 'the message must name both generations');
  assert.equal(/unchanged/.test(text), false, 'a restart that happened must never read as unchanged');
  assert.equal(/did NOT happen/.test(text), false);
});

test('the generation that armed a restart does not report its outcome while the restarter is alive', async () => {
  // The other half of the same defect: the doomed generation can win the race and
  // deliver the ticket itself, saying "this did not happen" about a restart that
  // is happening right now - and consuming the ticket, so the generation that
  // really runs the new code never gets to speak.
  const captured = mount();
  const { dir, ticket: staged } = stageTicket(captured, { ticketId: '20261001T221500-0011', hostPid: process.pid, createdAt: Date.now() });
  writeJsonAtomic(join(dir, FILES.ready), { v: 1, readyAt: Date.now() });
  // This process is alive, which is all the guard asks of a restarter process.
  appendJsonLine(join(dir, FILES.log), { ts: Date.now(), phase: 'launched', actor: 'host', restarterPid: process.pid });

  const retry = await callRoute(captured, 'deliverRetry', { ticketId: staged.ticketId });
  assert.equal(retry.body.result.ok, false);
  assert.equal(retry.body.result.error.code, 'restart-in-flight');
  assert.equal(captured.prompts.length, 0, 'no message may be sent while the outcome is unknown');
  assert.equal(existsSync(join(dir, FILES.delivered)), false);
  assert.equal(existsSync(join(dir, FILES.boot)), false, 'a deferred attempt writes no boot record either');
  assert.match(readFileSync(join(dir, FILES.log), 'utf8'), /delivery-deferred/);

  // Deferring is not dropping: the ticket is still offered, so the watchdog and
  // the page keep asking and a later attempt gets its chance.
  const status = await callRoute(captured, 'status', {});
  assert.deepEqual(status.body.result.value.undeliveredTickets, [staged.ticketId]);
});

test('a restart whose restarter is gone is reported as one that did not happen', async () => {
  const captured = mount();
  const { dir, ticket: staged } = stageTicket(captured, { ticketId: '20261001T221500-0012', hostPid: process.pid, createdAt: Date.now() });
  writeJsonAtomic(join(dir, FILES.ready), { v: 1, readyAt: Date.now() });
  appendJsonLine(join(dir, FILES.log), { ts: Date.now(), phase: 'launched', actor: 'host', restarterPid: 999_999_999 });

  const retry = await callRoute(captured, 'deliverRetry', { ticketId: staged.ticketId });
  assert.equal(retry.body.result.ok, true);
  assert.equal(JSON.parse(readFileSync(join(dir, FILES.boot), 'utf8')).hostPid, process.pid, 'the same generation is the honest answer here');

  const text = captured.prompts[0].request.content[0].text;
  assert.match(text, /did NOT happen/, 'the session has to be told the restart never happened');
  assert.match(text, new RegExp(`${process.pid} \\(unchanged\\)`));
});

test('with no restarter process id recorded, the outcome is deferred only inside the restart budget', async () => {
  const captured = mount();

  const young = stageTicket(captured, { ticketId: '20261001T221500-0013', hostPid: process.pid, createdAt: Date.now() });
  const deferred = await callRoute(captured, 'deliverRetry', { ticketId: young.ticket.ticketId });
  assert.equal(deferred.body.result.error.code, 'restart-in-flight', 'a restart that may still be starting must not be reported yet');

  // Past the restart's own budget a restart that was going to finish has finished,
  // so the same silence is now evidence that nothing is going to happen.
  const old = stageTicket(captured, { ticketId: '20261001T221500-0014', hostPid: process.pid, createdAt: Date.now() - 10 * 60_000 });
  const delivered = await callRoute(captured, 'deliverRetry', { ticketId: old.ticket.ticketId });
  assert.equal(delivered.body.result.ok, true);
  assert.match(captured.prompts.at(-1).request.content[0].text, /did NOT happen/);
});

test('the Chinese message says the same thing, in both directions', async () => {
  const captured = mount();
  const saved = process.env.DSH_LOCALE;
  process.env.DSH_LOCALE = 'zh-CN';
  try {
    const later = stageTicket(captured, { ticketId: '20261001T221500-0015', hostPid: 22412 });
    await callRoute(captured, 'deliverRetry', { ticketId: later.ticket.ticketId });
    const restarted = captured.prompts.at(-1).request.content[0].text;
    assert.match(restarted, new RegExp(`原为 22412 -> 现为 ${process.pid}`));
    assert.equal(restarted.includes('未变化'), false, '一次真实重启不能报「未变化」');

    const same = stageTicket(captured, { ticketId: '20261001T221500-0016', hostPid: process.pid, createdAt: Date.now() - 10 * 60_000 });
    await callRoute(captured, 'deliverRetry', { ticketId: same.ticket.ticketId });
    const notRestarted = captured.prompts.at(-1).request.content[0].text;
    assert.match(notRestarted, /重启并没有发生/);
    assert.match(notRestarted, new RegExp(`${process.pid} （未变化）`));
  } finally {
    if (saved === undefined) delete process.env.DSH_LOCALE;
    else process.env.DSH_LOCALE = saved;
  }
});

test('process liveness answers three ways, so "gone" can be told from "cannot be told"', () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(999_999_999), false);
  // Not "dead": a pid that cannot be inspected, or is not a process id at all,
  // must never be read as proof that a restart is over.
  assert.equal(processAlive(0), undefined);
  assert.equal(processAlive(undefined), undefined);
});

test('the deferral budget covers every wait the restarter itself performs', () => {
  assert.equal(restarterBudgetMs({ deadlineMs: 1_000, gracefulMs: 2_000, bootMs: 3_000 }), 1_000 + 2_000 + RESTARTER_GONE_WAIT_MS + 3_000 + 5_000);
  assert.equal(restarterBudgetMs({}), 90_000 + 15_000 + RESTARTER_GONE_WAIT_MS + 120_000 + 5_000);

  // The one wait the restarter does not take from the ticket must not drift: if
  // the script's own wait grows, this budget has to grow with it.
  const script = readFileSync(new URL('../tools/restarter.ps1', import.meta.url), 'utf8');
  assert.match(script, new RegExp(`Wait-Until -TimeoutMs ${RESTARTER_GONE_WAIT_MS}`), 'restarter.ps1 must still wait that long for the old instance to disappear');
});

test('the restarter is launched with its window hidden', () => {
  const args = restarterArgs('C:\\restarter.ps1', 'C:\\ticket');
  // A visible console window is a thing a person can close or Ctrl+C, and either
  // kills the restart after DSH was asked to close and before it was started again.
  const at = args.indexOf('-WindowStyle');
  assert.ok(at >= 0, 'the launch must ask for a hidden window');
  assert.equal(args[at + 1], 'Hidden');
  // And the rest of the argument list still says what the script needs to be told.
  assert.equal(args[args.indexOf('-File') + 1], 'C:\\restarter.ps1');
  assert.equal(args[args.indexOf('-TicketDir') + 1], 'C:\\ticket');
  assert.equal(args.includes('-NoInteractive'), false);

  // The restarter records what its own console looked like, so "the window is
  // hidden" is evidence in the ticket rather than a promise in a comment.
  const source = readFileSync(new URL('../tools/restarter.ps1', import.meta.url), 'utf8');
  assert.match(source, /consoleWindowVisible = \$script:ConsoleWindowVisible/);
  assert.match(source, /GetConsoleWindow\(\)/);
});

test('the private route answers the browser half and refuses what it cannot serve', async () => {
  const captured = mount();

  const hello = await callRoute(captured, 'hello', {});
  assert.equal(hello.code, 200);
  assert.equal(hello.body.result.value.plugin, 'dsh-self-restart');
  assert.equal(hello.body.result.value.hostPid, process.pid);

  const status = await callRoute(captured, 'status', {});
  assert.equal(status.body.result.value.restartPending, false);
  assert.equal(status.body.result.value.pendingRestartTicket, null);
  assert.deepEqual(status.body.result.value.undeliveredTickets, []);

  const unknown = await callRoute(captured, 'nonsense', {});
  assert.equal(unknown.body.result.ok, false);
  assert.equal(unknown.body.result.error.code, 'unknown-endpoint');

  const noRequest = await callRoute(captured, 'reloadAck', { requestId: 'nobody' });
  assert.equal(noRequest.body.result.error.code, 'no-such-request');

  const nothingPending = await callRoute(captured, 'deliverRetry', {});
  assert.equal(nothingPending.body.result.error.code, 'nothing-pending');
});

test('the route fails closed when the connection cannot vet the caller', async () => {
  // `requestRejection` absent is exactly the deployment the fence must refuse:
  // this route can close and relaunch the application, so "cannot prove who is
  // calling" has to mean "does not answer".
  const { routes } = mount({ connection: {} });
  const handler = routes[0].handler;

  const response = {};
  await handler(
    { method: 'POST', url: `${CHANNEL}/hello`, headers: {}, on: () => {}, destroy: () => {} },
    {
      writeHead: (code) => {
        response.code = code;
      },
      end: () => {},
    },
  );
  assert.equal(response.code, 403, 'a route that cannot prove who is calling it must not answer');
});

test('the route accepts a WebServer-admitted owner Peer on DSH 0.4+ and refuses aborted or non-owner peers', async () => {
  const { routes } = mount({ connection: {} });
  const handler = routes[0].handler;
  const makeReq = () => {
    const text = JSON.stringify({ type: 'client-request', rpcId: 'r-peer', method: 'hello', payload: {} });
    const req = {
      method: 'POST',
      url: `${CHANNEL}/hello`,
      headers: { 'content-type': 'application/json' },
      on: (event, listener) => {
        if (event === 'data') listener(Buffer.from(text));
        if (event === 'end') listener();
        return req;
      },
      destroy: () => {},
    };
    return req;
  };

  const allowed = {};
  await handler(
    makeReq(),
    { writeHead: (code) => { allowed.code = code; }, end: (body) => { allowed.body = JSON.parse(body); } },
    { principal: { kind: 'owner' }, signal: new AbortController().signal },
  );
  assert.equal(allowed.code, 200);
  assert.equal(allowed.body.result.ok, true);

  const abortedController = new AbortController();
  abortedController.abort();
  const aborted = {};
  await handler(
    makeReq(),
    { writeHead: (code) => { aborted.code = code; }, end: () => {} },
    { principal: { kind: 'owner' }, signal: abortedController.signal },
  );
  assert.equal(aborted.code, 401);

  const nonOwner = {};
  await handler(
    makeReq(),
    { writeHead: (code) => { nonOwner.code = code; }, end: () => {} },
    { principal: { kind: 'guest' }, signal: new AbortController().signal },
  );
  assert.equal(nonOwner.code, 403);
});

test('the route refuses a caller the connection rejects, and a body it cannot read', async () => {
  const rejecting = mount({ connection: { requestRejection: () => 403 } });
  const rejectingHandler = rejecting.routes[0].handler;
  const rejected = {};
  await rejectingHandler(
    { method: 'POST', url: `${CHANNEL}/hello`, headers: {}, on: () => {}, destroy: () => {} },
    {
      writeHead: (code) => {
        rejected.code = code;
      },
      end: () => {},
    },
  );
  assert.equal(rejected.code, 403);

  const accepting = mount();
  const handler = accepting.routes[0].handler;
  /** @returns the response for one raw request */
  async function raw({ method, contentType, text }) {
    const request = {
      method,
      url: `${CHANNEL}/hello`,
      headers: { 'content-type': contentType },
      on: (event, listener) => {
        if (event === 'data') listener(Buffer.from(text));
        if (event === 'end') listener();
        return request;
      },
      destroy: () => {},
    };
    const response = {};
    await handler(request, {
      writeHead: (code) => {
        response.code = code;
      },
      end: (body) => {
        response.body = body;
      },
    });
    return response;
  }

  assert.equal((await raw({ method: 'GET', contentType: 'application/json', text: '{}' })).code, 404);
  assert.equal((await raw({ method: 'POST', contentType: 'text/plain', text: '{}' })).code, 415);
  assert.equal((await raw({ method: 'POST', contentType: 'application/json', text: '{ not json' })).code, 400);
  const envelope = await raw({ method: 'POST', contentType: 'application/json', text: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'other' }) });
  assert.equal(JSON.parse(envelope.body).result.error.code, 'bad-request');
});

test('unmounting disposes what was registered, and mounting writes nothing by itself', () => {
  const captured = mount();
  const labels = captured.disposers.map((entry) => entry.label);
  assert.deepEqual(labels, ['dsh-self-restart: rpc channel', 'dsh-self-restart lifecycle']);
  // The lifecycle disposer owns the tool registrations and the readiness gate, so
  // running it has to be safe and has to be what removes them.
  for (const { dispose } of captured.disposers) {
    if (typeof dispose === 'function') assert.doesNotThrow(() => dispose());
  }
  // Registration alone must not create a data directory: the plugin only writes
  // when something actually happened, and the ticket directory is created on
  // demand rather than at load.
  assert.equal(existsSync(captured.dataDir), false);
  assert.deepEqual(readdirSync(captured.home), []);
});
