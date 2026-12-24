import Database from 'better-sqlite3';

export type MessagePriority = 'critical' | 'high' | 'normal' | 'low';
export type MessageStatus =
  | 'pending'
  | 'batched'
  | 'sending'
  | 'sent'
  | 'failed';
export type MessageTemplate = 'alert' | 'digest' | 'notification' | 'custom';

export interface OutboundMessage {
  id: string;
  recipient_id: string;
  recipient_type: string;
  template: MessageTemplate;
  content: string;
  priority: MessagePriority;
  status: MessageStatus;
  scheduled_for: string | null;
  batch_key: string | null;
  batch_window: number;
  retry_count: number;
  created_at: string;
  sent_at: string | null;
  error_message: string | null;
}

let db: Database.Database;

/** @internal */
export function _setOutboundMessagesDb(database: Database.Database): void {
  db = database;
}

export function insertOutboundMessage(
  msg: Omit<OutboundMessage, 'retry_count' | 'sent_at' | 'error_message'>,
): void {
  db.prepare(
    `INSERT INTO outbound_messages
       (id, recipient_id, recipient_type, template, content, priority, status,
        scheduled_for, batch_key, batch_window, retry_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  ).run(
    msg.id,
    msg.recipient_id,
    msg.recipient_type,
    msg.template,
    msg.content,
    msg.priority,
    msg.status,
    msg.scheduled_for,
    msg.batch_key,
    msg.batch_window,
    msg.created_at,
  );
}

export function getOutboundMessage(id: string): OutboundMessage | undefined {
  return db.prepare('SELECT * FROM outbound_messages WHERE id = ?').get(id) as
    | OutboundMessage
    | undefined;
}

/** Get messages whose time to send, or to send again, has come. */
export function getDueMessages(limit: number = 50): OutboundMessage[] {
  const priorityOrder = `CASE priority
    WHEN 'critical' THEN 0
    WHEN 'high' THEN 1
    WHEN 'normal' THEN 2
    WHEN 'low' THEN 3
    ELSE 4 END`;
  return db
    .prepare(
      `SELECT * FROM outbound_messages
       WHERE status IN ('pending', 'failed') AND scheduled_for <= ?
       ORDER BY ${priorityOrder}, created_at
       LIMIT ?`,
    )
    .all(new Date().toISOString(), limit) as OutboundMessage[];
}

/** Get the messages still waiting for the end of their batch window. */
export function getBatchedMessages(batchKey: string): OutboundMessage[] {
  return db
    .prepare(
      `SELECT * FROM outbound_messages
       WHERE batch_key = ? AND status = 'batched'
       ORDER BY created_at`,
    )
    .all(batchKey) as OutboundMessage[];
}

export function updateMessageStatus(
  id: string,
  status: MessageStatus,
  errorMessage?: string,
): void {
  if (status === 'sent') {
    db.prepare(
      `UPDATE outbound_messages
       SET status = ?, sent_at = ?, error_message = NULL
       WHERE id = ?`,
    ).run(status, new Date().toISOString(), id);
  } else if (status === 'failed') {
    db.prepare(
      `UPDATE outbound_messages
       SET status = ?, error_message = ?, retry_count = retry_count + 1
       WHERE id = ?`,
    ).run(status, errorMessage ?? null, id);
  } else {
    db.prepare('UPDATE outbound_messages SET status = ? WHERE id = ?').run(
      status,
      id,
    );
  }
}

/** Set when to send a message next; null when it is not to be sent again. */
export function rescheduleMessage(id: string, at: string | null): void {
  db.prepare('UPDATE outbound_messages SET scheduled_for = ? WHERE id = ?').run(
    at,
    id,
  );
}

/** Replace a message with the part of its rendered text still to be sent. */
export function replaceMessageContent(id: string, content: string): void {
  db.prepare(
    `UPDATE outbound_messages SET content = ?, template = 'custom' WHERE id = ?`,
  ).run(content, id);
}

/**
 * Make messages that the last process left unsent due now. One that was due
 * more than a day ago is out of date, so mark it failed instead.
 */
export function recoverOutboundMessages(now = Date.now()): void {
  db.prepare(
    `UPDATE outbound_messages
     SET status = 'failed', scheduled_for = NULL,
         error_message = 'Not sent: more than a day late'
     WHERE (status IN ('pending', 'batched', 'sending')
            OR (status = 'failed' AND scheduled_for IS NOT NULL))
       AND COALESCE(scheduled_for, created_at) < ?`,
  ).run(new Date(now - 24 * 60 * 60 * 1000).toISOString());
  db.prepare(
    `UPDATE outbound_messages SET status = 'pending', scheduled_for = ?
     WHERE status IN ('batched', 'sending')
        OR (status = 'pending' AND scheduled_for IS NULL)`,
  ).run(new Date(now).toISOString());
}

/** Count messages sent to a recipient within a time window (for rate limiting). */
export function countRecentMessages(
  recipientId: string,
  windowMs: number,
): number {
  const since = new Date(Date.now() - windowMs).toISOString();
  const row = db
    .prepare(
      `SELECT COUNT(*) as count FROM outbound_messages
       WHERE recipient_id = ? AND created_at > ?
         AND status IN ('pending', 'batched', 'sending', 'sent')`,
    )
    .get(recipientId, since) as { count: number };
  return row.count;
}
