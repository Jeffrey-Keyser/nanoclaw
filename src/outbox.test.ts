import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _initTestDatabase,
  _setMigrationsDir,
  getOutboundMessage,
  insertOutboundMessage,
} from './db/index.js';
import type { OutboundMessage } from './db/index.js';
import {
  deliverNow,
  sendDueMessages,
  sendOrQueue,
  startOutbox,
  stopOutbox,
} from './outbox.js';
import { SendError } from './types.js';
import type { Channel } from './types.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms: number) => new Date(ms).toISOString();

function store(id: string, fields: Partial<OutboundMessage> = {}): void {
  insertOutboundMessage({
    id,
    recipient_id: 'tg:1',
    recipient_type: 'channel_jid',
    template: 'custom',
    content: id,
    priority: 'normal',
    status: 'pending',
    scheduled_for: null,
    batch_key: null,
    batch_window: 0,
    created_at: at(NOW),
    ...fields,
  });
}

describe('outbox', () => {
  let sent: string[];
  let down: boolean;
  const send = vi.fn(async (_jid: string, text: string) => {
    if (down) throw new Error('network down');
    sent.push(text);
  });
  const channel = { sendMessage: send } as unknown as Channel;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    _setMigrationsDir(path.join(process.cwd(), 'migrations'));
    _initTestDatabase();
    sent = [];
    down = false;
    send.mockClear();
  });

  afterEach(() => {
    stopOutbox();
    vi.useRealTimers();
  });

  it('sends a scheduled message once, when it is due', async () => {
    store('later', { scheduled_for: at(NOW + 10 * MINUTE) });
    startOutbox(send);

    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(sent).toEqual(['later']);
    expect(getOutboundMessage('later')!.status).toBe('sent');
  });

  it('sends an alert once the channel is back after an hour', async () => {
    startOutbox(send);
    down = true;
    store('alert');
    void deliverNow('alert', send);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(getOutboundMessage('alert')!.status).toBe('failed');
    expect(send.mock.calls.length).toBeLessThan(12);

    down = false;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(sent).toEqual(['alert']);
    expect(getOutboundMessage('alert')!.status).toBe('sent');
  });

  it('gives up after about a day', async () => {
    startOutbox(send);
    down = true;
    store('alert');
    void deliverNow('alert', send);
    await vi.advanceTimersByTimeAsync(20 * HOUR);
    expect(getOutboundMessage('alert')!.scheduled_for).not.toBeNull();
    await vi.advanceTimersByTimeAsync(10 * HOUR);
    expect(getOutboundMessage('alert')!.scheduled_for).toBeNull();
  });

  it('keeps an agent reply that the channel could not take', async () => {
    startOutbox(send);
    down = true;
    await sendOrQueue(channel, 'tg:1', 'answer');
    down = false;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(sent).toEqual(['answer']);
  });

  it('sends what the last process left unsent, but nothing older than a day', async () => {
    const yesterday = at(NOW - 25 * HOUR);
    store('in flight', { status: 'sending' });
    store('new', { created_at: at(NOW - HOUR) });
    store('one', { status: 'batched', batch_key: 'k', batch_window: HOUR });
    store('two', { status: 'batched', batch_key: 'k', batch_window: HOUR });
    store('stale', { created_at: yesterday });
    store('stale scheduled', { scheduled_for: yesterday });
    store('future', {
      scheduled_for: at(NOW + 48 * HOUR),
      created_at: yesterday,
    });
    store('refused', { status: 'failed' });

    startOutbox(send);
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(sent.sort()).toEqual([
      'in flight',
      'new',
      '📦 *Batched messages (2)*\n\n1. one\n\n2. two',
    ]);
    expect(getOutboundMessage('stale')).toMatchObject({
      status: 'failed',
      error_message: 'Not sent: more than a day late',
    });
    expect(getOutboundMessage('future')!.status).toBe('pending');
  });

  it('does not repeat the part of a long message that arrived', async () => {
    store('long', { content: 'start end' });
    send.mockRejectedValueOnce(
      new SendError('network down', { unsent: 'end', partlySent: true }),
    );
    const delivery = deliverNow('long', send);
    await vi.advanceTimersByTimeAsync(5000);
    await delivery;
    expect(send.mock.calls.map(([, text]) => text)).toEqual([
      'start end',
      'end',
    ]);
  });

  it('does not repeat a message the channel refuses', async () => {
    store('blocked');
    send.mockRejectedValueOnce(
      new SendError('bot was blocked', { unsent: 'blocked', permanent: true }),
    );
    startOutbox(send);
    await deliverNow('blocked', send);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(send).toHaveBeenCalledTimes(1);
    expect(getOutboundMessage('blocked')!.status).toBe('failed');
  });

  it('tries only one message per round while the channel is down', async () => {
    down = true;
    for (const id of ['a', 'b', 'c']) store(id, { scheduled_for: at(NOW) });
    await sendDueMessages(send);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
