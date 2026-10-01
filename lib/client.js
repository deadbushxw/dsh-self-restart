/**
 * dsh-self-restart - the browser half.
 *
 * Two jobs, and both exist because the Host cannot do them:
 *
 *   1. **Reload the page.** The packaged desktop application installs its own
 *      application menu, and that menu carries no reload item outside a
 *      development build, so neither a user nor an agent has any way to refresh
 *      the interface. `window.location.reload()` is all it takes; what was
 *      missing was an entry point.
 *   2. **Be the Host's hands in the page.** The Host can ask for a reload but
 *      cannot perform one, and cannot push anything into a page at all. So this
 *      half long-polls the Host's private route, acts on what it is asked to do,
 *      and reports back with the only evidence that counts: the page it is
 *      running in came back.
 *
 * A reload is deliberately *not* a restart. It keeps session history, drafts and
 * any running turn, because those live in the Host, and the shell restores the
 * last session from `localStorage`. It does close embedded browser tabs and lose
 * unsaved in-page state, which is why the button asks before it acts.
 *
 * Constraints this file respects
 * ------------------------------
 *  - No Harness Client package is imported. React comes from the browser module
 *    table via `require`, and everything else is theme CSS variables, which
 *    degrade in appearance rather than in function if a token is renamed.
 *  - Every resource is registered through `ctx.effect`, so unloading removes it.
 *  - Nothing is trusted to work: every Host call is guarded and every failure is
 *    contained, because a plugin that throws while rendering blanks its whole slot
 *    entry and takes the control down with it.
 *
 * @see lib/index.js for the Host half and the wire contract.
 */

window.__ModuleLoader__.load({
  // Must equal the package name: client halves are registered by package id.
  id: 'dsh-self-restart',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Package name; also the Loader row id. */
    const PACKAGE_NAME = 'dsh-self-restart';
    /** Locale dictionary namespace owned by this plugin. */
    const NS = 'dsh-self-restart';
    /** The Host route this half talks to. Must match lib/channel.js. */
    const CHANNEL = '/self-restart';
    /** Where a reload in flight is remembered across the reload itself. */
    const PENDING_KEY = 'dsh-self-restart.pending-reload';
    /** How long to wait before re-polling after a failed call. */
    const RETRY_MS = 3_000;
    /**
     * Shortest gap between two polls.
     *
     * The Host holds a poll open until there is something to answer, so in a
     * healthy deployment this floor never applies. It exists because the
     * alternative - re-polling the instant an empty answer arrives - turns any
     * deployment that answers immediately (an older Host, a proxy, an error page)
     * into a tight loop hammering it for the whole life of the tab.
     */
    const MIN_POLL_GAP_MS = 750;
    /**
     * How long to leave the Host to deliver a resume message before asking it to
     * try again.
     *
     * The Host starts its own attempt a couple of seconds after it boots. This is
     * deliberately much later, so the Host's attempt wins and this layer only ever
     * fires when that one did not happen or did not succeed.
     */
    const FALLBACK_DELIVERY_DELAY_MS = 20_000;

    const zh = {
      buttonTitle: '刷新界面',
      buttonLabel: '刷新',
      confirm: '刷新界面？会话与草稿会保留，页面内嵌的浏览器标签会关闭。',
    };

    const en = {
      buttonTitle: 'Reload the interface',
      buttonLabel: 'Reload',
      confirm: 'Reload the interface? The session and your drafts are kept; embedded browser tabs are closed.',
    };

    /**
     * Resolve one string for the control, and never render the key.
     *
     * A slot hands its occupant a `t` that is bound to a namespace, and when that
     * binding does not contain the key - because the locale service is absent,
     * because it registered late, or because the plugin's dictionary is not in the
     * namespace the slot bound - the lookup returns the key it was given. The first
     * version of this control rendered that straight into the sidebar, so the button
     * said `buttonLabel`.
     *
     * The dictionary is still the first choice, so a deployment that does resolve
     * the key gets the proper translation. The literal is the last resort, and the
     * key is never the answer.
     *
     * @param translate - the lookup to try first
     * @param key - dictionary key
     * @returns a string a person can read
     */
    function labelFor(translate, key) {
      let value;
      try {
        value = translate(key);
      } catch {
        value = undefined;
      }
      if (typeof value === 'string' && value !== '' && value !== key) return value;
      const pageLanguage = typeof document === 'undefined' ? '' : String(document.documentElement?.lang ?? '');
      const browserLanguage = typeof navigator === 'undefined' ? '' : String(navigator.language ?? '');
      const preferred = /^zh\b/iu.test(pageLanguage) || /^zh\b/iu.test(browserLanguage) ? zh : en;
      return preferred[key] ?? en[key] ?? key;
    }

    /**
     * Reload this page, remembering that a reload was requested.
     *
     * The request id survives the reload in `sessionStorage`, which is what lets
     * the *next* page report success to the Host. Without it a reload would be
     * indistinguishable from a page opened by hand, and the tool would have
     * nothing to point at.
     *
     * @param requestId - the Host's request id, or a locally minted one
     */
    function reloadNow(requestId) {
      try {
        window.sessionStorage.setItem(PENDING_KEY, String(requestId));
      } catch {
        /* private mode: the acknowledgement will simply not be sent */
      }
      window.location.reload();
    }

    /**
     * Mount the browser half.
     *
     * @param ctx - browser plugin context
     */
    function apply(ctx) {
      const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined;
      let t = (key) => (Object.prototype.hasOwnProperty.call(en, key) ? en[key] : key);
      if (locale !== undefined && locale !== null && typeof locale.register === 'function') {
        ctx.effect(() => locale.register(NS, { zh, en }), `${PACKAGE_NAME}: dictionaries`);
        if (typeof locale.bind === 'function') {
          const bound = locale.bind(NS);
          t = (key) => bound(key);
        }
      }

      const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined;
      const modules = typeof ctx.get === 'function' ? ctx.get('modules') : undefined;

      /**
       * Call one Host operation.
       *
       * @param endpoint - operation name
       * @param payload - JSON payload
       * @returns the operation's `value`
       * @throws when the Host is unreachable or refused the call
       */
      async function callHost(endpoint, payload) {
        if (connection === null || connection === undefined || typeof connection.rpc?.call !== 'function') throw new Error('host-missing');
        const carried = await connection.rpc.call(CHANNEL, endpoint, payload);
        if (carried === null || typeof carried !== 'object') throw new Error('host-missing');
        if (carried.ok !== true) throw new Error(carried.error?.code ?? 'failed');
        return carried.value;
      }

      /**
       * Acknowledge a reload that has just completed.
       *
       * This runs on every page load, before anything else, and is the only
       * evidence the Host has that its request worked.
       */
      async function acknowledgePendingReload() {
        let requestId = null;
        try {
          requestId = window.sessionStorage.getItem(PENDING_KEY);
        } catch {
          requestId = null;
        }
        if (requestId === null || requestId === '') return;
        try {
          window.sessionStorage.removeItem(PENDING_KEY);
        } catch {
          /* nothing further to do */
        }
        try {
          await callHost('reloadAck', {
            requestId,
            ok: true,
            detail: `the page reloaded and reported itself back (${window.location.pathname})`,
          });
        } catch {
          // The Host may not be waiting any more: the request timed out, or this
          // page belongs to a different DSH instance. Nothing to fix either way.
        }
      }

      /**
       * Retry the client module loader's failed entries.
       *
       * The cheapest repair there is: a client plugin that failed to load is
       * retried in place, with no reload and no restart. Optional-chained because
       * the loader's shape is not part of a published contract.
       *
       * @returns `{ ok, detail }`
       */
      function retryModuleEntries() {
        const entries = modules?.entries;
        if (entries === undefined || typeof entries.retry !== 'function') {
          return { ok: false, detail: 'this deployment exposes no client module retry; reload the page instead' };
        }
        try {
          entries.retry();
          return { ok: true, detail: 'the client module loader was asked to retry its failed entries' };
        } catch (error) {
          return { ok: false, detail: `the client module loader refused the retry: ${String(error?.message ?? error)}` };
        }
      }

      /**
       * Ask the Host to retry a resume message an earlier generation could not deliver.
       *
       * This is the second of the three delivery layers described in README.md. The
       * Host retries on its own timer, but a timer is not an event, and this fires
       * when the page comes up - which is when somebody would notice that the turn
       * they were promised never arrived.
       *
       * It asks the Host rather than writing anything itself, and it waits first so
       * the Host's own boot delivery gets its chance. The request id is derived from
       * the ticket, so a retry cannot add a second message; and a ticket that was
       * already delivered is simply no longer undelivered, which makes this a no-op.
       *
       * @returns `{ asked, ticketId? }`
       */
      async function nudgeUndeliveredResume() {
        const status = await callHost('status', {});
        const undelivered = status?.undeliveredTickets;
        if (!Array.isArray(undelivered) || undelivered.length === 0) return { asked: false };
        const ticketId = undelivered[0];
        await callHost('deliverRetry', { ticketId });
        return { asked: true, ticketId };
      }

      /**
       * Long-poll the Host for work until the plugin unloads.
       *
       * A long poll rather than a push, because the Host has no channel into the
       * page. A long poll rather than a short interval, because this runs for the
       * whole life of the tab: a request every second to learn that nothing
       * happened is a worse neighbour than one request that is answered when
       * something does.
       *
       * @param options - control
       * @param options.initialDelayMs - delay before the first poll
       * @returns a disposer
       */
      function startPolling({ initialDelayMs = 1_500 } = {}) {
        let stopped = false;
        let timer = null;

        const loop = async () => {
          if (stopped) return;
          try {
            const answer = await callHost('reloadPending', {});
            if (stopped) return;
            const request = answer?.request ?? null;
            if (request === null || request === undefined) {
              timer = setTimeout(loop, MIN_POLL_GAP_MS);
              return;
            }
            if (request.mode === 'entries-retry') {
              const outcome = retryModuleEntries();
              try {
                await callHost('reloadAck', { requestId: request.requestId, ok: outcome.ok, detail: outcome.detail });
              } catch {
                /* the Host stopped waiting */
              }
              timer = setTimeout(loop, MIN_POLL_GAP_MS);
              return;
            }
            // A reload: this loop never runs again in this page.
            reloadNow(request.requestId);
          } catch {
            if (stopped) return;
            timer = setTimeout(loop, RETRY_MS);
          }
        };

        timer = setTimeout(loop, initialDelayMs);
        return () => {
          stopped = true;
          if (timer !== null) clearTimeout(timer);
        };
      }

      /**
       * The sidebar-foot control.
       *
       * One button, no state, no hooks: a control that throws while rendering
       * takes its whole slot entry down, so the smallest possible component is
       * also the most robust one. The confirmation is the browser's own, because
       * a reload closes embedded tabs and only the user knows whether that
       * matters right now.
       *
       * @param props - slot props; only `t` is used, and only when present
       * @returns the control
       */
      function ReloadAction(props) {
        const translate = typeof props?.t === 'function' ? props.t : t;
        const title = labelFor(translate, 'buttonTitle');
        const label = labelFor(translate, 'buttonLabel');
        return h(
          'button',
          {
            type: 'button',
            title,
            'aria-label': title,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 8px',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: '6px',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary)',
              font: 'inherit',
              fontSize: '12px',
              cursor: 'pointer',
            },
            onClick: () => {
              if (window.confirm(labelFor(translate, 'confirm'))) reloadNow(`user-${Date.now().toString(36)}`);
            },
          },
          label,
        );
      }

      ctx.effect(() => {
        const stopPolling = startPolling();
        void acknowledgePendingReload();
        // The Host delivers the resume message itself shortly after it boots. This
        // is the layer behind it, scheduled late enough that the Host's own attempt
        // always gets its chance first.
        const fallbackDelivery = setTimeout(() => {
          nudgeUndeliveredResume().catch(() => {
            /* the Host may not be reachable yet, and the Host retries on its own */
          });
        }, FALLBACK_DELIVERY_DELAY_MS);
        return () => {
          clearTimeout(fallbackDelivery);
          stopPolling();
        };
      }, `${PACKAGE_NAME}: host contact`);

      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register({ name: 'sidebar.footer.action', id: PACKAGE_NAME, order: 50, label: 'Reload', locale: NS }, ReloadAction),
          ),
        `${PACKAGE_NAME}: reload control`,
      );
    }

    return { inject: ['slots'], apply };
  },
});
