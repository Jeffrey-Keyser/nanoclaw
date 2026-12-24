import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { STORE_DIR } from '../config.js';

import { _setAgentEventsDb } from './agent-events.js';
import { _setDispatchSlotsDb } from './dispatch-slots.js';
import { _setGroupsDb } from './groups.js';
import { _setLifePromptDeliveriesDb } from './life-prompt-deliveries.js';
import { _setMessagesDb } from './messages.js';
import { migrateJsonState, runMigrations } from './migrations.js';
import { _setOutboundMessagesDb } from './outbound-messages.js';
import { _setSessionsDb } from './sessions.js';
import { _setTasksDb } from './tasks.js';
import { _setToolEventsDb } from './tool-events.js';

function setAllDbs(database: Database.Database): void {
  _setAgentEventsDb(database);
  _setLifePromptDeliveriesDb(database);
  _setMessagesDb(database);
  _setSessionsDb(database);
  _setGroupsDb(database);
  _setTasksDb(database);
  _setDispatchSlotsDb(database);
  _setOutboundMessagesDb(database);
  _setToolEventsDb(database);
}

export function initDatabase(): void {
  const dbPath = path.join(STORE_DIR, 'messages.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const database = new Database(dbPath);
  database.pragma('journal_mode = WAL');
  setAllDbs(database);
  runMigrations(database);

  // Migrate from JSON files if they exist
  migrateJsonState();
}

/** @internal - for tests only. Creates a fresh in-memory database. */
export function _initTestDatabase(): void {
  const database = new Database(':memory:');
  setAllDbs(database);
  runMigrations(database);
}

// Re-export everything from domain modules
export {
  AgentEvent,
  AgentEventDeliveryMode,
  AgentEventStatus,
  completeAgentEvents,
  failAgentEvents,
  getAgentEvent,
  getAgentEvents,
  getCaptureTarget,
  insertAgentEvent,
  markAgentEventsRunning,
  pruneAgentEvents,
  recoverCaptureAgentEvents,
} from './agent-events.js';

export {
  ChatInfo,
  getAllChats,
  getLastGroupSync,
  getMessagesSince,
  getNewMessages,
  setLastGroupSync,
  storeChatMetadata,
  storeMessage,
  storeMessageDirect,
  updateChatName,
} from './messages.js';

export {
  deleteSession,
  getAllSessions,
  getRouterState,
  getSession,
  setRouterState,
  setSession,
} from './sessions.js';

export {
  getAllRegisteredGroups,
  getRegisteredGroup,
  setRegisteredGroup,
} from './groups.js';

export {
  TaskHealthSummary,
  completeStaleTasksByPrefix,
  createTask,
  deleteTask,
  getAllTasks,
  getDueTasks,
  getTaskById,
  getTaskHealthSummary,
  getTasksForGroup,
  logTaskRun,
  parseTaskRunResult,
  updateTask,
  updateTaskAfterRun,
} from './tasks.js';

export { _setMigrationsDir } from './migrations.js';

export {
  SlotRecord,
  SlotState,
  getActiveSlotForTask,
  getActiveSlots,
  insertAcquiringSlot,
  pruneFreedSlots,
  recoverStaleSlotRecords,
  transitionToExecuting,
  transitionToFree,
  transitionToReleasing,
} from './dispatch-slots.js';

export {
  MessagePriority,
  MessageStatus,
  MessageTemplate,
  OutboundMessage,
  countRecentMessages,
  getBatchedMessages,
  getDueMessages,
  getOutboundMessage,
  insertOutboundMessage,
  recoverOutboundMessages,
  replaceMessageContent,
  rescheduleMessage,
  updateMessageStatus,
} from './outbound-messages.js';

export {
  InsertToolCallEvent,
  ToolEventsQuery,
  ToolEventsResponse,
  ToolCallEvent,
  getRecentToolEvents,
  insertToolCallEvent,
  listToolEventsForAgencyHq,
  normalizeToolEventsLimit,
  pruneToolEvents,
} from './tool-events.js';

export {
  LifePromptDeliveryReceipt,
  LifePromptDeliveryScope,
  LifePromptReplyResolution,
  getLifePromptDeliveryReceipts,
  insertLifePromptDeliveryReceipt,
  isLifePromptDeliveryAcknowledged,
  listLifePromptDeliveryPromptIds,
  listUnacknowledgedLifePromptIds,
  markLifePromptDeliveryAcknowledged,
  resolveLifePromptReply,
  updateLifePromptDeliverySourceKey,
} from './life-prompt-deliveries.js';

export { _setLifePromptDeliveriesDb } from './life-prompt-deliveries.js';
