/**
 * Outbound messages stay in SQLite until a channel has taken them.
 *
 * `scheduled_for` is when to send a row next. A row without one is being sent
 * by the request that stored it, or is finished: sent, or refused for good.
 */
import crypto from 'crypto';

import {
  getBatchedMessages,
  getDueMessages,
  getOutboundMessage,
  insertOutboundMessage,
  recoverOutboundMessages,
  replaceMessageContent,
  rescheduleMessage,
  updateMessageStatus,
} from './db/index.js';
import type { MessageTemplate, OutboundMessage } from './db/index.js';
import { logger } from './logger.js';
import { Channel, SendError } from './types.js';

export type SendFn = (jid: string, text: string) => Promise<void>;

const MAX_QUICK_RETRIES = 3;
/** With the delays of `nextAttempt`, about a day. */
const MAX_ATTEMPTS = 32;
const MINUTE_MS = 60_000;
const POLL_MS = 15_000;

// --- Template rendering ---

const TEMPLATE_RENDERERS: Record<MessageTemplate, (content: string) => string> =
  {
    alert: (content) => `🚨 *Alert*\n\n${content}`,
    digest: (content) => `📋 *Digest*\n\n${content}`,
    notification: (content) => `🔔 ${content}`,
    custom: (content) => content,
  };

export function renderTemplate(
  template: MessageTemplate,
  content: string,
): string {
  const renderer = TEMPLATE_RENDERERS[template];
  return renderer ? renderer(content) : content;
}

function renderTogether(messages: OutboundMessage[]): string {
  const rendered = messages.map((m) => renderTemplate(m.template, m.content));
  if (rendered.length === 1) return rendered[0];
  return `📦 *Batched messages (${rendered.length})*\n\n${rendered.map((r, i) => `${i + 1}. ${r}`).join('\n\n')}`;
}

// --- Delivery ---

/** 1 minute after the quick retries, doubling to an hour; null to give up. */
function nextAttempt(attempts: number): string | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  const minutes = Math.min(60, 2 ** Math.max(0, attempts - 4));
  return new Date(Date.now() + minutes * MINUTE_MS).toISOString();
}

/** Record that these rows were not sent. Returns whether to try again. */
function recordFailure(ids: string[], err: unknown): boolean {
  const permanent = err instanceof SendError && err.permanent;
  const reason = err instanceof Error ? err.message : 'Unknown delivery error';
  let willRetry = false;
  for (const id of ids) {
    updateMessageStatus(id, 'failed', reason);
    const next = permanent
      ? null
      : nextAttempt(getOutboundMessage(id)!.retry_count);
    rescheduleMessage(id, next);
    if (next) willRetry = true;
  }
  logger.error(
    { messageIds: ids, err, willRetry },
    willRetry
      ? 'Message not delivered, will retry'
      : 'Message not delivered, giving up',
  );
  return willRetry;
}

/** Send rows for one recipient as one message. False if it is to be retried. */
async function deliver(
  messages: OutboundMessage[],
  sendFn: SendFn,
): Promise<boolean> {
  const [first, ...others] = messages;
  for (const m of messages) updateMessageStatus(m.id, 'sending');
  try {
    await sendFn(first.recipient_id, renderTogether(messages));
  } catch (err) {
    if (!(err instanceof SendError && err.partlySent))
      return !recordFailure(
        messages.map((m) => m.id),
        err,
      );
    // Keep only what is missing, so the start is not sent again.
    replaceMessageContent(first.id, err.unsent);
    for (const m of others) updateMessageStatus(m.id, 'sent');
    return !recordFailure([first.id], err);
  }
  for (const m of messages) updateMessageStatus(m.id, 'sent');
  logger.info(
    { messageIds: messages.map((m) => m.id), recipient: first.recipient_id },
    'Message delivered',
  );
  return true;
}

/** Send a stored message now, with a few quick retries before the slow ones. */
export async function deliverNow(id: string, sendFn: SendFn): Promise<void> {
  for (let attempt = 0; attempt <= MAX_QUICK_RETRIES; attempt++) {
    if (attempt > 0)
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    // Read it again: a failed attempt may have sent the start of it.
    const message = getOutboundMessage(id);
    if (!message || (await deliver([message], sendFn))) return;
  }
}

/**
 * Send a message, and keep it for later when the channel cannot take it now.
 * For senders that have no way to retry, such as an agent's reply.
 */
export async function sendOrQueue(
  channel: Channel,
  jid: string,
  text: string,
): Promise<void> {
  try {
    await channel.sendMessage(jid, text);
  } catch (err) {
    const id = crypto.randomUUID();
    insertOutboundMessage({
      id,
      recipient_id: jid,
      recipient_type: 'channel_jid',
      template: 'custom',
      content: err instanceof SendError ? err.unsent : text,
      priority: 'normal',
      status: 'failed',
      scheduled_for: null,
      batch_key: null,
      batch_window: 0,
      created_at: new Date().toISOString(),
    });
    recordFailure([id], err);
  }
}

// --- Batching ---

const batchTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleBatchFlush(
  batchKey: string,
  windowMs: number,
  sendFn: SendFn,
): void {
  // Don't reschedule if timer already exists
  if (batchTimers.has(batchKey)) return;

  const timer = setTimeout(async () => {
    batchTimers.delete(batchKey);
    const byRecipient = groupBy(
      getBatchedMessages(batchKey),
      (m) => m.recipient_id,
    );
    for (const messages of byRecipient) await deliver(messages, sendFn);
  }, windowMs);

  batchTimers.set(batchKey, timer);
}

function groupBy(
  messages: OutboundMessage[],
  key: (message: OutboundMessage) => string,
): OutboundMessage[][] {
  const groups = new Map<string, OutboundMessage[]>();
  for (const m of messages)
    groups.set(key(m), [...(groups.get(key(m)) ?? []), m]);
  return [...groups.values()];
}

// --- Scheduled messages and retries ---

export async function sendDueMessages(sendFn: SendFn): Promise<void> {
  const groups = groupBy(getDueMessages(), (m) =>
    m.batch_key ? `${m.recipient_id} ${m.batch_key}` : m.id,
  );
  for (const messages of groups) {
    // The channel is probably down: leave the rest for the next round.
    if (!(await deliver(messages, sendFn))) return;
  }
}

let pollTimer: ReturnType<typeof setTimeout> | null = null;

export function startOutbox(sendFn: SendFn): void {
  stopOutbox();
  recoverOutboundMessages();
  const poll = async () => {
    try {
      await sendDueMessages(sendFn);
    } catch (err) {
      logger.error({ err }, 'Error sending due messages');
    }
    if (pollTimer) pollTimer = setTimeout(poll, POLL_MS);
  };
  pollTimer = setTimeout(poll, POLL_MS);
}

/** Batches still waiting are in the database, and go out after the next start. */
export function stopOutbox(): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  for (const timer of batchTimers.values()) clearTimeout(timer);
  batchTimers.clear();
}
