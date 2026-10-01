/**
 * The words that come back after a restart.
 *
 * The resume message is admitted through the session controller, which stamps it
 * with `source = { kind: 'user' }`. That means it is not a system note and not a
 * plugin channel: it is a line in the conversation, rendered as the user's own
 * bubble, visible to the user, and refutable by them. That property is deliberate,
 * and it is also why this module exists: the text is built from a fixed template
 * plus values the plugin itself produced, so nothing outside the current session's
 * own tool call can put arbitrary instructions into it.
 *
 * The template therefore has two jobs beyond being readable: it must carry the
 * self-check instructions (so the next turn verifies the restart instead of
 * assuming it), and it must be honest when the restart was forced or the handover
 * hint was empty.
 *
 * @module dsh-self-restart/template
 */

/** Longest handover hint kept, in characters. */
export const MAX_HINT_CHARS = 600;

/** Longest reason kept, in characters. */
export const MAX_REASON_CHARS = 300;

/** The dictionaries. Kept here rather than in a locale file so the Host half has no file dependency. */
const DICTIONARIES = {
  en: {
    heading: 'Restarted and back. Continue where you left off.',
    headingNoRestart: 'The restart did NOT happen. This is still the same process.',
    noRestart:
      'The ticket names the running process and the boot record agrees, so no new generation started: the application was never closed and reopened. Whatever needed the restart still has not had one. Say so plainly instead of continuing as though it had worked, and read the execution trail for the step that stopped.',
    ticket: 'Ticket',
    reason: 'Reason',
    generation: 'Process generation',
    previous: 'was',
    now: 'now',
    unchanged: '(unchanged)',
    handover: 'Handover from the previous turn',
    noHandover: '(none was given)',
    forced:
      'Note: the previous turn did not reach a clean end before the process was replaced, and the restart did not wait for one. Its tail may be missing; DSH closes an interrupted turn itself when it resumes the session.',
    expected: 'Expected fingerprint of the reloaded code',
    expectedNone: '(not recorded)',
    stepsHeading: 'Do these two things before the actual work:',
    step1: 'Call `dsh_selfcheck` and compare the fingerprint it reports with the expected one above. If they differ, say so plainly - the new code did not load.',
    step2: 'Read the execution trail and receipt under',
    step2Tail: 'and if the recorded phase is not `done`, say exactly which step it stopped at.',
    trailer: 'Then continue the task from the handover note.',
  },
  zh: {
    heading: '已重启并恢复。请接着上一轮继续。',
    headingNoRestart: '重启并没有发生。现在还是同一个进程。',
    noRestart:
      '票据记录的是当前正在运行的这个进程，启动记录也一致：没有新一代进程起来，也就是说应用从未被关闭并重新打开。需要重启才能生效的东西，仍然没有生效。请直说，不要当成成功继续做；并读取执行轨迹，找出它停在了哪一步。',
    ticket: '票据',
    reason: '原因',
    generation: '进程代',
    previous: '原为',
    now: '现为',
    unchanged: '（未变化）',
    handover: '上一轮交接',
    noHandover: '（未提供）',
    forced: '注意：替换进程之前，上一轮没有正常结束，重启也没有等它结束。它的尾部可能缺失；DSH 在恢复会话时会自己收尾一个被中断的回合。',
    expected: '重新加载的代码的期望指纹',
    expectedNone: '（未记录）',
    stepsHeading: '开始正事之前，先做这两件事：',
    step1: '调用 `dsh_selfcheck`，把它报出的指纹与上面的期望值对比。不一致就直说——新代码没有加载。',
    step2: '读取执行轨迹与回执，位置：',
    step2Tail: '如果记录的 phase 不是 `done`，请明确指出它停在了哪一步。',
    trailer: '然后按交接说明继续原任务。',
  },
};

/**
 * Normalize a locale tag to a dictionary this module has.
 *
 * @param value - e.g. `zh-CN`, `en`
 * @returns `en` or `zh`
 */
export function normalizeLocale(value) {
  if (typeof value !== 'string') return 'en';
  return value.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/**
 * Collapse injected text to one safe, bounded line.
 *
 * The hint is authored by the model in the same session, so it is not an
 * adversarial input; it is, however, unbounded, and a resume message that grows to
 * a thousand lines is a worse conversation than one that drops the excess. Control
 * characters and newlines are removed so the hint cannot restructure the template
 * around it.
 *
 * @param value - candidate text
 * @param limit - maximum characters kept
 * @returns the cleaned text, or undefined when there is nothing left
 */
export function sanitizeInline(value, limit) {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (cleaned === '') return undefined;
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, Math.max(0, limit - 3))}...`;
}

/**
 * Render the expected-fingerprint block.
 *
 * @param expect - a ticket's `expect` block
 * @param t - the dictionary
 * @returns one bullet per recorded file, or the empty-marker
 */
function fingerprintLines(expect, t) {
  const files = expect?.files ?? {};
  const names = Object.keys(files);
  if (names.length === 0) return [`- ${t.expectedNone}`];
  return names.map((name) => `- \`${name}\` = \`${files[name]}\``);
}

/**
 * Build the resume message for one ticket.
 *
 * @param options - the handover
 * @param options.ticket - the normalized ticket this restart belongs to
 * @param options.receipt - the restarter's receipt, when one was written
 * @param options.boot - the current generation's boot record, when one was written
 * @param options.logPath - the execution trail a reader can open
 * @param options.directory - the ticket directory a reader can open
 * @param options.locale - `en` or `zh`
 * @returns the message text
 */
export function resumeText({ ticket, receipt, boot, logPath, directory, locale }) {
  const t = DICTIONARIES[normalizeLocale(locale)];
  const lines = [];

  // Whether a new generation is actually running. This is the difference between a
  // message that says "continue" and one that says "this did not work", and getting
  // it wrong is how a plugin tells an agent a restart succeeded when DSH never
  // closed - which is exactly what happened the first time this one was used.
  const sameGeneration = Number.isInteger(ticket.hostPid) && Number.isInteger(boot?.hostPid) && ticket.hostPid === boot.hostPid;

  lines.push(sameGeneration ? t.headingNoRestart : t.heading);
  if (sameGeneration) {
    lines.push('');
    lines.push(t.noRestart);
  }
  lines.push('');
  lines.push(`${t.ticket}: \`${ticket.ticketId}\``);
  const reason = sanitizeInline(ticket.reason, MAX_REASON_CHARS);
  if (reason !== undefined) lines.push(`${t.reason}: ${reason}`);
  if (Number.isInteger(ticket.hostPid) && Number.isInteger(boot?.hostPid)) {
    lines.push(
      sameGeneration
        ? `${t.generation}: ${ticket.hostPid} ${t.unchanged}`
        : `${t.generation}: ${t.previous} ${ticket.hostPid} -> ${t.now} ${boot.hostPid}`,
    );
  }

  lines.push('');
  lines.push(`${t.handover}:`);
  const hint = sanitizeInline(ticket.resumeHint, MAX_HINT_CHARS);
  lines.push(hint === undefined ? `- ${t.noHandover}` : `- ${hint}`);

  if (receipt?.forced === true || receipt?.readyForced === true) {
    lines.push('');
    lines.push(t.forced);
  }

  lines.push('');
  lines.push(`${t.expected}:`);
  lines.push(...fingerprintLines(ticket.expect, t));

  lines.push('');
  lines.push(t.stepsHeading);
  lines.push(`1. ${t.step1}`);
  lines.push(`2. ${t.step2} \`${logPath ?? directory ?? '(plugin data directory)'}\` ${t.step2Tail}`);

  lines.push('');
  lines.push(t.trailer);
  return lines.join('\n');
}

/**
 * The sentence the ticket's own generator uses when the model gave no handover.
 *
 * @param locale - `en` or `zh`
 * @returns a fixed line
 */
export function defaultHandover(locale) {
  return normalizeLocale(locale) === 'zh'
    ? '（上一轮未提供交接说明。）'
    : '(The previous turn left no handover note.)';
}
