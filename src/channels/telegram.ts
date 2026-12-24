import crypto from 'crypto';
import https from 'https';
import { createServer, Server } from 'http';
import { Api, Bot, GrammyError, HttpError, webhookCallback } from 'grammy';

import { ASSISTANT_NAME, TRIGGER_PATTERN } from '../config.js';
import { getRecentToolEvents } from '../db/tool-events.js';
import { readEnvFile } from '../env.js';
import { logger } from '../logger.js';
import { registerChannel, ChannelOpts } from './registry.js';
import {
  forwardVoiceCapture,
  type LifeVoiceCaptureConfig,
} from './life-voice-capture.js';
import {
  LifePromptDeliveryConsumer,
  credentialFingerprint,
  normalizeEndpoint,
  resolveCeoDestination,
  type PromptBotAdapter,
} from './life-prompt-delivery.js';
import { resolveLifePromptReply } from '../db/life-prompt-deliveries.js';
import {
  forwardTextCapture,
  LIFE_TEXT_MAX_CHARS,
} from './life-text-capture.js';
import {
  buildSourceMessageKey as buildArchiveSourceMessageKey,
  buildSourceThreadKey as buildArchiveSourceThreadKey,
  extractLifeAskPayload,
  forwardArchiveQuestion,
  LIFE_ARCHIVE_QUESTION_GUIDANCE,
  LIFE_ARCHIVE_QUESTION_MAX_CHARS,
  splitArchiveAnswerParts,
} from './life-archive-question.js';
import {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredGroup,
  SendError,
} from '../types.js';

const POLL_RESTART_MS = 5_000;
const POLL_RESTART_MAX_MS = 60_000;

export const TELEGRAM_VOICE_MAX_BYTES = 25 * 1024 * 1024;

export const LIFE_VOICE_REVIEW_INSTRUCTION =
  'Voice note needs review in Life. Open Life, go to Today and finish the note under Unfinished voice notes.';

export const LIFE_VOICE_PROCESSING_STATUS = 'Sent to Life for processing.';
export const LIFE_VOICE_SAVED_STATUS = 'Saved to Life.';
export const LIFE_VOICE_UNCONFIRMED_STATUS = 'Life save unconfirmed.';
export const LIFE_VOICE_STATUS_TIMEOUT_MS = 5000;

export const TELEGRAM_VOICE_GETFILE_FAILURE_CODE =
  'telegram_voice_getfile_failed';

function isTransientVoiceLookupError(err: unknown): boolean {
  if (err instanceof HttpError) return true;
  if (err instanceof GrammyError) {
    const code = err.error_code;
    return typeof code === 'number' && code >= 500 && code <= 599;
  }
  return false;
}

function voiceLookupErrorStatus(err: unknown): number | undefined {
  if (err instanceof GrammyError && typeof err.error_code === 'number') {
    return err.error_code;
  }
  return undefined;
}

function withStatusDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('life_voice_status_timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function extractStatusMessageId(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (value !== null && typeof value === 'object') {
    const id = (value as { message_id?: unknown }).message_id;
    if (typeof id === 'number' && Number.isInteger(id)) return id;
  }
  return undefined;
}

export function resolveLifeVoiceConfig(): LifeVoiceCaptureConfig | null {
  const envVars = readEnvFile([
    'LIFE_API_URL',
    'LIFE_JOURNAL_ID',
    'LIFE_API_TOKEN',
  ]);
  const baseUrl =
    process.env.LIFE_API_URL || envVars.LIFE_API_URL || '';
  const journalId =
    process.env.LIFE_JOURNAL_ID || envVars.LIFE_JOURNAL_ID || '';
  const token =
    process.env.LIFE_API_TOKEN || envVars.LIFE_API_TOKEN || '';
  if (!baseUrl || !journalId || !token) return null;
  return { baseUrl, journalId, token };
}

export function buildTelegramFileUrl(
  botToken: string,
  filePath: string,
): string {
  const normalized = filePath.replace(/^\/+/, '');
  return `https://api.telegram.org/file/bot${botToken}/${normalized}`;
}

export function extractLifePayloadText(ctx: {
  message?: {
    text?: string;
    entities?: Array<{ type: string; offset: number; length: number }>;
  };
}): string {
  const text = ctx.message?.text ?? '';
  const entities = ctx.message?.entities ?? [];
  const cmd = entities.find((e) => e.type === 'bot_command' && e.offset === 0);
  if (!cmd) {
    const m = text.match(/^\/life(?:@[A-Za-z0-9_]+)?\s*([\s\S]*)$/);
    return m ? (m[1] ?? '') : '';
  }
  return text.slice(cmd.offset + cmd.length);
}

export interface TelegramChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
}

class GrammyPromptBotAdapter implements PromptBotAdapter {
  constructor(private api: Api) {}

  async getChatType(chatId: string): Promise<string | undefined> {
    const chat = (await this.api.getChat(chatId)) as unknown as {
      type?: string;
    };
    return chat.type;
  }

  async sendText(chatId: string, text: string): Promise<number> {
    const message = (await this.api.sendMessage(chatId, text)) as unknown as {
      message_id: number;
    };
    return message.message_id;
  }
}

interface SmartPlaylistFilters {
  mood?: string;
  bpm_min?: number;
  bpm_max?: number;
  bpm?: number;
  energy?: string;
  key?: string;
}

interface TelegramNonTextContext {
  chat: { id: number | string; type: string };
  message: {
    date: number;
    message_id: number;
    caption?: string;
    document?: { file_name?: string };
    sticker?: { emoji?: string };
  };
  from?: {
    first_name?: string;
    username?: string;
    id?: number | string;
  };
}

interface VoiceForwardContext {
  chat: { id: number | string; type?: string };
  message: {
    message_id: number;
    voice?: {
      file_id: string;
      file_size?: number;
      duration?: number;
      mime_type?: string;
    };
    reply_to_message?: { message_id?: unknown };
  };
  from?: { id?: number | string };
  api: {
    getFile: (fileId: string) => Promise<{ file_path?: string; file_size?: number }>;
    editMessageText?: (
      chatId: string | number,
      messageId: number,
      text: string,
    ) => Promise<unknown>;
  };
  reply?: (text: string) => Promise<unknown>;
  editMessageText?: (text: string) => Promise<unknown>;
}

function getTelegramChatTitle(chat: { title?: unknown }): string | undefined {
  return typeof chat.title === 'string' ? chat.title : undefined;
}

/**
 * Send a message with Telegram Markdown parse mode, falling back to plain text.
 * Claude's output naturally matches Telegram's Markdown v1 format:
 *   *bold*, _italic_, `code`, ```code blocks```, [links](url)
 */
async function sendTelegramMessage(
  api: { sendMessage: Api['sendMessage'] },
  chatId: string | number,
  text: string,
  options: { message_thread_id?: number } = {},
): Promise<void> {
  try {
    await api.sendMessage(chatId, text, {
      ...options,
      parse_mode: 'Markdown',
    });
  } catch (err) {
    // Only a 400 can mean bad Markdown. After any other error the message may
    // have arrived, or a second try would fail as well.
    if (err instanceof GrammyError && err.error_code !== 400) throw err;
    if (err instanceof HttpError) throw err;
    // Fallback: send as plain text if Markdown parsing fails
    logger.debug({ err }, 'Markdown send failed, falling back to plain text');
    await api.sendMessage(chatId, text, options);
  }
}

const pendingRejections = new Map<
  string,
  { decisionId: string; expiresAt: number }
>();

const pendingSpendPrompts = new Map<
  string,
  { merchantName: string; visitEndTime: string; expiresAt: number }
>();

export class TelegramChannel implements Channel {
  name = 'telegram';

  private bot: Bot | null = null;
  private connected = false;
  private pollProblem: string | null = null;
  private opts: TelegramChannelOpts;
  private botToken: string;
  private webhookUrl: string | null;
  private webhookServer: Server | null = null;
  private webhookSecretToken: string;
  private useWebhook: boolean;
  private lifePromptConsumer: LifePromptDeliveryConsumer | null = null;

  constructor(
    botToken: string,
    opts: TelegramChannelOpts,
    webhookUrl?: string,
  ) {
    this.botToken = botToken;
    this.opts = opts;
    this.webhookUrl = webhookUrl || null;
    this.useWebhook = !!this.webhookUrl;
    // Generate a random secret token for webhook verification
    this.webhookSecretToken = crypto.randomBytes(32).toString('hex');
  }

  async connect(): Promise<void> {
    this.bot = new Bot(this.botToken, {
      client: {
        baseFetchConfig: { agent: https.globalAgent, compress: true },
      },
    });

    this.setupHandlers();

    if (this.useWebhook) {
      await this.startWebhook();
    } else {
      await this.startPolling();
    }
    this.connected = true;
    this.startLifePromptDelivery();
  }

  private setupHandlers(): void {
    // Command to get chat ID (useful for registration)
    this.bot!.command('chatid', (ctx) => {
      const chatId = ctx.chat.id;
      const chatType = ctx.chat.type;
      const chatName =
        chatType === 'private'
          ? ctx.from?.first_name || 'Private'
          : getTelegramChatTitle(ctx.chat) || 'Unknown';

      ctx.reply(
        `Chat ID: \`tg:${chatId}\`\nName: ${chatName}\nType: ${chatType}`,
        { parse_mode: 'Markdown' },
      );
    });

    // Command to check bot status
    this.bot!.command('ping', (ctx) => {
      ctx.reply(`${ASSISTANT_NAME} is online.`);
    });

    // Command to show recent agent tool activity
    this.bot!.command('activity', (ctx) => {
      try {
        const events = getRecentToolEvents(5, 100);
        if (events.length === 0) {
          ctx.reply('No agent tool activity in the last 5 minutes.');
          return;
        }

        const toolEmojis: Record<string, string> = {
          Bash: '\u{1F4BB}',
          Read: '\u{1F4D6}',
          Write: '\u{1F4DD}',
          Edit: '\u{270F}\u{FE0F}',
          Glob: '\u{1F50D}',
          Grep: '\u{1F50E}',
          WebFetch: '\u{1F310}',
          WebSearch: '\u{1F310}',
          Task: '\u{1F4CB}',
          TodoWrite: '\u{2705}',
          NotebookEdit: '\u{1F4D3}',
        };
        const defaultEmoji = '\u{1F527}';

        const lines: string[] = [`*Agent Activity* (last 5 min)\n`];
        let totalLen = lines[0].length;
        const MAX_LEN = 3500;

        // Events are DESC from query — reverse for chronological display
        for (const event of events.slice().reverse()) {
          const emoji = toolEmojis[event.tool_name] || defaultEmoji;
          const time = event.created_at.slice(11, 19);
          const status =
            event.event_type === 'PostToolUseFailure' ? ' FAIL' : '';
          const parsed: Record<string, unknown> = event.payload
            ? JSON.parse(event.payload)
            : {};
          const groupFolder = (parsed.group_folder as string) || '';
          const line = `${emoji} \`${time}\` *${event.tool_name}*${status} — ${groupFolder}`;

          if (totalLen + line.length + 1 > MAX_LEN) {
            lines.push(
              `\n_(${events.length - lines.length + 1} more events truncated)_`,
            );
            break;
          }
          lines.push(line);
          totalLen += line.length + 1;
        }

        ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
      } catch (err) {
        logger.error({ err }, 'Activity command error');
        ctx.reply('Failed to retrieve activity data.');
      }
    });

    // Command to manage pantry items — CEO chat only
    this.bot!.command('pantry', async (ctx) => {
      const chatJid = `tg:${ctx.chat.id}`;
      const group = this.opts.registeredGroups()[chatJid];

      // Restrict to CEO group only
      if (!group || group.folder !== 'ceo') {
        return;
      }

      const pantryUrl =
        process.env.PANTRY_MANAGER_URL || 'http://localhost:3052';
      const args = ((ctx.match as string) || '').trim();
      const spaceIdx = args.indexOf(' ');
      const subcommand =
        spaceIdx >= 0
          ? args.slice(0, spaceIdx).toLowerCase()
          : args.toLowerCase();
      const rest = spaceIdx >= 0 ? args.slice(spaceIdx + 1).trim() : '';

      try {
        if (subcommand === 'add') {
          if (!rest) {
            await ctx.reply('Usage: /pantry add milk, eggs, oat milk');
            return;
          }

          // Parse comma-separated item names
          const itemNames = rest
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

          // Fetch existing products once to avoid repeated requests
          const productsResp = await fetch(`${pantryUrl}/api/v1/products`);
          if (!productsResp.ok)
            throw new Error(`Products API returned ${productsResp.status}`);
          const products = (await productsResp.json()) as Array<{
            id: number;
            name: string;
          }>;
          const productMap = new Map(
            products.map((p) => [p.name.toLowerCase(), p]),
          );

          const added: string[] = [];

          for (const itemName of itemNames) {
            // Find or create product
            let product = productMap.get(itemName.toLowerCase());

            if (!product) {
              const createResp = await fetch(`${pantryUrl}/api/v1/products`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: itemName }),
              });
              if (!createResp.ok)
                throw new Error(`Create product returned ${createResp.status}`);
              product = (await createResp.json()) as {
                id: number;
                name: string;
              };
              productMap.set(itemName.toLowerCase(), product);
            }

            // Create pantry item
            const itemResp = await fetch(`${pantryUrl}/api/v1/pantry-items`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                product_id: product.id,
                user_id: 'jeff',
                quantity: 1,
                purchased_at: new Date().toISOString(),
              }),
            });
            if (!itemResp.ok)
              throw new Error(`Create pantry item returned ${itemResp.status}`);
            added.push(itemName);
          }

          await ctx.reply(`Added to pantry: ${added.join(', ')}`);
        } else if (subcommand === 'list') {
          const [itemsResp, productsResp] = await Promise.all([
            fetch(`${pantryUrl}/api/v1/pantry-items`),
            fetch(`${pantryUrl}/api/v1/products`),
          ]);
          if (!itemsResp.ok || !productsResp.ok)
            throw new Error('Pantry API error');

          const items = (await itemsResp.json()) as Array<{
            id: number;
            product_id: number;
            quantity: number;
            purchased_at: string | null;
          }>;
          const products = (await productsResp.json()) as Array<{
            id: number;
            name: string;
          }>;
          const productById = new Map(products.map((p) => [p.id, p.name]));

          const recent = items
            .slice()
            .sort((a, b) => {
              const tA = a.purchased_at
                ? new Date(a.purchased_at).getTime()
                : 0;
              const tB = b.purchased_at
                ? new Date(b.purchased_at).getTime()
                : 0;
              return tB - tA;
            })
            .slice(0, 10);
          if (recent.length === 0) {
            await ctx.reply(
              'No pantry items yet. Use /pantry add to add some.',
            );
            return;
          }

          const lines = recent.map((item) => {
            const name =
              productById.get(item.product_id) || `Product #${item.product_id}`;
            const date = item.purchased_at
              ? new Date(item.purchased_at).toLocaleDateString()
              : 'unknown date';
            return `• ${name} (qty: ${item.quantity}, added: ${date})`;
          });

          await ctx.reply(
            `*Pantry Items* (last ${recent.length}):\n${lines.join('\n')}`,
            { parse_mode: 'Markdown' },
          );
        } else if (subcommand === 'status') {
          const resp = await fetch(`${pantryUrl}/api/v1/nudges/status`);
          if (!resp.ok)
            throw new Error(`Nudges status returned ${resp.status}`);

          const status = (await resp.json()) as {
            total_tracked_products: number;
            nudge_eligible_count: number;
            suppressed_count: number;
            confidence_breakdown: {
              low: number;
              medium: number;
              high: number;
            };
          };

          const msg = [
            `*Pantry Nudge Status*`,
            `• Tracked products: ${status.total_tracked_products}`,
            `• Nudge-eligible: ${status.nudge_eligible_count}`,
            `• Suppressed: ${status.suppressed_count}`,
            `• Confidence: ${status.confidence_breakdown.high} high, ${status.confidence_breakdown.medium} medium, ${status.confidence_breakdown.low} low`,
          ].join('\n');

          await ctx.reply(msg, { parse_mode: 'Markdown' });
        } else {
          await ctx.reply(
            'Usage:\n' +
              '  /pantry add <items> — add items (comma-separated)\n' +
              '  /pantry list — show recent pantry items\n' +
              '  /pantry status — show nudge engine summary',
          );
        }
      } catch (err) {
        logger.error({ err }, 'Pantry command error');
        await ctx.reply('Pantry Manager is offline — try again later');
      }
    });

    // Command to search smart playlists from Music Store
    this.bot!.command('music', async (ctx) => {
      const args = ((ctx.match as string) || '').trim();
      if (!args) {
        await ctx.reply(
          'Usage: /music mood:chill bpm:120-140 energy:high key:Am\n' +
            'Filters can be used individually or combined.',
        );
        return;
      }

      // Parse filter arguments
      const filters: SmartPlaylistFilters = {};

      const moodMatch = args.match(/mood:(\S+)/i);
      if (moodMatch) filters.mood = moodMatch[1];

      const bpmMatch = args.match(/bpm:(\S+)/i);
      if (bpmMatch) {
        const rangeMatch = bpmMatch[1].match(/^(\d+)-(\d+)$/);
        if (rangeMatch) {
          filters.bpm_min = parseInt(rangeMatch[1], 10);
          filters.bpm_max = parseInt(rangeMatch[2], 10);
        } else {
          const val = parseInt(bpmMatch[1], 10);
          if (!isNaN(val)) filters.bpm = val;
        }
      }

      const energyMatch = args.match(/energy:(\S+)/i);
      if (energyMatch) filters.energy = energyMatch[1];

      const keyMatch = args.match(/key:(\S+)/i);
      if (keyMatch) filters.key = keyMatch[1];

      const musicStoreUrl =
        process.env.MUSIC_STORE_URL || 'http://localhost:3022';

      try {
        const resp = await fetch(`${musicStoreUrl}/api/v1/playlists/smart`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(filters),
        });
        if (!resp.ok) throw new Error(`Music Store returned ${resp.status}`);

        const data = (await resp.json()) as {
          tracks: Array<{
            title: string;
            artist: string;
            bpm?: number;
            mood?: string;
          }>;
        };

        const tracks = data.tracks || [];
        if (tracks.length === 0) {
          await ctx.reply('No tracks found matching those filters.');
          return;
        }

        const display = tracks.slice(0, 10);
        const lines = display.map(
          (t, i) =>
            `${i + 1}. ${t.title} — ${t.artist}` +
            (t.bpm ? ` [${t.bpm} BPM]` : '') +
            (t.mood ? ` (${t.mood})` : ''),
        );
        const totalNote =
          tracks.length > 10 ? `\n\n(${tracks.length} total matches)` : '';

        await ctx.reply(lines.join('\n') + totalNote);
      } catch (err) {
        logger.error({ err }, 'Music command error');
        await ctx.reply('Music Store is offline — try again later.');
      }
    });

    this.bot!.command('life', async (ctx) => {
      try {
        const message = ctx.message;
        if (!message) return;
        const chatId = String(ctx.chat.id);
        const chatJid = `tg:${chatId}`;
        const group = this.opts.registeredGroups()[chatJid];
        if (!group || group.folder !== 'ceo') return;
        if (ctx.chat.type !== 'private') return;
        const sender =
          ctx.from?.id !== undefined ? String(ctx.from.id) : '';
        if (!sender || sender !== chatId) return;

        const raw =
          typeof (ctx as { match?: unknown }).match === 'string'
            ? ((ctx as { match?: string }).match as string)
            : extractLifePayloadText(ctx);
        const text = (raw ?? '').trim();
        if (!text || text.length > LIFE_TEXT_MAX_CHARS) {
          await ctx.reply('Life capture rejected.');
          return;
        }

        const lifeConfig = resolveLifeVoiceConfig();
        if (!lifeConfig) {
          await ctx.reply('Life capture unavailable.');
          return;
        }

        const sourceMessageKey = `telegram:${chatId}:${String(message.message_id)}`;
        const result = await forwardTextCapture({
          fetchImpl: fetch as unknown as (
            input: string | URL,
            init?: RequestInit,
          ) => Promise<Response>,
          config: lifeConfig,
          text,
          sourceMessageKey,
        });
        if (
          result.outcome === 'saved' ||
          result.outcome === 'replayed'
        ) {
          await ctx.reply('Saved to Life.');
        } else if (result.outcome === 'rejected') {
          await ctx.reply('Life capture rejected.');
        } else {
          await ctx.reply('Life capture unconfirmed.');
        }
      } catch {
        logger.error(
          { code: 'life_text_handler_failed' },
          'Life text command failed',
        );
        try {
          await ctx.reply('Life capture unconfirmed.');
        } catch {
          // Reply failures stay contained.
        }
      }
    });

    this.bot!.command('lifeask', async (ctx) => {
      try {
        const message = ctx.message;
        if (!message) return;
        const chatId = String(ctx.chat.id);
        const chatJid = `tg:${chatId}`;
        const group = this.opts.registeredGroups()[chatJid];
        if (!group || group.folder !== 'ceo') return;
        if (ctx.chat.type !== 'private') return;
        const sender =
          ctx.from?.id !== undefined ? String(ctx.from.id) : '';
        if (!sender || sender !== chatId) return;

        const raw =
          typeof (ctx as { match?: unknown }).match === 'string'
            ? ((ctx as { match?: string }).match as string)
            : extractLifeAskPayload(
                undefined,
                message.text ?? '',
                message.entities as
                  | Array<{ type: string; offset: number; length: number }>
                  | undefined,
              );
        const text = (raw ?? '').trim();
        if (!text) {
          await ctx.reply(LIFE_ARCHIVE_QUESTION_GUIDANCE.usage);
          return;
        }
        if (text.length > LIFE_ARCHIVE_QUESTION_MAX_CHARS) {
          await ctx.reply(LIFE_ARCHIVE_QUESTION_GUIDANCE.rejected);
          return;
        }

        const lifeConfig = resolveLifeVoiceConfig();
        if (!lifeConfig) {
          await ctx.reply(LIFE_ARCHIVE_QUESTION_GUIDANCE.unavailable);
          return;
        }

        const sourceThreadKey = buildArchiveSourceThreadKey(chatId);
        const sourceMessageKey = buildArchiveSourceMessageKey(
          chatId,
          String(message.message_id),
        );
        const result = await forwardArchiveQuestion({
          fetchImpl: fetch as unknown as (
            input: string | URL,
            init?: RequestInit,
          ) => Promise<Response>,
          config: lifeConfig,
          question: text,
          sourceThreadKey,
          sourceMessageKey,
        });
        if (result.outcome === 'answered' || result.outcome === 'replayed') {
          const answer = result.answer ?? '';
          for (const part of splitArchiveAnswerParts(answer)) {
            try {
              await ctx.reply(part);
            } catch {
              break;
            }
          }
        } else if (result.outcome === 'rejected') {
          await ctx.reply(LIFE_ARCHIVE_QUESTION_GUIDANCE.rejected);
        } else {
          await ctx.reply(LIFE_ARCHIVE_QUESTION_GUIDANCE.unconfirmed);
        }
      } catch {
        logger.error(
          { code: 'life_archive_question_handler_failed' },
          'Life archive question command failed',
        );
        try {
          await ctx.reply(LIFE_ARCHIVE_QUESTION_GUIDANCE.unconfirmed);
        } catch {
          // Reply failures stay contained.
        }
      }
    });

    this.bot!.on('message:text', async (ctx) => {
      // Skip commands
      if (ctx.message.text.startsWith('/')) return;

      if (await this.handleLifePromptTextReply(ctx)) return;

      // Check for pending rejection reason flow
      const chatIdKey = String(ctx.chat?.id);
      const pending = pendingRejections.get(chatIdKey);
      if (pending) {
        pendingRejections.delete(chatIdKey);
        if (pending.expiresAt > Date.now()) {
          const text = ctx.message.text.trim();
          const rationale = text.toLowerCase() === 'skip' ? '' : text;
          try {
            const agencyHqUrl =
              process.env.AGENCY_HQ_URL || 'http://localhost:3040';
            const resp = await fetch(
              `${agencyHqUrl}/api/v1/decisions/${pending.decisionId}`,
              {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'rejected', rationale }),
              },
            );
            if (!resp.ok) throw new Error(`Agency HQ returned ${resp.status}`);
            const summary = rationale ? ` Reason: ${rationale}` : '';
            await ctx.reply(`✅ Decision rejected.${summary}`);
            logger.info(
              { decisionId: pending.decisionId },
              'Decision rejected with reason',
            );
          } catch (err) {
            logger.error(
              { err, decisionId: pending.decisionId },
              'Failed to submit rejection',
            );
            await ctx.reply(
              '❌ Failed to submit rejection — please try again.',
            );
          }
          return;
        }
        // Expired — fall through to normal handling
      }

      // Check for pending spend prompt reply
      const pendingSpend = pendingSpendPrompts.get(chatIdKey);
      if (pendingSpend) {
        pendingSpendPrompts.delete(chatIdKey);
        if (pendingSpend.expiresAt > Date.now()) {
          const text = ctx.message.text.trim().toLowerCase();
          if (text !== 'skip' && text !== 'nothing' && text !== 'n') {
            const amountMatch = text
              .replace(/[$,]/g, '')
              .match(/[\d]+(?:\.\d{1,2})?/);
            if (amountMatch) {
              const amount = parseFloat(amountMatch[0]);
              try {
                const pingUrl =
                  process.env.PING_BASE_URL || 'http://localhost:3001';
                const pingKey =
                  process.env.PING_API_KEY || process.env.X_PING_KEY || '';
                const resp = await fetch(`${pingUrl}/api/v1/expenses`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'X-Ping-Key': pingKey,
                  },
                  body: JSON.stringify({
                    merchant: pendingSpend.merchantName,
                    amount,
                    currency: 'USD',
                    category: 'Grocery',
                    timestamp: pendingSpend.visitEndTime,
                  }),
                });
                if (!resp.ok)
                  throw new Error(`Ping expenses returned ${resp.status}`);
                await ctx.reply(
                  `✅ Logged $${amount.toFixed(2)} at ${pendingSpend.merchantName}`,
                );
                logger.info(
                  { merchant: pendingSpend.merchantName, amount },
                  'Grocery spend logged',
                );
              } catch (err) {
                logger.error({ err }, 'Failed to log grocery spend to Ping');
                await ctx.reply(
                  '❌ Could not log spend — Ping is offline. Try again later.',
                );
              }
            } else {
              await ctx.reply('Could not parse that amount. Try: 47 or $47.50');
              // Re-add prompt so they can retry
              pendingSpendPrompts.set(chatIdKey, pendingSpend);
            }
          }
          return;
        }
        // Expired — fall through
      }

      const chatJid = `tg:${ctx.chat.id}`;
      let content = ctx.message.text;
      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id.toString() ||
        'Unknown';
      const sender = ctx.from?.id.toString() || '';
      const msgId = ctx.message.message_id.toString();

      // Determine chat name
      const chatName =
        ctx.chat.type === 'private'
          ? senderName
          : getTelegramChatTitle(ctx.chat) || chatJid;

      // Translate Telegram @bot_username mentions into TRIGGER_PATTERN format.
      // Telegram @mentions (e.g., @andy_ai_bot) won't match TRIGGER_PATTERN
      // (e.g., ^@Andy\b), so we prepend the trigger when the bot is @mentioned.
      const botUsername = ctx.me?.username?.toLowerCase();
      if (botUsername) {
        const entities = ctx.message.entities || [];
        const isBotMentioned = entities.some((entity) => {
          if (entity.type === 'mention') {
            const mentionText = content
              .substring(entity.offset, entity.offset + entity.length)
              .toLowerCase();
            return mentionText === `@${botUsername}`;
          }
          return false;
        });
        if (isBotMentioned && !TRIGGER_PATTERN.test(content)) {
          content = `@${ASSISTANT_NAME} ${content}`;
        }
      }

      // Store chat metadata for discovery
      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        chatName,
        'telegram',
        isGroup,
      );

      // Only deliver full message for registered groups
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) {
        logger.debug(
          { chatJid, chatName },
          'Message from unregistered Telegram chat',
        );
        return;
      }

      // Deliver message — startMessageLoop() will pick it up
      this.opts.onMessage(chatJid, {
        id: msgId,
        chat_jid: chatJid,
        sender,
        sender_name: senderName,
        content,
        timestamp,
        is_from_me: ctx.chat.type === 'private',
      });

      logger.info(
        { chatJid, chatName, sender: senderName },
        'Telegram message stored',
      );
    });

    // Handle non-text messages with placeholders so the agent knows something was sent
    const storeNonText = (ctx: TelegramNonTextContext, placeholder: string) => {
      const chatJid = `tg:${ctx.chat.id}`;
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) return;

      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id?.toString() ||
        'Unknown';
      const caption = ctx.message.caption ? ` ${ctx.message.caption}` : '';

      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        undefined,
        'telegram',
        isGroup,
      );
      this.opts.onMessage(chatJid, {
        id: ctx.message.message_id.toString(),
        chat_jid: chatJid,
        sender: ctx.from?.id?.toString() || '',
        sender_name: senderName,
        content: `${placeholder}${caption}`,
        timestamp,
        is_from_me: ctx.chat.type === 'private',
      });
    };

    this.bot!.on('message:photo', (ctx) => storeNonText(ctx, '[Photo]'));
    this.bot!.on('message:video', (ctx) => storeNonText(ctx, '[Video]'));
    this.bot!.on('message:voice', async (ctx) => {
      try {
        if (
          await this.handleLifePromptVoiceReply(
            ctx as unknown as VoiceForwardContext,
          )
        ) {
          return;
        }
      } catch {
        logger.error(
          { code: 'life_prompt_reply_lookup_failed' },
          'Life prompt voice reply lookup failed',
        );
      }
      storeNonText(ctx, '[Voice message]');
      try {
        await this.forwardVoiceToLife(ctx as unknown as VoiceForwardContext);
      } catch {
        logger.error(
          {
            chatId: String((ctx as unknown as { chat?: { id?: unknown } }).chat?.id),
            messageId: String(
              (ctx as unknown as { message?: { message_id?: unknown } })
                .message?.message_id,
            ),
          },
          'Telegram voice forward failed',
        );
      }
    });
    this.bot!.on('message:audio', (ctx) => storeNonText(ctx, '[Audio]'));
    this.bot!.on('message:document', (ctx) => {
      const name = ctx.message.document?.file_name || 'file';
      storeNonText(ctx, `[Document: ${name}]`);
    });
    this.bot!.on('message:sticker', (ctx) => {
      const emoji = ctx.message.sticker?.emoji || '';
      storeNonText(ctx, `[Sticker ${emoji}]`);
    });
    this.bot!.on('message:location', (ctx) => storeNonText(ctx, '[Location]'));
    this.bot!.on('message:contact', (ctx) => storeNonText(ctx, '[Contact]'));

    // Handle decision vote callbacks from inline keyboard buttons
    this.bot!.on('callback_query:data', async (ctx) => {
      const data = ctx.callbackQuery.data || '';
      const match = data.match(/^decision:(approve|reject|defer):(.+)$/);
      if (!match) {
        await ctx.answerCallbackQuery('Unknown action');
        return;
      }

      const [, action, decisionId] = match;

      // Rejection flow: ask for reason before submitting
      if (action === 'reject') {
        await ctx.answerCallbackQuery();
        const chatIdKey = String(ctx.chat?.id);
        pendingRejections.set(chatIdKey, {
          decisionId,
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
        await ctx.editMessageReplyMarkup();
        await ctx.reply(
          "Please reply with the reason for rejecting this decision (or type 'skip' to reject without a reason).",
        );
        logger.info({ decisionId }, 'Rejection reason requested');
        return;
      }

      const statusMap: Record<string, string> = {
        approve: 'approved',
        defer: 'proposed',
      };
      const labels: Record<string, string> = {
        approve: '✅ Approved',
        defer: '⏸ Deferred',
      };
      const status = statusMap[action];

      try {
        const agencyHqUrl =
          process.env.AGENCY_HQ_URL || 'http://localhost:3040';
        const resp = await fetch(
          `${agencyHqUrl}/api/v1/decisions/${decisionId}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status }),
          },
        );
        if (!resp.ok) throw new Error(`Agency HQ returned ${resp.status}`);

        await ctx.answerCallbackQuery(`${labels[action]}!`);
        // Remove inline keyboard from the original message
        await ctx.editMessageReplyMarkup();
        await ctx.reply(`${labels[action]} — decision updated.`);
        logger.info({ decisionId, action }, 'Decision vote processed');
      } catch (err) {
        logger.error(
          { err, decisionId, action },
          'Failed to process decision vote',
        );
        await ctx.answerCallbackQuery('Error updating decision — try again');
      }
    });

    // Handle errors gracefully
    this.bot!.catch((err) => {
      logger.error({ err: err.message }, 'Telegram bot error');
    });
  }

  private async startPolling(): Promise<void> {
    const bot = this.bot!;
    // Delete any leftover webhook from a previous webhook-mode run
    await bot.api.deleteWebhook();

    return new Promise<void>((resolve, reject) => {
      let started = false;
      const onStart = (botInfo: { username: string; id: number }) => {
        this.pollProblem = null;
        logger.info(
          { username: botInfo.username, id: botInfo.id },
          'Telegram bot connected (polling)',
        );
        if (started) return;
        started = true;
        console.log(`\n  Telegram bot: @${botInfo.username}`);
        console.log(
          `  Send /chatid to the bot to get a chat's registration ID\n`,
        );
        resolve();
      };

      // grammY stops for good when Telegram answers a poll with 401 or 409,
      // for example while another process polls with the same token.
      const poll = async () => {
        let delay = POLL_RESTART_MS;
        while (this.bot === bot) {
          const startedAt = Date.now();
          try {
            await bot.start({ onStart });
            return; // stopped by disconnect()
          } catch (err) {
            if (!started) return reject(err);
            this.pollProblem = err instanceof Error ? err.message : String(err);
            if (Date.now() - startedAt > POLL_RESTART_MAX_MS)
              delay = POLL_RESTART_MS;
            logger.error(
              { err, delay },
              'Telegram polling stopped, no messages are received until it restarts',
            );
          }
          await new Promise((resume) => setTimeout(resume, delay));
          delay = Math.min(delay * 2, POLL_RESTART_MAX_MS);
        }
      };
      void poll();
    });
  }

  private async startWebhook(): Promise<void> {
    // Initialize the bot (fetches bot info) without starting polling
    await this.bot!.init();

    const botInfo = this.bot!.botInfo;
    logger.info(
      { username: botInfo.username, id: botInfo.id },
      'Telegram bot initialized (webhook)',
    );

    // Parse webhook URL to determine path and port
    const parsedUrl = new URL(this.webhookUrl!);
    const webhookPath = parsedUrl.pathname || '/telegram';
    const listenPort = parseInt(
      process.env.TELEGRAM_WEBHOOK_PORT || '8443',
      10,
    );

    // Create webhook handler using grammy's http adapter
    const handleUpdate = webhookCallback(this.bot!, 'http', {
      secretToken: this.webhookSecretToken,
    });

    // Create a minimal HTTP server for the webhook
    this.webhookServer = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === webhookPath) {
        await handleUpdate(req, res);
      } else {
        res.writeHead(200);
        res.end('OK');
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.webhookServer!.listen(listenPort, () => {
        logger.info(
          { port: listenPort, path: webhookPath },
          'Telegram webhook server listening',
        );
        resolve();
      });
      this.webhookServer!.on('error', reject);
    });

    // Register the webhook with Telegram
    await this.bot!.api.setWebhook(this.webhookUrl!, {
      secret_token: this.webhookSecretToken,
    });

    logger.info(
      { url: this.webhookUrl },
      'Telegram webhook registered with Telegram API',
    );
    console.log(`\n  Telegram bot: @${botInfo.username} (webhook mode)`);
    console.log(`  Send /chatid to the bot to get a chat's registration ID\n`);
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    if (!this.bot) {
      throw new SendError('Telegram bot not connected', { unsent: text });
    }

    const numericId = jid.replace(/^tg:/, '');

    // Telegram has a 4096 character limit per message — split if needed
    const MAX_LENGTH = 4096;
    for (let i = 0; i < text.length; i += MAX_LENGTH) {
      try {
        await sendTelegramMessage(
          this.bot.api,
          numericId,
          text.slice(i, i + MAX_LENGTH),
        );
      } catch (err) {
        // 400: no such chat or bad text. 403: the bot is blocked or removed.
        const permanent =
          err instanceof GrammyError && [400, 403].includes(err.error_code);
        throw new SendError(
          `Failed to send Telegram message: ${err instanceof Error ? err.message : String(err)}`,
          {
            unsent: text.slice(i),
            partlySent: i > 0,
            permanent,
            cause: err,
          },
        );
      }
    }
    logger.info({ jid, length: text.length }, 'Telegram message sent');
  }

  /**
   * Send a grocery spend prompt to the CEO chat when Ping detects a grocery zone exit.
   * The user's reply is intercepted by the message:text handler and logged to Ping expenses.
   */
  async sendGrocerySpendPrompt(
    ceoChatJid: string,
    merchantName: string,
    visitEndTime: string,
  ): Promise<void> {
    if (!this.bot) return;
    const numericId = ceoChatJid.replace(/^tg:/, '');
    const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
    pendingSpendPrompts.set(numericId, {
      merchantName,
      visitEndTime,
      expiresAt: Date.now() + FOUR_HOURS_MS,
    });
    await sendTelegramMessage(
      this.bot.api,
      numericId,
      `Just left ${merchantName} — how much did you spend? (reply with amount or "skip")`,
    );
    logger.info({ merchantName, ceoChatJid }, 'Grocery spend prompt sent');
  }

  private async forwardVoiceToLife(ctx: VoiceForwardContext): Promise<void> {
    const chatId = String(ctx.chat.id);
    const messageId = String(ctx.message.message_id);
    const chatJid = `tg:${chatId}`;
    const group = this.opts.registeredGroups()[chatJid];
    if (!group) return;

    const lifeConfig = resolveLifeVoiceConfig();
    if (!lifeConfig) return;

    const voice = ctx.message.voice;
    const fileId = voice?.file_id;
    if (!fileId) {
      logger.warn({ chatId, messageId }, 'Telegram voice missing file id');
      return;
    }
    if (
      typeof voice?.file_size === 'number' &&
      voice.file_size > TELEGRAM_VOICE_MAX_BYTES
    ) {
      logger.warn(
        { chatId, messageId, fileSize: voice.file_size },
        'Telegram voice rejected: file too large',
      );
      return;
    }

    const replyToId = ctx.message.reply_to_message?.message_id;
    const isOrdinaryNote =
      typeof replyToId !== 'number' || !Number.isInteger(replyToId);
    const ordinaryOwnerEligible =
      isOrdinaryNote && this.isVoiceStatusEligible(ctx, chatId, chatJid);

    let file: { file_path?: string; file_size?: number } | undefined;
    const maxLookupAttempts = ordinaryOwnerEligible ? 2 : 1;
    for (
      let lookupAttempt = 1;
      lookupAttempt <= maxLookupAttempts;
      lookupAttempt += 1
    ) {
      try {
        file = await ctx.api.getFile(fileId);
        break;
      } catch (err) {
        const transient = isTransientVoiceLookupError(err);
        const exhausted = lookupAttempt >= maxLookupAttempts;
        if (!ordinaryOwnerEligible || !transient || exhausted) {
          const status = voiceLookupErrorStatus(err);
          if (status !== undefined) {
            logger.error(
              {
                chatId,
                messageId,
                code: TELEGRAM_VOICE_GETFILE_FAILURE_CODE,
                status,
              },
              'Telegram voice getFile failed',
            );
          } else {
            logger.error(
              {
                chatId,
                messageId,
                code: TELEGRAM_VOICE_GETFILE_FAILURE_CODE,
              },
              'Telegram voice getFile failed',
            );
          }
          return;
        }
      }
    }
    if (!file) return;
    if (
      typeof file.file_size === 'number' &&
      file.file_size > TELEGRAM_VOICE_MAX_BYTES
    ) {
      logger.warn(
        { chatId, messageId, fileSize: file.file_size },
        'Telegram voice rejected: file too large',
      );
      return;
    }
    const filePath = file.file_path;
    if (!filePath) {
      logger.warn({ chatId, messageId }, 'Telegram voice missing file path');
      return;
    }

    const downloadRetryEligible = ordinaryOwnerEligible;

    const fileUrl = buildTelegramFileUrl(this.botToken, filePath);
    const maxDownloadAttempts = downloadRetryEligible ? 2 : 1;
    let audioBytes: Buffer | undefined;
    let downloadFailureCode = 'fetch_failed';
    let downloadFailureStatus: number | undefined;
    for (
      let downloadAttempt = 1;
      downloadAttempt <= maxDownloadAttempts;
      downloadAttempt += 1
    ) {
      let downloadRes: Response;
      try {
        downloadRes = await fetch(fileUrl);
      } catch {
        downloadFailureCode = 'fetch_failed';
        downloadFailureStatus = undefined;
        continue;
      }
      if (!downloadRes.ok) {
        downloadFailureCode = 'http_error';
        downloadFailureStatus = downloadRes.status;
        if (downloadRes.status < 500 || downloadRes.status > 599) break;
        continue;
      }
      try {
        const downloaded = await downloadRes.arrayBuffer();
        audioBytes = Buffer.from(downloaded);
        break;
      } catch {
        downloadFailureCode = 'body_read_failed';
        downloadFailureStatus = downloadRes.status;
        continue;
      }
    }
    if (audioBytes === undefined) {
      if (downloadFailureStatus !== undefined) {
        logger.error(
          {
            chatId,
            messageId,
            code: downloadFailureCode,
            status: downloadFailureStatus,
          },
          'Telegram voice download failed',
        );
      } else {
        logger.error(
          { chatId, messageId, code: downloadFailureCode },
          'Telegram voice download failed',
        );
      }
      return;
    }
    if (audioBytes.length > TELEGRAM_VOICE_MAX_BYTES) {
      logger.warn(
        { chatId, messageId, fileSize: audioBytes.length },
        'Telegram voice rejected: file too large',
      );
      return;
    }

    const sourceMessageKey = `telegram:${chatId}:${messageId}`;
    const mimeType = voice?.mime_type || 'audio/ogg';
    const durationSeconds =
      typeof voice?.duration === 'number' ? voice.duration : undefined;
    const statusEligible = downloadRetryEligible;
    let statusMessageId: number | undefined;
    let statusSendPromise: Promise<void> | undefined;
    const requestStatus = (): void => {
      if (!statusEligible || typeof ctx.reply !== 'function') return;
      if (statusSendPromise !== undefined) return;
      statusSendPromise = (async () => {
        try {
          const sent = await withStatusDeadline(
            ctx.reply!(LIFE_VOICE_PROCESSING_STATUS),
            LIFE_VOICE_STATUS_TIMEOUT_MS,
          );
          const id = extractStatusMessageId(sent);
          if (id !== undefined) statusMessageId = id;
        } catch {
          // Status send failures stay contained; fallback handled after settle.
        }
      })();
    };
    try {
      const result = await forwardVoiceCapture({
        fetchImpl: fetch as unknown as (
          input: string | URL,
          init?: RequestInit,
        ) => Promise<Response>,
        config: lifeConfig,
        audio: audioBytes,
        mimeType,
        sourceMessageKey,
        durationSeconds,
        ...(statusEligible
          ? {
              onProcessDispatch: requestStatus,
              retryReceiptOnFetchFailure: true,
              retryCompletionOnTransientFailure: true,
              retryProcessOnRetryableStructuringFailure: true,
            }
          : {}),
      });
      if (result.outcome === 'failed') {
        logger.warn(
          { chatId, messageId, code: result.code },
          'Life voice forward failed',
        );
      } else {
        logger.info(
          { chatId, messageId, captureId: result.captureId },
          'Life voice forwarded',
        );
      }
      if (statusSendPromise !== undefined) {
        try {
          await statusSendPromise;
        } catch {
          // Contained above; never throws.
        }
      }
      const needsOwnerReview =
        result.outcome === 'review_in_life' &&
        result.needsOwnerReview === true;
      if (statusMessageId !== undefined) {
        const updateText = needsOwnerReview
          ? LIFE_VOICE_REVIEW_INSTRUCTION
          : result.outcome === 'completed'
            ? LIFE_VOICE_SAVED_STATUS
            : LIFE_VOICE_UNCONFIRMED_STATUS;
        const edited = await this.editVoiceStatus(ctx, chatId, statusMessageId, updateText);
        if (edited || !needsOwnerReview) {
          return;
        }
        await this.sendVoiceReviewInstruction(ctx, chatId, chatJid);
        return;
      }
      if (needsOwnerReview) {
        await this.sendVoiceReviewInstruction(ctx, chatId, chatJid);
      }
    } catch (err) {
      logger.error(
        { chatId, messageId, err },
        'Life voice forward failed',
      );
    }
  }

  private isVoiceStatusEligible(
    ctx: VoiceForwardContext,
    chatId: string,
    chatJid: string,
  ): boolean {
    try {
      if (ctx.chat.type !== 'private') return false;
      const sender =
        ctx.from?.id !== undefined ? String(ctx.from.id) : '';
      if (!sender || sender !== chatId) return false;
      let groups: Record<string, RegisteredGroup>;
      try {
        groups = this.opts.registeredGroups();
      } catch {
        return false;
      }
      const group = groups[chatJid];
      if (!group || group.folder !== 'ceo') return false;
      let ownerDestination: string | null;
      try {
        ownerDestination = resolveCeoDestination(groups);
      } catch {
        return false;
      }
      return ownerDestination === chatJid;
    } catch {
      return false;
    }
  }

  private async editVoiceStatus(
    ctx: VoiceForwardContext,
    chatId: string,
    statusMessageId: number,
    text: string,
  ): Promise<boolean> {
    try {
      const apiEdit = ctx.api?.editMessageText;
      if (typeof apiEdit === 'function') {
        await withStatusDeadline(
          apiEdit.call(ctx.api, chatId, statusMessageId, text),
          LIFE_VOICE_STATUS_TIMEOUT_MS,
        );
        return true;
      }
      const ctxEdit = ctx.editMessageText;
      if (typeof ctxEdit === 'function') {
        await withStatusDeadline(
          ctxEdit.call(ctx, text),
          LIFE_VOICE_STATUS_TIMEOUT_MS,
        );
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async sendVoiceReviewInstruction(
    ctx: VoiceForwardContext,
    chatId: string,
    chatJid: string,
  ): Promise<void> {
    try {
      if (ctx.chat.type !== 'private') return;
      const sender =
        ctx.from?.id !== undefined ? String(ctx.from.id) : '';
      if (!sender || sender !== chatId) return;
      let groups: Record<string, RegisteredGroup>;
      try {
        groups = this.opts.registeredGroups();
      } catch {
        return;
      }
      const group = groups[chatJid];
      if (!group || group.folder !== 'ceo') return;
      let ownerDestination: string | null;
      try {
        ownerDestination = resolveCeoDestination(groups);
      } catch {
        return;
      }
      if (!ownerDestination || ownerDestination !== chatJid) return;
      try {
        await ctx.reply?.(LIFE_VOICE_REVIEW_INSTRUCTION);
      } catch {
        // Reply failures stay contained.
      }
    } catch {
      // Review guidance never throws.
    }
  }

  private async handleLifePromptVoiceReply(
    ctx: VoiceForwardContext,
  ): Promise<boolean> {
    const replyToId = ctx.message?.reply_to_message?.message_id;
    if (typeof replyToId !== 'number' || !Number.isInteger(replyToId)) {
      return false;
    }
    if (!ctx.message?.voice) return false;
    const chatId = String((ctx.chat as { id?: unknown })?.id ?? '');
    if (!chatId) return false;
    if ((ctx.chat as { type?: unknown })?.type !== 'private') return false;
    const chatJid = `tg:${chatId}`;
    let groups: Record<string, RegisteredGroup>;
    try {
      groups = this.opts.registeredGroups();
    } catch {
      return false;
    }
    const group = groups[chatJid];
    if (!group || group.folder !== 'ceo') return false;
    let ceoDestination: string | null;
    try {
      ceoDestination = resolveCeoDestination(groups);
    } catch {
      return false;
    }
    if (ceoDestination !== chatJid) return false;
    const sender =
      ctx.from?.id !== undefined ? String(ctx.from.id) : '';
    if (!sender || sender !== chatId) return false;
    const lifeConfig = resolveLifeVoiceConfig();
    if (!lifeConfig) return false;
    const scope = {
      endpoint: normalizeEndpoint(lifeConfig.baseUrl),
      journalId: lifeConfig.journalId,
      credentialFingerprint: credentialFingerprint(lifeConfig.token),
      destination: chatJid,
    };
    let resolution: ReturnType<typeof resolveLifePromptReply>;
    try {
      resolution = resolveLifePromptReply(scope, replyToId);
    } catch {
      logger.warn(
        { code: 'life_prompt_reply_lookup_failed' },
        'Life prompt reply lookup failed',
      );
      try {
        await ctx.reply?.('Life prompt reply unavailable.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    if (resolution.status === 'unknown') return false;
    if (resolution.status === 'ambiguous') {
      logger.warn(
        { code: 'life_prompt_reply_ambiguous' },
        'Life prompt reply ambiguous',
      );
      try {
        await ctx.reply?.('Life prompt reply ambiguous.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    const promptInstanceId = resolution.promptInstanceId;
    const replyMessageId = String(ctx.message.message_id);
    const sourceMessageKey = `telegram:${chatId}:${replyMessageId}`;
    const voice = ctx.message.voice;
    const fileId = voice?.file_id;
    if (!fileId) {
      logger.warn(
        { code: 'life_prompt_voice_missing_file' },
        'Life prompt voice reply failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    if (
      typeof voice?.file_size === 'number' &&
      voice.file_size > TELEGRAM_VOICE_MAX_BYTES
    ) {
      logger.warn(
        { code: 'life_prompt_voice_too_large' },
        'Life prompt voice reply failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    let file: { file_path?: string; file_size?: number } | undefined;
    for (let lookupAttempt = 1; lookupAttempt <= 2; lookupAttempt += 1) {
      try {
        file = await ctx.api.getFile(fileId);
        break;
      } catch (err) {
        if (!isTransientVoiceLookupError(err) || lookupAttempt >= 2) break;
      }
    }
    if (file === undefined) {
      logger.error(
        { code: 'life_prompt_voice_getfile_failed' },
        'Life prompt voice reply failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    if (
      typeof file.file_size === 'number' &&
      file.file_size > TELEGRAM_VOICE_MAX_BYTES
    ) {
      logger.warn(
        { code: 'life_prompt_voice_too_large' },
        'Life prompt voice reply failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    const filePath = file.file_path;
    if (!filePath) {
      logger.warn(
        { code: 'life_prompt_voice_missing_path' },
        'Life prompt voice reply failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    let audioBytes: Buffer | undefined;
    for (let downloadAttempt = 1; downloadAttempt <= 2; downloadAttempt += 1) {
      try {
        const downloadRes = await fetch(
          buildTelegramFileUrl(this.botToken, filePath),
        );
        if (!downloadRes.ok) {
          if (downloadRes.status < 500 || downloadRes.status > 599) break;
          continue;
        }
        const downloaded = await downloadRes.arrayBuffer();
        audioBytes = Buffer.from(downloaded);
        break;
      } catch {
        // Network and body read failures retry once before giving up.
      }
    }
    if (audioBytes === undefined) {
      logger.error(
        { code: 'life_prompt_voice_download_failed' },
        'Life prompt voice reply failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    if (audioBytes.length > TELEGRAM_VOICE_MAX_BYTES) {
      logger.warn(
        { code: 'life_prompt_voice_too_large' },
        'Life prompt voice reply failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    const mimeType = voice?.mime_type || 'audio/ogg';
    const durationSeconds =
      typeof voice?.duration === 'number' ? voice.duration : undefined;
    let result: Awaited<ReturnType<typeof forwardVoiceCapture>>;
    try {
      result = await forwardVoiceCapture({
        fetchImpl: fetch as unknown as (
          input: string | URL,
          init?: RequestInit,
        ) => Promise<Response>,
        config: lifeConfig,
        audio: audioBytes,
        mimeType,
        sourceMessageKey,
        promptInstanceId,
        durationSeconds,
        retryReceiptOnFetchFailure: true,
        retryCompletionOnTransientFailure: true,
        retryProcessOnRetryableStructuringFailure: true,
      });
    } catch {
      logger.error(
        { code: 'life_prompt_reply_forward_failed' },
        'Life prompt voice reply forward failed',
      );
      try {
        await ctx.reply?.('Life voice capture failed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    try {
      if (result.outcome === 'completed') {
        await ctx.reply?.('Saved to Life.');
      } else if (result.outcome === 'review_in_life') {
        await ctx.reply?.('Voice held for review in Life.');
      } else {
        await ctx.reply?.('Life voice capture failed.');
      }
    } catch {
      // Reply failures stay contained.
    }
    return true;
  }

  private async handleLifePromptTextReply(ctx: {
    message: {
      text: string;
      message_id: number;
      reply_to_message?: { message_id?: unknown };
    };
    chat: { id: number | string; type: string };
    from?: { id?: number | string };
    reply: (text: string) => Promise<unknown>;
  }): Promise<boolean> {
    const rawText = ctx.message?.text;
    if (typeof rawText !== 'string') return false;
    const replyToId = (ctx.message as { reply_to_message?: { message_id?: unknown } })
      ?.reply_to_message?.message_id;
    if (typeof replyToId !== 'number' || !Number.isInteger(replyToId)) {
      return false;
    }
    const chatId = String((ctx.chat as { id?: unknown })?.id ?? '');
    if (!chatId) return false;
    if (ctx.chat?.type !== 'private') return false;
    const chatJid = `tg:${chatId}`;
    let groups: Record<string, RegisteredGroup>;
    try {
      groups = this.opts.registeredGroups();
    } catch {
      return false;
    }
    const group = groups[chatJid];
    if (!group || group.folder !== 'ceo') return false;
    let ceoDestination: string | null;
    try {
      ceoDestination = resolveCeoDestination(groups);
    } catch {
      return false;
    }
    if (ceoDestination !== chatJid) return false;
    const sender =
      ctx.from?.id !== undefined ? String(ctx.from.id) : '';
    if (!sender || sender !== chatId) return false;
    const lifeConfig = resolveLifeVoiceConfig();
    if (!lifeConfig) return false;
    const scope = {
      endpoint: normalizeEndpoint(lifeConfig.baseUrl),
      journalId: lifeConfig.journalId,
      credentialFingerprint: credentialFingerprint(lifeConfig.token),
      destination: chatJid,
    };
    let resolution: ReturnType<typeof resolveLifePromptReply>;
    try {
      resolution = resolveLifePromptReply(scope, replyToId);
    } catch {
      logger.warn(
        { code: 'life_prompt_reply_lookup_failed' },
        'Life prompt reply lookup failed',
      );
      try {
        await ctx.reply('Life prompt reply unavailable.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    if (resolution.status === 'unknown') return false;
    if (resolution.status === 'ambiguous') {
      logger.warn(
        { code: 'life_prompt_reply_ambiguous' },
        'Life prompt reply ambiguous',
      );
      try {
        await ctx.reply('Life prompt reply ambiguous.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    const text = rawText.trim();
    if (!text || text.length > LIFE_TEXT_MAX_CHARS) {
      try {
        await ctx.reply('Life capture rejected.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    const sourceMessageKey = `telegram:${chatId}:${String(ctx.message.message_id)}`;
    let result: Awaited<ReturnType<typeof forwardTextCapture>>;
    try {
      result = await forwardTextCapture({
        fetchImpl: fetch as unknown as (
          input: string | URL,
          init?: RequestInit,
        ) => Promise<Response>,
        config: lifeConfig,
        text,
        sourceMessageKey,
        promptInstanceId: resolution.promptInstanceId,
      });
    } catch {
      logger.error(
        { code: 'life_prompt_reply_forward_failed' },
        'Life prompt reply forward failed',
      );
      try {
        await ctx.reply('Life capture unconfirmed.');
      } catch {
        // Reply failures stay contained.
      }
      return true;
    }
    try {
      if (result.outcome === 'saved' || result.outcome === 'replayed') {
        await ctx.reply('Saved to Life.');
      } else if (result.outcome === 'rejected') {
        await ctx.reply('Life capture rejected.');
      } else {
        await ctx.reply('Life capture unconfirmed.');
      }
    } catch {
      // Reply failures stay contained.
    }
    return true;
  }

  isConnected(): boolean {
    return this.connected;
  }

  receiveProblem(): string | null {
    return this.pollProblem;
  }

  getLifePromptConsumer(): LifePromptDeliveryConsumer | null {
    return this.lifePromptConsumer;
  }

  private startLifePromptDelivery(): void {
    this.stopLifePromptDelivery();
    const consumer = new LifePromptDeliveryConsumer({
      configProvider: () => resolveLifeVoiceConfig(),
      groupsProvider: () => this.opts.registeredGroups(),
      botProvider: () =>
        this.bot ? new GrammyPromptBotAdapter(this.bot.api) : null,
    });
    this.lifePromptConsumer = consumer;
    consumer.start();
  }

  private stopLifePromptDelivery(): void {
    if (this.lifePromptConsumer) {
      this.lifePromptConsumer.stop();
      this.lifePromptConsumer = null;
    }
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('tg:');
  }

  async disconnect(): Promise<void> {
    this.stopLifePromptDelivery();
    this.connected = false;
    if (this.bot) {
      if (this.useWebhook) {
        // Delete webhook registration so Telegram stops sending updates
        try {
          await this.bot.api.deleteWebhook();
          logger.info('Telegram webhook deleted');
        } catch (err) {
          logger.error({ err }, 'Failed to delete Telegram webhook');
        }
        // Close the webhook HTTP server
        if (this.webhookServer) {
          await new Promise<void>((resolve) => {
            this.webhookServer!.close(() => resolve());
          });
          this.webhookServer = null;
          logger.info('Telegram webhook server closed');
        }
      } else {
        // Not awaited: it calls Telegram, which may be out of reach.
        Promise.resolve(this.bot.stop()).catch((err) =>
          logger.warn({ err }, 'Failed to tell Telegram that polling stopped'),
        );
      }
      this.bot = null;
      logger.info('Telegram bot stopped');
    }
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    if (!this.bot || !isTyping) return;
    try {
      const numericId = jid.replace(/^tg:/, '');
      await this.bot.api.sendChatAction(numericId, 'typing');
    } catch (err) {
      logger.debug({ jid, err }, 'Failed to send Telegram typing indicator');
    }
  }
}

registerChannel('telegram', (opts: ChannelOpts) => {
  const envVars = readEnvFile([
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_WEBHOOK_URL',
    'TELEGRAM_WEBHOOK_PORT',
  ]);
  const token =
    process.env.TELEGRAM_BOT_TOKEN || envVars.TELEGRAM_BOT_TOKEN || '';
  if (!token) {
    logger.warn('Telegram: TELEGRAM_BOT_TOKEN not set');
    return null;
  }
  const webhookUrl =
    process.env.TELEGRAM_WEBHOOK_URL || envVars.TELEGRAM_WEBHOOK_URL || '';
  return new TelegramChannel(token, opts, webhookUrl || undefined);
});
