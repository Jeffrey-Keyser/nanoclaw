import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real grammY client, pointed at a local stand-in for Telegram.
const telegram = vi.hoisted(() => ({ apiRoot: '' }));
vi.mock('grammy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('grammy')>();
  return {
    ...actual,
    Bot: class extends actual.Bot {
      constructor(token: string) {
        super(token, { client: { apiRoot: telegram.apiRoot } });
      }
    },
  };
});

import { _initTestDatabase, _setMigrationsDir } from '../db/index.js';
import { getOutboundMessage } from '../db/index.js';
import { startMessageApi, stopMessageApi } from '../message-api.js';
import { TelegramChannel } from './telegram.js';

type Failure = number | 'unreachable';

let server: http.Server;
let failures: Record<string, Failure>;
let delivered: string[];
let updates: object[];
let received: string[];
let channel: TelegramChannel;

function chatUpdate(id: number, text: string) {
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 1, type: 'private', first_name: 'Owner' },
      from: { id: 1, is_bot: false, first_name: 'Owner' },
      text,
    },
  };
}

beforeEach(async () => {
  _setMigrationsDir(path.join(process.cwd(), 'migrations'));
  _initTestDatabase();
  failures = {};
  delivered = [];
  updates = [];
  received = [];
  server = http.createServer((req, res) => {
    const method = req.url!.split('/').pop()!;
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const failure = failures[method];
      if (failure === 'unreachable') return req.socket.destroy();
      if (failure) {
        res.writeHead(failure, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            ok: false,
            error_code: failure,
            description: `stand-in error ${failure}`,
          }),
        );
      }
      let result: unknown = true;
      if (method === 'getMe')
        result = { id: 9, is_bot: true, first_name: 'Bot', username: 'bot' };
      if (method === 'getUpdates') result = updates.splice(0);
      if (method === 'sendMessage') {
        delivered.push(JSON.parse(body).text);
        result = { message_id: delivered.length };
      }
      const wait = method === 'sendMessage' ? 50 : 10;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      }, wait);
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  telegram.apiRoot = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  channel = new TelegramChannel('token', {
    onMessage: (_jid, message) => received.push(message.content),
    onChatMetadata: () => {},
    registeredGroups: () => ({
      'tg:1': {
        name: 'Owner',
        folder: 'main',
        trigger: '@Andy',
        added_at: '',
        isMain: true,
      },
    }),
  });
});

afterEach(async () => {
  failures = {};
  await channel.disconnect();
  await stopMessageApi();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe('Telegram outages', () => {
  it('does not call an alert sent when Telegram could not take it', async () => {
    await channel.connect();
    const api = await startMessageApi(() => [channel], 0);
    const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    failures.sendMessage = 'unreachable';

    const response = await fetch(`${url}/api/v1/messages`, {
      method: 'POST',
      body: JSON.stringify({ recipient: 'tg:1', content: 'Backup failed' }),
    });
    const { id } = (await response.json()) as { id: string };
    await vi.waitFor(() =>
      expect(getOutboundMessage(id)!.status).not.toMatch(/pending|sending/),
    );

    expect(delivered).toEqual([]);
    expect(getOutboundMessage(id)!.status).toBe('failed');
  });

  it('receives messages again after Telegram refuses one poll', async () => {
    await channel.connect();
    updates.push(chatUpdate(1, 'before'));
    await vi.waitFor(() => expect(received).toEqual(['before']));

    failures.getUpdates = 409;
    await new Promise((resolve) => setTimeout(resolve, 200));
    failures = {};
    updates.push(chatUpdate(2, 'after'));

    await vi.waitFor(() => expect(received).toEqual(['before', 'after']), 8000);
  }, 10_000);

  it('says which part of a long message is missing', async () => {
    await channel.connect();
    const sending = channel.sendMessage('tg:1', 'a'.repeat(4096) + 'rest');
    await vi.waitFor(() => expect(delivered).toHaveLength(1), { interval: 1 });
    failures.sendMessage = 429;
    await expect(sending).rejects.toMatchObject({
      unsent: 'rest',
      partlySent: true,
      permanent: false,
    });
  });

  it('says when the owner has blocked the bot', async () => {
    await channel.connect();
    failures.sendMessage = 403;
    await expect(channel.sendMessage('tg:1', 'hi')).rejects.toMatchObject({
      unsent: 'hi',
      permanent: true,
    });
  });

  it('reports refused polls as not receiving', async () => {
    await channel.connect();
    expect(channel.receiveProblem()).toBeNull();
    failures.getUpdates = 409;
    await vi.waitFor(() => expect(channel.receiveProblem()).toMatch(/409/));
    expect(channel.isConnected()).toBe(true);
  });

  it('is not connected when it never reached Telegram', async () => {
    failures.deleteWebhook = 'unreachable';
    await expect(channel.connect()).rejects.toThrow();
    expect(channel.isConnected()).toBe(false);
  });
});
