/**
 * Message API — POST /api/v1/messages endpoint for proactive messaging.
 *
 * Features:
 *   - Template types: alert, digest, notification, custom
 *   - Priority levels: critical, high, normal, low (controls send order)
 *   - Batching: messages with matching batch_key within batch_window are aggregated
 *   - Rate limiting: max N messages per recipient per time window
 *   - Retry logic: 3 quick retries, then for about a day (see outbox.ts)
 *   - Delivery logging to SQLite
 */
import crypto from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';

import {
  countRecentMessages,
  getAgentEvent,
  listToolEventsForAgencyHq,
  getOutboundMessage,
  insertOutboundMessage,
} from './db/index.js';
import type {
  MessagePriority,
  MessageTemplate,
  ToolEventsQuery,
} from './db/index.js';
import { logger } from './logger.js';
import {
  deliverNow,
  scheduleBatchFlush,
  startOutbox,
  stopOutbox,
  type SendFn,
} from './outbox.js';
import { Channel, SendError } from './types.js';

export { renderTemplate } from './outbox.js';

// --- Config ---

const MESSAGE_API_PORT = parseInt(process.env.MESSAGE_API_PORT || '3003', 10);
const RATE_LIMIT_MAX = parseInt(process.env.MESSAGE_RATE_LIMIT_MAX || '10', 10);
const RATE_LIMIT_WINDOW_MS = parseInt(
  process.env.MESSAGE_RATE_LIMIT_WINDOW_MS || '60000',
  10,
);
const DEFAULT_BATCH_WINDOW_MS = 300_000; // 5 minutes

// --- Request validation ---

const VALID_PRIORITIES: MessagePriority[] = [
  'critical',
  'high',
  'normal',
  'low',
];
const VALID_TEMPLATES: MessageTemplate[] = [
  'alert',
  'digest',
  'notification',
  'custom',
];
const TOOL_EVENTS_ROUTE = '/api/v1/tool-events';

interface MessageRequest {
  recipient: string;
  recipient_type?: string;
  template?: MessageTemplate;
  content: string;
  priority?: MessagePriority;
  scheduled_for?: string;
  batch_key?: string;
  batch_window?: number;
}

interface AgentEventRequest {
  recipient: string;
  instruction: string;
  source?: string;
  delivery?: 'channel' | 'capture';
}

export type AgentEventSink = (
  event: AgentEventRequest,
) => Promise<string> | string;

export function validateAgentEventRequest(
  body: unknown,
): { ok: true; data: AgentEventRequest } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.recipient !== 'string' || !obj.recipient) {
    return { ok: false, error: 'recipient is required and must be a string' };
  }
  if (typeof obj.instruction !== 'string' || !obj.instruction.trim()) {
    return {
      ok: false,
      error: 'instruction is required and must be a non-empty string',
    };
  }
  if (obj.source !== undefined && typeof obj.source !== 'string') {
    return { ok: false, error: 'source must be a string' };
  }
  if (
    obj.delivery !== undefined &&
    obj.delivery !== 'channel' &&
    obj.delivery !== 'capture'
  ) {
    return { ok: false, error: 'delivery must be channel or capture' };
  }
  return {
    ok: true,
    data: {
      recipient: obj.recipient,
      instruction: obj.instruction,
      source: (obj.source as string | undefined) || 'external-agent-event',
      delivery:
        (obj.delivery as 'channel' | 'capture' | undefined) || 'channel',
    },
  };
}

function validateRequest(
  body: unknown,
): { ok: true; data: MessageRequest } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object' };
  }

  const obj = body as Record<string, unknown>;

  if (!obj.recipient || typeof obj.recipient !== 'string') {
    return { ok: false, error: 'recipient is required and must be a string' };
  }
  if (!obj.content || typeof obj.content !== 'string') {
    return { ok: false, error: 'content is required and must be a string' };
  }

  if (
    obj.template !== undefined &&
    !VALID_TEMPLATES.includes(obj.template as MessageTemplate)
  ) {
    return {
      ok: false,
      error: `template must be one of: ${VALID_TEMPLATES.join(', ')}`,
    };
  }

  if (
    obj.priority !== undefined &&
    !VALID_PRIORITIES.includes(obj.priority as MessagePriority)
  ) {
    return {
      ok: false,
      error: `priority must be one of: ${VALID_PRIORITIES.join(', ')}`,
    };
  }

  if (obj.scheduled_for !== undefined) {
    if (
      typeof obj.scheduled_for !== 'string' ||
      isNaN(Date.parse(obj.scheduled_for))
    ) {
      return {
        ok: false,
        error: 'scheduled_for must be a valid ISO 8601 date string',
      };
    }
  }

  if (obj.batch_window !== undefined) {
    if (typeof obj.batch_window !== 'number' || obj.batch_window < 0) {
      return {
        ok: false,
        error: 'batch_window must be a non-negative number (milliseconds)',
      };
    }
  }

  return {
    ok: true,
    data: {
      recipient: obj.recipient as string,
      recipient_type: (obj.recipient_type as string) || 'channel_jid',
      template: (obj.template as MessageTemplate) || 'custom',
      content: obj.content as string,
      priority: (obj.priority as MessagePriority) || 'normal',
      scheduled_for: obj.scheduled_for as string | undefined,
      batch_key: obj.batch_key as string | undefined,
      batch_window: obj.batch_window as number | undefined,
    },
  };
}

function validateToolEventsQuery(
  params: URLSearchParams,
): { ok: true; data: ToolEventsQuery } | { ok: false; error: string } {
  const query: ToolEventsQuery = {};
  const since = params.get('since');
  if (since !== null) {
    if (!since || isNaN(Date.parse(since))) {
      return {
        ok: false,
        error: 'since must be a valid ISO 8601 date string',
      };
    }
    query.since = since;
  }

  const limit = params.get('limit');
  if (limit !== null) {
    if (!/^\d+$/.test(limit)) {
      return { ok: false, error: 'limit must be a positive integer' };
    }
    const parsed = Number(limit);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return { ok: false, error: 'limit must be a positive integer' };
    }
    query.limit = parsed;
  }

  const sessionId = params.get('session_id');
  if (sessionId) query.sessionId = sessionId;

  const groupFolder = params.get('group_folder');
  if (groupFolder) query.groupFolder = groupFolder;

  const taskId = params.get('task_id');
  if (taskId) query.taskId = taskId;

  const runId = params.get('run_id');
  if (runId) query.runId = runId;

  const eventType = params.get('event_type');
  if (eventType) query.eventType = eventType;

  return { ok: true, data: query };
}

// --- Channel send function ---

export type ChannelProvider = () => Channel[];

function createSendFn(channelProvider: ChannelProvider): SendFn {
  return async (jid, text) => {
    const owners = channelProvider().filter((c) => c.ownsJid(jid));
    const channel = owners.find((c) => c.isConnected());
    if (!channel) {
      throw new SendError(`No connected channel for recipient: ${jid}`, {
        unsent: text,
        permanent: owners.length === 0,
      });
    }
    await channel.sendMessage(jid, text);
  };
}

// --- HTTP request parsing ---

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const MAX_BODY = 1_048_576; // 1MB

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function jsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// --- Route handler ---

async function handlePostMessage(
  req: IncomingMessage,
  res: ServerResponse,
  sendFn: SendFn,
): Promise<void> {
  let body: unknown;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw);
  } catch {
    jsonResponse(res, 400, { error: 'Invalid JSON body' });
    return;
  }

  const validation = validateRequest(body);
  if (!validation.ok) {
    jsonResponse(res, 400, { error: validation.error });
    return;
  }

  const data = validation.data;

  // Rate limiting
  const recentCount = countRecentMessages(data.recipient, RATE_LIMIT_WINDOW_MS);
  if (recentCount >= RATE_LIMIT_MAX) {
    jsonResponse(res, 429, {
      error: `Rate limit exceeded: max ${RATE_LIMIT_MAX} messages per ${RATE_LIMIT_WINDOW_MS / 1000}s for this recipient`,
    });
    return;
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const isBatched = !!data.batch_key;
  const batchWindow = data.batch_window ?? DEFAULT_BATCH_WINDOW_MS;

  insertOutboundMessage({
    id,
    recipient_id: data.recipient,
    recipient_type: data.recipient_type || 'channel_jid',
    template: data.template || 'custom',
    content: data.content,
    priority: data.priority || 'normal',
    status: isBatched ? 'batched' : 'pending',
    scheduled_for: data.scheduled_for
      ? new Date(data.scheduled_for).toISOString()
      : null,
    batch_key: data.batch_key || null,
    batch_window: batchWindow,
    created_at: now,
  });

  if (isBatched) {
    scheduleBatchFlush(data.batch_key!, batchWindow, sendFn);
    jsonResponse(res, 201, {
      id,
      status: 'batched',
      batch_key: data.batch_key,
    });
    return;
  }

  // Scheduled messages — the outbox sends them when they are due
  if (data.scheduled_for) {
    jsonResponse(res, 201, {
      id,
      status: 'pending',
      scheduled_for: data.scheduled_for,
    });
    return;
  }

  // Immediate delivery with retry
  // Fire and forget — respond immediately, deliver async
  deliverNow(id, sendFn).catch((err) =>
    logger.error({ messageId: id, err }, 'Async delivery error'),
  );

  jsonResponse(res, 201, { id, status: 'pending' });
}

async function handlePostAgentEvent(
  req: IncomingMessage,
  res: ServerResponse,
  sink?: AgentEventSink,
): Promise<void> {
  if (!sink) {
    jsonResponse(res, 503, { error: 'Agent event ingestion is unavailable' });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    jsonResponse(res, 400, { error: 'Invalid JSON body' });
    return;
  }
  const validation = validateAgentEventRequest(body);
  if (!validation.ok) {
    jsonResponse(res, 400, { error: validation.error });
    return;
  }
  try {
    const id = await sink(validation.data);
    jsonResponse(res, 202, { id, status: 'queued-for-agent' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    jsonResponse(res, /not registered/i.test(message) ? 404 : 500, {
      error: message,
    });
  }
}

function handleGetToolEvents(req: IncomingMessage, res: ServerResponse): void {
  const requestUrl = new URL(req.url ?? TOOL_EVENTS_ROUTE, 'http://127.0.0.1');
  const validation = validateToolEventsQuery(requestUrl.searchParams);
  if (!validation.ok) {
    jsonResponse(res, 400, { error: validation.error });
    return;
  }

  jsonResponse(res, 200, listToolEventsForAgencyHq(validation.data));
}

function handleGetAgentEvent(id: string, res: ServerResponse): void {
  const event = getAgentEvent(id);
  if (!event) {
    jsonResponse(res, 404, { error: 'Agent event not found' });
    return;
  }
  jsonResponse(res, 200, {
    id: event.id,
    recipient: event.recipient,
    source: event.source,
    delivery: event.delivery_mode,
    status: event.status,
    execution_id: event.execution_id,
    result: event.result,
    error: event.error,
    created_at: event.created_at,
    updated_at: event.updated_at,
  });
}

// --- Server ---

let httpServer: Server | null = null;

export function startMessageApi(
  channelProvider: ChannelProvider,
  port: number = MESSAGE_API_PORT,
  host: string = '127.0.0.1',
  agentEventSink?: AgentEventSink,
): Promise<Server> {
  const sendFn = createSendFn(channelProvider);
  startOutbox(sendFn);

  return new Promise((resolve, reject) => {
    httpServer = createServer(async (req, res) => {
      // GET /api/v1/tool-events — stable read-only contract consumed by Agency HQ
      if (req.method === 'GET') {
        const requestUrl = new URL(
          req.url ?? TOOL_EVENTS_ROUTE,
          'http://127.0.0.1',
        );
        if (requestUrl.pathname === TOOL_EVENTS_ROUTE) {
          try {
            handleGetToolEvents(req, res);
          } catch (err) {
            logger.error({ err }, 'Unhandled error in tool events API');
            jsonResponse(res, 500, { error: 'Internal server error' });
          }
          return;
        }
        if (requestUrl.pathname.startsWith('/api/v1/agent-events/')) {
          const id = decodeURIComponent(
            requestUrl.pathname.slice('/api/v1/agent-events/'.length),
          );
          if (!id) {
            jsonResponse(res, 400, { error: 'Agent event ID required' });
          } else {
            handleGetAgentEvent(id, res);
          }
          return;
        }
      }

      // POST /api/v1/messages
      if (req.method === 'POST' && req.url === '/api/v1/messages') {
        try {
          await handlePostMessage(req, res, sendFn);
        } catch (err) {
          logger.error({ err }, 'Unhandled error in message API');
          jsonResponse(res, 500, { error: 'Internal server error' });
        }
        return;
      }

      // POST /api/v1/agent-events — trusted local producers enqueue an
      // instruction for an agent. Unlike /messages, this never delivers the
      // supplied instruction directly to a human channel.
      if (req.method === 'POST' && req.url === '/api/v1/agent-events') {
        try {
          await handlePostAgentEvent(req, res, agentEventSink);
        } catch (err) {
          logger.error({ err }, 'Unhandled error in agent event API');
          jsonResponse(res, 500, { error: 'Internal server error' });
        }
        return;
      }

      // GET /api/v1/messages/:id — check message status
      if (req.method === 'GET' && req.url?.startsWith('/api/v1/messages/')) {
        const id = req.url.slice('/api/v1/messages/'.length);
        if (!id) {
          jsonResponse(res, 400, { error: 'Message ID required' });
          return;
        }
        const msg = getOutboundMessage(id);
        if (!msg) {
          jsonResponse(res, 404, { error: 'Message not found' });
          return;
        }
        jsonResponse(res, 200, {
          id: msg.id,
          recipient_id: msg.recipient_id,
          template: msg.template,
          priority: msg.priority,
          status: msg.status,
          created_at: msg.created_at,
          sent_at: msg.sent_at,
          error_message: msg.error_message,
          retry_count: msg.retry_count,
        });
        return;
      }

      jsonResponse(res, 404, { error: 'Not found' });
    });

    httpServer.on('error', reject);
    httpServer.listen(port, host, () => {
      logger.info({ port, host }, 'Message API server started');
      resolve(httpServer!);
    });
  });
}

export function stopMessageApi(): Promise<void> {
  return new Promise((resolve) => {
    stopOutbox();

    if (httpServer) {
      const server = httpServer;
      httpServer = null;
      server.close(() => resolve());
    } else {
      resolve();
    }
  });
}

/** @internal — exported for testing */
export {
  validateRequest as _validateRequest,
  validateToolEventsQuery as _validateToolEventsQuery,
  handlePostMessage as _handlePostMessage,
  handleGetToolEvents as _handleGetToolEvents,
  RATE_LIMIT_MAX as _RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS as _RATE_LIMIT_WINDOW_MS,
};
