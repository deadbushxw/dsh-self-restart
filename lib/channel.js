/**
 * The private Host route the browser half talks to.
 *
 * Why this file exists instead of `connection.rpc.handle`
 * ------------------------------------------------------
 * DSH ships a convenience call for registering a channel:
 * `ctx.connection.rpc.handle(path, handler)`. It does not work from a
 * third-party plugin: its implementation registers the route on the context that
 * *read* the Connection service, and for a plugin that context cannot resolve
 * `webServer`, so the call throws `cannot get property "webServer" without
 * inject` even from inside a correctly scoped `ctx.inject([..., 'webServer'], …)`.
 * Registering the route directly from that scope does work.
 *
 * So this plugin registers its own route and speaks the same small wire contract
 * the browser's `connection.rpc.call` already speaks: one JSON request envelope
 * in, one response envelope out. Reimplementing those two objects is cheaper than
 * the alternative, which is having no browser half at all.
 *
 * The contract
 * ------------
 * Request: `POST <channel>/<endpoint>`, `application/json`, body
 * `{ type: 'client-request', rpcId, method, payload }`.
 * Response: `{ type: 'server-response', rpcId, result }` where `result` is
 * `{ ok: true, value }` or `{ ok: false, error: { code, message, details } }`.
 *
 * The route is fenced exactly like DSH's own: the Host/Origin and browser-auth
 * check runs first, and a deployment where that check is unavailable gets a
 * refusal rather than an open endpoint. This matters more here than in most
 * plugins, because these endpoints can close and relaunch the application.
 *
 * @module dsh-self-restart/channel
 */

/** Private RPC channel. Must match Connection's `^/[A-Za-z0-9._~-]+$` grammar and may not be `/api`. */
export const CHANNEL = '/self-restart';

/** Largest request body this route will read, in bytes. */
const MAX_BODY_BYTES = 64 * 1024;

/** Whether one path segment is a legal endpoint name. */
const SEGMENT = /^[A-Za-z0-9_$.-]+$/u;

/**
 * Extract the endpoint from a request path.
 *
 * @param pathname - the request's path
 * @returns the endpoint name, or undefined when the path is not this channel's
 */
export function endpointOf(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(`${CHANNEL}/`)) return undefined;
  const rest = pathname.slice(CHANNEL.length + 1);
  if (rest === '' || rest.includes('/')) return undefined;
  if (rest === '.' || rest === '..' || !SEGMENT.test(rest)) return undefined;
  return rest;
}

/**
 * Build a success envelope.
 *
 * @param value - JSON-serializable result
 * @returns the wire envelope
 */
export function ok(value) {
  return { ok: true, value };
}

/**
 * Build a failure envelope.
 *
 * `details` is always an object because the browser's response parser rejects a
 * non-object there, which would turn a precise refusal into a transport error.
 *
 * @param code - stable machine-readable reason
 * @param message - one sentence for a human
 * @param details - optional extra fields
 * @returns the wire envelope
 */
export function fail(code, message, details = {}) {
  return { ok: false, error: { code, message, details } };
}

/**
 * Read a request body, refusing anything implausibly large.
 *
 * @param req - node request
 * @returns the body text
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Write one response envelope.
 *
 * @param res - node response
 * @param rpcId - the correlation id, echoed back
 * @param result - the envelope's `result` member
 */
function send(res, rpcId, result) {
  const body = JSON.stringify({ type: 'server-response', rpcId, result });
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Build the node-style route handler for {@link CHANNEL}.
 *
 * `webServer.register` takes a plain `(req, res)` handler rather than a fetch
 * handler, so this owns the whole response lifecycle: the fence, the method and
 * content-type checks, the envelope parse, the dispatch, and every failure path.
 * Nothing throws out of it - a route that throws leaves the socket hanging, which
 * the browser reports as a transport failure with no reason attached.
 *
 * @param options - wiring
 * @param options.handler - `{ [endpoint]: (payload) => Promise<envelope> }`
 * @param options.connection - the Host Connection service, for its request fence
 * @param options.log - logger
 * @returns the route handler
 */
export function createRpcRoute({ handler, connection, log }) {
  return async (req, res, peer) => {
    // Fence first, and fail closed: an endpoint that cannot prove who is calling
    // it must not answer at all. On DSH 0.3.x `requestRejection` is the check
    // DSH's own routes use; on DSH 0.4+ `webServer` enforces Host/Origin and
    // credential checks via `webserver/authorize` (default auth: 'required') and
    // hands the admitted Peer as the third argument.
    try {
      if (typeof connection?.requestRejection === 'function') {
        const rejection = connection.requestRejection(req);
        if (rejection !== undefined) {
          res.writeHead(rejection);
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
          return;
        }
      } else if (peer !== undefined && peer !== null) {
        if (peer.signal?.aborted) {
          res.writeHead(401);
          res.end('unauthorized');
          return;
        }
        if (peer.principal !== undefined && peer.principal?.kind !== 'owner') {
          res.writeHead(403);
          res.end('forbidden');
          return;
        }
      } else {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
    } catch (error) {
      log?.warn?.(`dsh-self-restart: refused a channel request: ${error?.message ?? error}`);
      res.writeHead(403);
      res.end('forbidden');
      return;
    }

    const endpoint = endpointOf(new URL(req.url ?? '/', 'http://host').pathname);
    if (req.method !== 'POST' || endpoint === undefined) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const contentType = String(req.headers['content-type'] ?? '')
      .split(';', 1)[0]
      .trim()
      .toLowerCase();
    if (contentType !== 'application/json') {
      res.writeHead(415);
      res.end('content type must be application/json');
      return;
    }

    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      log?.debug?.(`dsh-self-restart: unreadable channel body: ${error?.message ?? error}`);
      res.writeHead(400);
      res.end('body is not JSON');
      return;
    }

    const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : '';
    if (body?.type !== 'client-request' || typeof body?.method !== 'string' || body.method !== endpoint || rpcId === '') {
      send(res, rpcId, fail('bad-request', 'invalid client-request message'));
      return;
    }

    const method = handler?.[endpoint];
    if (typeof method !== 'function') {
      send(res, rpcId, fail('unknown-endpoint', `No such self-restart operation: ${endpoint}`));
      return;
    }

    try {
      send(res, rpcId, (await method(body.payload)) ?? ok(null));
    } catch (error) {
      // A thrown handler must become an envelope: returning nothing here would
      // abort the response, and the browser would report a transport failure with
      // no reason attached.
      log?.error?.(`dsh-self-restart: ${endpoint} failed: ${error?.stack ?? error}`);
      send(res, rpcId, fail('internal', `self-restart ${endpoint} failed: ${error?.message ?? error}`));
    }
  };
}
