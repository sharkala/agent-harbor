/**
 * Bridge Manager — singleton orchestrator for the multi-IM bridge system.
 *
 * Manages adapter lifecycles, routes inbound messages through the
 * conversation engine, and coordinates permission handling.
 *
 * Uses globalThis to survive Next.js HMR in development.
 */

import type { BridgeStatus, ChannelBinding, InboundMessage, OutboundMessage, StreamingPreviewState, ToolCallInfo } from './types.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createAdapter, getRegisteredTypes } from './channel-adapter.js';
import type { BaseChannelAdapter } from './channel-adapter.js';
// Side-effect import: triggers self-registration of all adapter factories
import './adapters/index.js';
import * as router from './channel-router.js';
import * as engine from './conversation-engine.js';
import * as broker from './permission-broker.js';
import { deliver, deliverRendered } from './delivery-layer.js';
import { markdownToTelegramChunks } from './markdown/telegram.js';
import { markdownToDiscordChunks } from './markdown/discord.js';
import { getBridgeContext } from './context.js';
import { escapeHtml } from './adapters/telegram-utils.js';
import {
  validateWorkingDirectory,
  validateSessionId,
  isDangerousInput,
  sanitizeInput,
  validateMode,
} from './security/validators.js';
import {
  buildFeishuAgentContext,
  getFeishuAgentProfile,
  parseFeishuAgentProfile,
  profileNeedsRefresh,
  saveFeishuAgentProfile,
  type FeishuAgentProfile,
} from './feishu-agent-profile.js';

const GLOBAL_KEY = '__bridge_manager__';
const execFileAsync = promisify(execFile);
const SUM_MAX_RAW_MESSAGES = 100;
const SUM_MAX_EFFECTIVE_MESSAGES = 40;
const SUM_MAX_SOURCE_CHARS = 40_000;
const SUM_MAX_ANNOUNCEMENT_CHARS = 12_000;

// ── Streaming preview helpers ──────────────────────────────────

/** Generate a non-zero random 31-bit integer for use as draft_id. */
function generateDraftId(): number {
  return (Math.floor(Math.random() * 0x7FFFFFFE) + 1); // 1 .. 2^31-1
}

interface StreamConfig {
  intervalMs: number;
  minDeltaChars: number;
  maxChars: number;
}

/** Default stream config per channel type. */
const STREAM_DEFAULTS: Record<string, StreamConfig> = {
  telegram: { intervalMs: 700, minDeltaChars: 20, maxChars: 3900 },
  discord: { intervalMs: 1500, minDeltaChars: 40, maxChars: 1900 },
};

function getStreamConfig(channelType = 'telegram'): StreamConfig {
  const { store } = getBridgeContext();
  const defaults = STREAM_DEFAULTS[channelType] || STREAM_DEFAULTS.telegram;
  const prefix = `bridge_${channelType}_stream_`;
  const intervalMs = parseInt(store.getSetting(`${prefix}interval_ms`) || '', 10) || defaults.intervalMs;
  const minDeltaChars = parseInt(store.getSetting(`${prefix}min_delta_chars`) || '', 10) || defaults.minDeltaChars;
  const maxChars = parseInt(store.getSetting(`${prefix}max_chars`) || '', 10) || defaults.maxChars;
  return { intervalMs, minDeltaChars, maxChars };
}

/**
 * Check if a message looks like a numeric permission shortcut (1/2/3) for
 * feishu/qq channels WITH at least one pending permission in that chat.
 *
 * This is used by the adapter loop to route these messages to the inline
 * (non-session-locked) path, avoiding deadlock: the session is blocked
 * waiting for the permission to be resolved, so putting "1" behind the
 * session lock would deadlock.
 */
function isNumericPermissionShortcut(channelType: string, rawText: string, chatId: string): boolean {
  if (channelType !== 'feishu' && channelType !== 'qq' && channelType !== 'weixin') return false;
  const normalized = rawText.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!/^[123]$/.test(normalized)) return false;
  const { store } = getBridgeContext();
  const pending = store.listPendingPermissionLinksByChat(chatId);
  return pending.length > 0; // any pending → route to inline path
}

async function syncFeishuAgentProfile(
  adapter: BaseChannelAdapter,
  msg: InboundMessage,
  force = false,
): Promise<FeishuAgentProfile | null> {
  if (adapter.channelType !== 'feishu' || !adapter.getChatAnnouncement) return null;
  const chatId = getRealImChatId(msg);
  const existing = await getFeishuAgentProfile(chatId);
  if (!profileNeedsRefresh(existing, force)) return existing;

  try {
    const announcement = await adapter.getChatAnnouncement(chatId);
    if (!announcement) return existing;
    const parsed = parseFeishuAgentProfile(chatId, announcement.content, {
      revision: announcement.revision,
      updatedAt: announcement.updatedAt,
    });
    if (existing?.announcementHash === parsed.announcementHash) {
      parsed.workspace = existing.workspace;
      parsed.responsibility = existing.responsibility;
      parsed.preferredSkills = existing.preferredSkills;
      parsed.model = existing.model;
      parsed.documents = existing.documents;
    }
    await saveFeishuAgentProfile(parsed);
    return parsed;
  } catch (err) {
    console.warn('[bridge-manager] Agent profile sync failed; keeping previous profile:', formatBridgeError(err));
    return existing;
  }
}

function getRealImChatId(msg: InboundMessage): string {
  const raw = msg.raw as { chat_id?: unknown; message?: { chat_id?: unknown } } | undefined;
  const candidate = raw?.message?.chat_id ?? raw?.chat_id ?? msg.address.chatId;
  return typeof candidate === 'string' && candidate.trim() ? candidate : msg.address.chatId;
}

function formatBridgeError(error: unknown): string {
  const redact = (value: string) => value
    .replace(/\b(token|secret|password|api[_-]?key|authorization)\b\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]');
  if (error instanceof Error) return redact(error.message);
  if (typeof error === 'string') return redact(error);
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    for (const key of ['message', 'code', 'status']) {
      const value = record[key];
      if (typeof value === 'string' || typeof value === 'number') return redact(`${key}: ${String(value)}`);
    }
    return 'non-standard error object';
  }
  return String(error);
}

function compactHandoffEntry(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 3)}...` : compact;
}

function compactHandoffPreviewEntry(value: string, maxChars = 180): string {
  let content = value.replace(/^(user|assistant):\s*/i, '').trim();
  if (content.startsWith('[')) {
    try {
      const blocks = JSON.parse(content);
      if (Array.isArray(blocks)) {
        content = blocks
          .filter((block) => block && typeof block === 'object' && block.type === 'text')
          .map((block) => String(block.text || ''))
          .join(' ');
      }
    } catch {
      // Keep ordinary text that merely starts with a bracket.
    }
  }
  content = content
    .replace(/<\/?card>/gi, ' ')
    .replace(/(?:✅|❌|🔄)\s*Tools?:[\s\S]*$/i, ' ')
    .replace(/---\s*(?:✅|❌|🛑)[\s\S]*$/i, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return compactHandoffEntry(content, maxChars);
}

function summaryPromptForCommand(text: string): string | null {
  const match = text.match(/^\/(?:sum|summary)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const extra = match[1]?.trim();
  return summaryFramework(extra);
}

type SummarySourceStatus = 'lark-cli-live' | 'adapter-live' | 'cache' | 'unavailable';

type LarkHistoryMessage = {
  content?: unknown;
  create_time?: string;
  deleted?: boolean;
  message_id?: string;
  msg_type?: string;
  sender?: { name?: string; sender_type?: string };
};

type SummaryEvidence = {
  prompt: string;
  announcementStatus: SummarySourceStatus;
  historyStatus: 'lark-cli-live' | 'bridge-memory' | 'unavailable';
  rawHistoryCount: number;
  effectiveHistoryCount: number;
};

function larkCliExecutable(): string {
  return process.env.AGENT_HARBOR_LARK_CLI_PATH || 'lark-cli';
}

async function runLarkCli(args: string[]): Promise<unknown> {
  const { stdout } = await execFileAsync(larkCliExecutable(), args, {
    env: process.env,
    timeout: 12_000,
    maxBuffer: 6 * 1024 * 1024,
  });
  return JSON.parse(String(stdout || '{}'));
}

function larkData(payload: unknown): Record<string, any> {
  if (!payload || typeof payload !== 'object') return {};
  const record = payload as Record<string, any>;
  return record.data && typeof record.data === 'object' ? record.data : record;
}

function getFeishuThreadId(msg: InboundMessage): string | null {
  const raw = msg.raw as { message?: { thread_id?: unknown }; thread_id?: unknown } | undefined;
  const candidate = raw?.message?.thread_id ?? raw?.thread_id;
  if (typeof candidate === 'string' && candidate.trim()) return candidate;
  const scoped = msg.address.sessionKey || msg.address.chatId;
  const marker = scoped.indexOf(':thread:');
  return marker >= 0 ? scoped.slice(marker + ':thread:'.length) || null : null;
}

async function readLarkAnnouncement(chatId: string): Promise<string | null> {
  try {
    const payload = await runLarkCli([
      'api', 'GET', `/open-apis/im/v1/chats/${chatId}/announcement`,
      '--as', 'user', '--format', 'json',
    ]);
    const content = larkData(payload).content;
    if (typeof content === 'string' && content.trim()) return content;
  } catch {
    // Rich-text announcements may not be readable through the legacy IM API.
  }

  // Rich-text announcements may expose their text only through docx blocks.
  const blocksPayload = await runLarkCli([
    'api', 'GET', `/open-apis/docx/v1/chats/${chatId}/announcement/blocks`,
    '--as', 'user', '--params', JSON.stringify({ page_size: 500 }), '--format', 'json',
  ]);
  const textParts: string[] = [];
  const visit = (value: unknown, key = ''): void => {
    if (typeof value === 'string') {
      if (key === 'content' && value.trim()) textParts.push(value.trim());
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
    }
  };
  visit(larkData(blocksPayload).items || larkData(blocksPayload));
  return textParts.length > 0 ? Array.from(new Set(textParts)).join('\n') : null;
}

async function readLarkChatInfo(chatId: string): Promise<{ name?: string; description?: string }> {
  const payload = await runLarkCli([
    'im', 'chats', 'get', '--as', 'user', '--chat-id', chatId, '--format', 'json',
  ]);
  const data = larkData(payload);
  return {
    name: typeof data.name === 'string' ? data.name : undefined,
    description: typeof data.description === 'string' ? data.description : undefined,
  };
}

function larkMessages(payload: unknown): LarkHistoryMessage[] {
  const data = larkData(payload);
  const messages = data.messages || data.items;
  return Array.isArray(messages) ? messages : [];
}

async function readLarkHistory(chatId: string, threadId: string | null): Promise<LarkHistoryMessage[]> {
  if (threadId) {
    const payload = await runLarkCli([
      'im', '+threads-messages-list', '--as', 'user', '--thread', threadId,
      '--page-size', String(SUM_MAX_RAW_MESSAGES), '--order', 'desc',
      '--no-reactions', '--format', 'json',
    ]);
    return larkMessages(payload).slice(0, SUM_MAX_RAW_MESSAGES);
  }

  const messages: LarkHistoryMessage[] = [];
  let pageToken = '';
  while (messages.length < SUM_MAX_RAW_MESSAGES) {
    const args = [
      'im', '+chat-messages-list', '--as', 'user', '--chat-id', chatId,
      '--order', 'desc', '--page-size', '50', '--no-reactions', '--format', 'json',
    ];
    if (pageToken) args.push('--page-token', pageToken);
    const payload = await runLarkCli(args);
    const data = larkData(payload);
    messages.push(...larkMessages(payload));
    const next = data.page_token;
    if (!data.has_more || typeof next !== 'string' || !next || next === pageToken) break;
    pageToken = next;
  }
  return messages.slice(0, SUM_MAX_RAW_MESSAGES);
}

function historyMessageText(message: LarkHistoryMessage): string {
  let content = message.content;
  if (typeof content === 'string') {
    try {
      const parsed = JSON.parse(content);
      content = parsed?.text ?? parsed?.content ?? content;
    } catch {
      // Shortcut output may already contain plain text.
    }
  }
  if (Array.isArray(content)) {
    content = content.flat(Infinity).map((item: any) => item?.text || '').filter(Boolean).join(' ');
  }
  return typeof content === 'string' ? content : '';
}

function cleanSummaryHistory(messages: LarkHistoryMessage[]): string[] {
  const seen = new Set<string>();
  const cleaned = messages
    .filter((message) => !message.deleted)
    .sort((a, b) => Number(a.create_time || 0) - Number(b.create_time || 0))
    .map((message) => {
      const sender = message.sender?.name?.trim();
      let text = compactHandoffPreviewEntry(historyMessageText(message), 1_500)
        .replace(/^\|\s*[^:：]{1,80}[:：]\s*/, '')
        .trim();
      if (!text || /^\/(?:sum|summary|new|status)(?:@\S+)?(?:\s|$)/i.test(text)) return '';
      if (/^(?:好|好的|收到|确认|可以|继续|明白|ok|okay|done|yes|no)[。.!！]?$/i.test(text)) return '';
      if (/^(?:✅|❌|🛑)?\s*(?:Completed|Error|Stopped)\s*[·|]/i.test(text)) return '';
      const key = text.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(key)) return '';
      seen.add(key);
      if (sender) text = `${sender}: ${text}`;
      return text;
    })
    .filter(Boolean);
  return cleaned.slice(-SUM_MAX_EFFECTIVE_MESSAGES);
}

function summaryFramework(extra?: string): string {
  return [
    '请基于下面提供的证据，为当前 Thread 生成一份可直接交给新 Thread 的中文交接总结。',
    '只写证据中能够确认且仍然有效的事实；没有证据的字段写“无已确认内容”，禁止用模板话术补齐。',
    '不要创建新 Thread，不要执行后续任务，不要总结交接机制本身，也不要把本条指令当作业务上下文。',
    '静默忽略闲聊、重复确认、工具过程噪声、失败但已被替代的尝试和上一份总结里的空泛模板。',
    '',
    '必须严格使用以下章节：',
    '# 当前 Thread 交接总结',
    '## 1. 群身份（群名称、核心职责、工作区、常用技能/模型、常用文档、公告读取状态）',
    '## 2. 当前有效目标（区分主任务与次要任务）',
    '## 3. 已完成及验证结果（写明验证方式、路径、链接或提交标识）',
    '## 4. 正在进行与未完成事项（当前状态、阻塞点、缺失信息）',
    '## 5. 已确认的决定（采纳、否决及已失效方案）',
    '## 6. 下一步（按顺序说明动作、执行者和是否需要用户决定）',
    '## 7. 当前群特有规则（必须遵守和明确禁止的事项）',
    '## 8. 继续工作必需的资源（路径、链接、仓库、分支、Commit、非敏感标识）',
    '## 9. 本次取数情况（公告来源、消息范围、原始/有效条数、Session 条数和缺失信息）',
    ...(extra ? ['', `用户补充要求：${extra}`] : []),
  ].join('\n');
}

async function profileFromLiveAnnouncement(
  adapter: BaseChannelAdapter,
  msg: InboundMessage,
): Promise<{ profile: FeishuAgentProfile | null; content: string; status: SummarySourceStatus }> {
  const chatId = getRealImChatId(msg);
  const existing = await getFeishuAgentProfile(chatId);
  try {
    const content = await readLarkAnnouncement(chatId);
    if (content) {
      const profile = parseFeishuAgentProfile(chatId, content);
      await saveFeishuAgentProfile(profile);
      return { profile, content, status: 'lark-cli-live' };
    }
  } catch (err) {
    console.warn('[bridge-manager] Lark CLI announcement read failed; trying adapter:', formatBridgeError(err));
  }

  if (adapter.getChatAnnouncement) {
    try {
      const announcement = await adapter.getChatAnnouncement(chatId);
      if (announcement?.content) {
        const profile = parseFeishuAgentProfile(chatId, announcement.content, {
          revision: announcement.revision,
          updatedAt: announcement.updatedAt,
        });
        await saveFeishuAgentProfile(profile);
        return { profile, content: announcement.content, status: 'adapter-live' };
      }
    } catch (err) {
      console.warn('[bridge-manager] Adapter announcement read failed; trying cache:', formatBridgeError(err));
    }
  }

  return existing
    ? { profile: existing, content: '', status: 'cache' }
    : { profile: null, content: '', status: 'unavailable' };
}

async function buildSummaryEvidencePrompt(
  adapter: BaseChannelAdapter,
  msg: InboundMessage,
  commandText: string,
): Promise<SummaryEvidence> {
  const commandMatch = commandText.match(/^\/(?:sum|summary)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/i);
  const extra = commandMatch?.[1]?.trim();
  const chatId = getRealImChatId(msg);
  const threadId = getFeishuThreadId(msg);
  const { store } = getBridgeContext();
  const binding = router.resolve(msg.address);

  const historyPromise = readLarkHistory(chatId, threadId)
    .then((messages) => ({ messages, status: 'lark-cli-live' as const }))
    .catch((err) => ({ messages: [] as LarkHistoryMessage[], status: 'unavailable' as const, error: err }));
  const [announcementResult, chatInfoResult, liveHistory] = await Promise.all([
    profileFromLiveAnnouncement(adapter, msg),
    readLarkChatInfo(chatId).catch((): { name?: string; description?: string } => ({})),
    historyPromise,
  ]);

  let rawHistory = liveHistory.messages;
  let historyStatus: SummaryEvidence['historyStatus'] = liveHistory.status;
  if (liveHistory.status === 'unavailable') {
    console.warn(
      '[bridge-manager] Lark CLI history read failed; using bridge memory:',
      formatBridgeError('error' in liveHistory ? liveHistory.error : 'unknown Lark CLI error'),
    );
    const recent = getState().recentInboundByRoute.get(inboundRouteKey(msg)) || [];
    rawHistory = recent.map((content) => ({ content, msg_type: 'text' }));
    if (rawHistory.length > 0) historyStatus = 'bridge-memory';
  }
  const effectiveHistory = cleanSummaryHistory(rawHistory);

  const sessionMessages = store.getMessages(binding.codepilotSessionId, { limit: 50 }).messages
    .map((entry) => {
      const text = compactHandoffPreviewEntry(String(entry.content), 1_500);
      return text ? `${entry.role}: ${text}` : '';
    })
    .filter((entry) => entry && !/^\w+:\s*\/(?:sum|summary)(?:\s|$)/i.test(entry))
    .slice(-30);

  const timestamps = rawHistory
    .map((message) => Number(message.create_time || 0))
    .filter((value) => Number.isFinite(value) && value > 0)
    .map((value) => new Date(value > 10_000_000_000 ? value : value * 1_000));
  const coverage = timestamps.length > 0
    ? `${timestamps.reduce((a, b) => a < b ? a : b).toISOString()} 至 ${timestamps.reduce((a, b) => a > b ? a : b).toISOString()}`
    : '时间不可用';

  const profileContext = announcementResult.profile
    ? buildFeishuAgentContext(announcementResult.profile)
    : '(无可用群 profile)';
  const announcementEvidence = announcementResult.content
    ? announcementResult.content.slice(0, SUM_MAX_ANNOUNCEMENT_CHARS)
    : announcementResult.status === 'cache'
      ? '(实时公告读取失败；以下仅提供缓存后的结构化 profile)'
      : '(公告不可用)';
  const sourceMaterial = [
    '[证据 A：当前群身份]',
    `群名称：${chatInfoResult.name || '(未获取)'}`,
    `群描述：${chatInfoResult.description || '(未获取)'}`,
    `群公告来源：${announcementResult.status}`,
    profileContext,
    '',
    '[证据 B：最新群公告原文]',
    announcementEvidence,
    '',
    '[证据 C：当前群／话题近期有效消息]',
    `历史来源：${historyStatus}`,
    `范围：${threadId ? `当前话题 ${threadId}` : `当前群最近最多 ${SUM_MAX_RAW_MESSAGES} 条`}`,
    `覆盖时间：${coverage}`,
    `原始 ${rawHistory.length} 条，清洗后 ${effectiveHistory.length} 条`,
    ...(effectiveHistory.length > 0 ? effectiveHistory : ['(无有效消息)']),
    '',
    '[证据 D：当前 bridge Session 有效上下文]',
    `Session 消息：${sessionMessages.length} 条`,
    ...(sessionMessages.length > 0 ? sessionMessages : ['(无有效 Session 消息)']),
  ].join('\n').slice(0, SUM_MAX_SOURCE_CHARS);

  return {
    prompt: `${summaryFramework(extra)}\n\n${sourceMaterial}`,
    announcementStatus: announcementResult.status,
    historyStatus,
    rawHistoryCount: rawHistory.length,
    effectiveHistoryCount: effectiveHistory.length,
  };
}

interface SessionHandoff {
  full: string;
  preview: string;
}

function collectNewSessionHandoff(
  oldSessionId: string,
  recentChatMessages: string[],
  profile?: FeishuAgentProfile | null,
): SessionHandoff {
  const { store } = getBridgeContext();
  const localHistory = store.getMessages(oldSessionId, { limit: 12 }).messages
    .map((entry) => `${entry.role}: ${String(entry.content).slice(0, 1_500)}`);
  const sameChatHistory = recentChatMessages
    .filter((entry) => !/^\/new(?:\s|$)/i.test(entry.trim()))
    .slice(-10)
    .map((entry) => compactHandoffEntry(entry, 1_500));
  const full = [
    '[Session handoff - current chat only]',
    ...(profile ? ['', buildFeishuAgentContext(profile), ''] : []),
    'Continue only work supported by this handoff and the current chat. Never infer a task from another chat or global session history.',
    '',
    'Recent bridge conversation:',
    ...(localHistory.length > 0 ? localHistory : ['(none)']),
    '',
    'Recent messages from this IM chat/topic:',
    ...(sameChatHistory.length > 0 ? sameChatHistory : ['(none)']),
    '',
    'If the current task is ambiguous, ask the user what to continue instead of guessing.',
  ].join('\n').slice(0, 24_000);
  const localPreview = localHistory.slice(-3).map((entry) => compactHandoffPreviewEntry(entry)).filter(Boolean);
  const chatPreview = sameChatHistory.slice(-5).map((entry) => compactHandoffPreviewEntry(entry)).filter(Boolean);
  const preview = [
    '<b>交接预览</b>',
    `✅ 完整交接已保存 · 本地 ${localHistory.length} 条 · 同群 ${sameChatHistory.length} 条`,
    '',
    '<b>最近本地上下文</b>',
    ...(localPreview.length ? localPreview : ['（无）']).map((entry) => `- ${escapeHtml(entry)}`),
    '<b>当前群／话题最近消息</b>',
    ...(chatPreview.length ? chatPreview : ['（无）']).map((entry) => `- ${escapeHtml(entry)}`),
  ].join('\n');
  return { full, preview };
}

function isNaturalStop(text: string): boolean {
  return /^(?:stop|停止|停止任务|停止当前任务|终止|终止任务|终止当前任务)[。.!！]?$/i.test(text.trim());
}

function isAnnouncementRefresh(text: string): boolean {
  return /^(?:刷新|更新|重新读取|重读)(?:一下)?(?:群)?公告[。.!！]?$/i.test(text.trim());
}

/** Fire-and-forget: send a preview draft. Only degrades on permanent failure. */
function flushPreview(
  adapter: BaseChannelAdapter,
  state: StreamingPreviewState,
  config: StreamConfig,
): void {
  if (state.degraded || !adapter.sendPreview) return;

  const text = state.pendingText.length > config.maxChars
    ? state.pendingText.slice(0, config.maxChars) + '...'
    : state.pendingText;

  state.lastSentText = text;
  state.lastSentAt = Date.now();

  adapter.sendPreview(state.chatId, text, state.draftId).then(result => {
    if (result === 'degrade') state.degraded = true;
    // 'skip' — transient failure, next flush will retry naturally
  }).catch(() => {
    // Network error — transient, don't degrade
  });
}

// ── Channel-aware rendering dispatch ──────────────────────────

import type { ChannelAddress, SendResult } from './types.js';

/**
 * Render response text and deliver via the appropriate channel format.
 * Telegram: Markdown → HTML chunks via deliverRendered.
 * Other channels: plain text via deliver (no HTML).
 */
async function deliverResponse(
  adapter: BaseChannelAdapter,
  address: ChannelAddress,
  responseText: string,
  sessionId: string,
  replyToMessageId?: string,
): Promise<SendResult> {
  if (adapter.channelType === 'telegram') {
    const chunks = markdownToTelegramChunks(responseText, 4096);
    if (chunks.length > 0) {
      return deliverRendered(adapter, address, chunks, { sessionId, replyToMessageId });
    }
    return { ok: true };
  }
  if (adapter.channelType === 'discord') {
    // Discord: native markdown, chunk at 2000 chars with fence repair
    const chunks = markdownToDiscordChunks(responseText, 2000);
    for (let i = 0; i < chunks.length; i++) {
      const result = await deliver(adapter, {
        address,
        text: chunks[i].text,
        parseMode: 'Markdown',
        replyToMessageId,
      }, { sessionId });
      if (!result.ok) return result;
    }
    return { ok: true };
  }
  if (adapter.channelType === 'feishu') {
    // Feishu: pass markdown through for adapter to format as post/card
    return deliver(adapter, {
      address,
      text: responseText,
      parseMode: 'Markdown',
      replyToMessageId,
    }, { sessionId });
  }
  // Generic fallback: deliver as plain text (deliver() handles chunking internally)
  return deliver(adapter, {
    address,
    text: responseText,
    parseMode: 'plain',
    replyToMessageId,
  }, { sessionId });
}

interface AdapterMeta {
  lastMessageAt: string | null;
  lastError: string | null;
}

interface BridgeManagerState {
  adapters: Map<string, BaseChannelAdapter>;
  adapterMeta: Map<string, AdapterMeta>;
  running: boolean;
  startedAt: string | null;
  loopAborts: Map<string, AbortController>;
  activeTasks: Map<string, AbortController>;
  /** Per-session processing chains for concurrency control */
  sessionLocks: Map<string, Promise<void>>;
  recentInboundByRoute: Map<string, string[]>;
  autoStartChecked: boolean;
}

function getState(): BridgeManagerState {
  const g = globalThis as unknown as Record<string, BridgeManagerState>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      adapters: new Map(),
      adapterMeta: new Map(),
      running: false,
      startedAt: null,
      loopAborts: new Map(),
      activeTasks: new Map(),
      sessionLocks: new Map(),
      recentInboundByRoute: new Map(),
      autoStartChecked: false,
    };
  }
  // Backfill sessionLocks for states created before this field existed
  if (!g[GLOBAL_KEY].sessionLocks) {
    g[GLOBAL_KEY].sessionLocks = new Map();
  }
  if (!g[GLOBAL_KEY].recentInboundByRoute) {
    g[GLOBAL_KEY].recentInboundByRoute = new Map();
  }
  return g[GLOBAL_KEY];
}

function inboundRouteKey(msg: InboundMessage): string {
  return `${msg.address.channelType}:${msg.address.sessionKey || msg.address.chatId}`;
}

function rememberInboundMessage(msg: InboundMessage): void {
  const state = getState();
  const key = inboundRouteKey(msg);
  const recent = state.recentInboundByRoute.get(key) || [];
  recent.push(compactHandoffEntry(msg.text, 1_500));
  state.recentInboundByRoute.set(key, recent.slice(-20));
}

/**
 * Process a function with per-session serialization.
 * Different sessions run concurrently; same-session requests are serialized.
 */
function processWithSessionLock(sessionId: string, fn: () => Promise<void>): Promise<void> {
  const state = getState();
  const prev = state.sessionLocks.get(sessionId) || Promise.resolve();
  const current = prev.then(fn, fn);
  state.sessionLocks.set(sessionId, current);
  // Cleanup when the chain completes.
  // Suppress rejection on the cleanup chain — callers handle errors on `current` directly.
  current.finally(() => {
    if (state.sessionLocks.get(sessionId) === current) {
      state.sessionLocks.delete(sessionId);
    }
  }).catch(() => {});
  return current;
}

/**
 * Start the bridge system.
 * Checks feature flags, registers enabled adapters, starts polling loops.
 */
export async function start(): Promise<void> {
  const state = getState();
  if (state.running) return;

  const { store, lifecycle } = getBridgeContext();

  const bridgeEnabled = store.getSetting('remote_bridge_enabled') === 'true';
  if (!bridgeEnabled) {
    console.log('[bridge-manager] Bridge not enabled (remote_bridge_enabled != true)');
    return;
  }

  // Iterate all registered adapter types and create those that are enabled
  for (const channelType of getRegisteredTypes()) {
    const settingKey = `bridge_${channelType}_enabled`;
    if (store.getSetting(settingKey) !== 'true') continue;

    const adapter = createAdapter(channelType);
    if (!adapter) continue;

    const configError = adapter.validateConfig();
    if (!configError) {
      registerAdapter(adapter);
    } else {
      console.warn(`[bridge-manager] ${channelType} adapter not valid:`, configError);
    }
  }

  // Start all registered adapters, track how many succeeded
  let startedCount = 0;
  for (const [type, adapter] of state.adapters) {
    try {
      await adapter.start();
      console.log(`[bridge-manager] Started adapter: ${type}`);
      startedCount++;
    } catch (err) {
      console.error(`[bridge-manager] Failed to start adapter ${type}:`, err);
    }
  }

  // Only mark as running if at least one adapter started successfully
  if (startedCount === 0) {
    console.warn('[bridge-manager] No adapters started successfully, bridge not activated');
    state.adapters.clear();
    state.adapterMeta.clear();
    return;
  }

  // Mark running BEFORE starting consumer loops — runAdapterLoop checks
  // state.running in its while-condition, so it must be true first.
  state.running = true;
  state.startedAt = new Date().toISOString();

  // Notify host that bridge is starting (e.g., suppress competing polling)
  lifecycle.onBridgeStart?.();

  // Now start the consumer loops (state.running is already true)
  for (const [, adapter] of state.adapters) {
    if (adapter.isRunning()) {
      runAdapterLoop(adapter);
    }
  }

  console.log(`[bridge-manager] Bridge started with ${startedCount} adapter(s)`);
}

/**
 * Stop the bridge system gracefully.
 */
export async function stop(): Promise<void> {
  const state = getState();
  if (!state.running) return;

  const { lifecycle } = getBridgeContext();

  state.running = false;

  // Abort all event loops
  for (const [, abort] of state.loopAborts) {
    abort.abort();
  }
  state.loopAborts.clear();

  // Stop all adapters
  for (const [type, adapter] of state.adapters) {
    try {
      await adapter.stop();
      console.log(`[bridge-manager] Stopped adapter: ${type}`);
    } catch (err) {
      console.error(`[bridge-manager] Error stopping adapter ${type}:`, err);
    }
  }

  state.adapters.clear();
  state.adapterMeta.clear();
  state.startedAt = null;

  // Notify host that bridge stopped
  lifecycle.onBridgeStop?.();

  console.log('[bridge-manager] Bridge stopped');
}

/**
 * Lazy auto-start: checks bridge_auto_start setting once and starts if enabled.
 * Called from POST /api/bridge with action 'auto-start' (triggered by Electron on startup).
 */
export function tryAutoStart(): void {
  const state = getState();
  if (state.autoStartChecked) return;
  state.autoStartChecked = true;

  if (state.running) return;

  const { store } = getBridgeContext();
  const autoStart = store.getSetting('bridge_auto_start');
  if (autoStart !== 'true') return;

  start().catch(err => {
    console.error('[bridge-manager] Auto-start failed:', err);
  });
}

/**
 * Get the current bridge status.
 */
export function getStatus(): BridgeStatus {
  const state = getState();
  return {
    running: state.running,
    startedAt: state.startedAt,
    adapters: Array.from(state.adapters.entries()).map(([type, adapter]) => {
      const meta = state.adapterMeta.get(type);
      return {
        channelType: adapter.channelType,
        running: adapter.isRunning(),
        connectedAt: state.startedAt,
        lastMessageAt: meta?.lastMessageAt ?? null,
        error: meta?.lastError ?? null,
      };
    }),
  };
}

/**
 * Register a channel adapter.
 */
export function registerAdapter(adapter: BaseChannelAdapter): void {
  const state = getState();
  state.adapters.set(adapter.channelType, adapter);
}

function isImmediateControlMessage(adapter: BaseChannelAdapter, msg: InboundMessage): boolean {
  const text = msg.text.trim();
  const immediateSlashCommand = /^\/(?:perm|stop)(?:@\S+)?(?:\s|$)/i.test(text);
  return Boolean(
    msg.callbackData ||
    immediateSlashCommand ||
    isNaturalStop(text) ||
    isNumericPermissionShortcut(adapter.channelType, text, msg.address.chatId)
  );
}

function commandLockKey(msg: InboundMessage): string {
  return `command:${msg.address.sessionKey || msg.address.chatId}`;
}

/**
 * Run the event loop for a single adapter.
 * Messages for different sessions are dispatched concurrently;
 * messages for the same session are serialized via session locks.
 */
function runAdapterLoop(adapter: BaseChannelAdapter): void {
  const state = getState();
  const abort = new AbortController();
  state.loopAborts.set(adapter.channelType, abort);

  (async () => {
    while (state.running && adapter.isRunning()) {
      try {
        const msg = await adapter.consumeOne();
        if (!msg) continue; // Adapter stopped

        const slashCommand = msg.text.trim().startsWith('/');

        // Permission and stop controls must run inline because an active turn
        // may be waiting for them. Other slash commands can perform slow I/O,
        // so dispatch them asynchronously without blocking unrelated chats.
        //
        // IMPORTANT: numeric shortcuts (1/2/3) for feishu/qq MUST run outside
        // the session lock. The current session is blocked waiting for the
        // permission to be resolved; if "1" enters the session lock queue it
        // deadlocks (permission waits for "1", "1" waits for lock release).
        if (
          isImmediateControlMessage(adapter, msg)
        ) {
          await handleMessage(adapter, msg);
        } else if (slashCommand) {
          const lockKey = commandLockKey(msg);
          processWithSessionLock(lockKey, () =>
            handleMessage(adapter, msg),
          ).catch(err => {
            console.error(`[bridge-manager] Command ${lockKey.slice(0, 32)} error:`, formatBridgeError(err));
          });
        } else {
          const binding = router.resolve(msg.address);
          // Fire-and-forget into session lock — loop continues to accept
          // messages for other sessions immediately.
          processWithSessionLock(binding.codepilotSessionId, () =>
            handleMessage(adapter, msg),
          ).catch(err => {
            console.error(`[bridge-manager] Session ${binding.codepilotSessionId.slice(0, 8)} error:`, err);
          });
        }
      } catch (err) {
        if (abort.signal.aborted) break;
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`[bridge-manager] Error in ${adapter.channelType} loop:`, err);
        // Track last error per adapter
        const meta = state.adapterMeta.get(adapter.channelType) || { lastMessageAt: null, lastError: null };
        meta.lastError = errMsg;
        state.adapterMeta.set(adapter.channelType, meta);
        // Brief delay to prevent tight error loops
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  })().catch(err => {
    if (!abort.signal.aborted) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[bridge-manager] ${adapter.channelType} loop crashed:`, err);
      const meta = state.adapterMeta.get(adapter.channelType) || { lastMessageAt: null, lastError: null };
      meta.lastError = errMsg;
      state.adapterMeta.set(adapter.channelType, meta);
    }
  });
}

/**
 * Handle a single inbound message.
 */
async function handleMessage(
  adapter: BaseChannelAdapter,
  msg: InboundMessage,
): Promise<void> {
  const { store } = getBridgeContext();

  // Update lastMessageAt for this adapter
  const adapterState = getState();
  const meta = adapterState.adapterMeta.get(adapter.channelType) || { lastMessageAt: null, lastError: null };
  meta.lastMessageAt = new Date().toISOString();
  adapterState.adapterMeta.set(adapter.channelType, meta);

  // Acknowledge the update offset after processing completes (or fails).
  // This ensures the adapter only advances its committed offset once the
  // message has been fully handled, preventing message loss on crash.
  const ack = () => {
    if (msg.updateId != null && adapter.acknowledgeUpdate) {
      adapter.acknowledgeUpdate(msg.updateId);
    }
  };

  // Handle callback queries (permission buttons)
  if (msg.callbackData) {
    if (msg.callbackData.startsWith('task:stop:')) {
      const sessionId = msg.callbackData.slice('task:stop:'.length);
      const taskAbort = getState().activeTasks.get(sessionId);
      if (taskAbort) {
        taskAbort.abort();
        getState().activeTasks.delete(sessionId);
      }
      await deliver(adapter, {
        address: msg.address,
        text: taskAbort ? 'Stopping current task. The session is preserved.' : 'No task is currently running. The session is preserved.',
        parseMode: 'plain',
        replyToMessageId: msg.callbackMessageId || msg.messageId,
      });
      ack();
      return;
    }
    const handled = broker.handlePermissionCallback(msg.callbackData, msg.address.chatId, msg.callbackMessageId);
    if (handled) {
      // Send confirmation
      const confirmMsg: OutboundMessage = {
        address: msg.address,
        text: 'Permission response recorded.',
        parseMode: 'plain',
      };
      await deliver(adapter, confirmMsg);
    }
    ack();
    return;
  }

  const rawText = msg.text.trim();
  let summaryPrompt = summaryPromptForCommand(rawText);
  const hasAttachments = msg.attachments && msg.attachments.length > 0;
  if (rawText) rememberInboundMessage(msg);

  if (summaryPrompt && adapter.channelType === 'feishu') {
    try {
      summaryPrompt = (await buildSummaryEvidencePrompt(adapter, msg, rawText)).prompt;
    } catch (err) {
      console.warn('[bridge-manager] Feishu summary evidence collection failed; using current session only:', formatBridgeError(err));
    }
  }

  if (isNaturalStop(rawText)) {
    const binding = router.resolve(msg.address);
    const taskAbort = getState().activeTasks.get(binding.codepilotSessionId);
    if (taskAbort) {
      taskAbort.abort();
      getState().activeTasks.delete(binding.codepilotSessionId);
    }
    await deliver(adapter, {
      address: msg.address,
      text: taskAbort ? 'Stopping current task. The session is preserved.' : 'No task is currently running. The session is preserved.',
      parseMode: 'plain',
      replyToMessageId: msg.messageId,
    });
    ack();
    return;
  }

  if (isAnnouncementRefresh(rawText)) {
    const profile = await syncFeishuAgentProfile(adapter, msg, true);
    if (profile) {
      const binding = router.resolve(msg.address);
      router.updateBinding(binding.id, {
        workingDirectory: profile.workspace,
        ...(profile.model !== 'default' ? { model: profile.model } : {}),
      });
      if (profile.model !== 'default') store.updateSessionModel(binding.codepilotSessionId, profile.model);
    }
    await deliver(adapter, {
      address: msg.address,
      text: profile ? 'Group announcement refreshed and the agent profile was updated.' : 'No group announcement profile is available for this chat.',
      parseMode: 'plain',
      replyToMessageId: msg.messageId,
    });
    ack();
    return;
  }

  // Handle attachment-only download failures — surface error to user instead of silently dropping
  if (!rawText && !hasAttachments) {
    const rawData = msg.raw as {
      imageDownloadFailed?: boolean;
      attachmentDownloadFailed?: boolean;
      failedCount?: number;
      failedLabel?: string;
      userVisibleError?: string;
    } | undefined;
    if (rawData?.userVisibleError) {
      await deliver(adapter, {
        address: msg.address,
        text: rawData.userVisibleError,
        parseMode: 'plain',
        replyToMessageId: msg.messageId,
      });
    } else if (rawData?.imageDownloadFailed || rawData?.attachmentDownloadFailed) {
      const failureLabel = rawData.failedLabel || (rawData.imageDownloadFailed ? 'image(s)' : 'attachment(s)');
      await deliver(adapter, {
        address: msg.address,
        text: `Failed to download ${rawData.failedCount ?? 1} ${failureLabel}. Please try sending again.`,
        parseMode: 'plain',
        replyToMessageId: msg.messageId,
      });
    }
    ack();
    return;
  }

  // ── Numeric shortcut for permission replies (feishu/qq/weixin only) ──
  // On mobile, typing `/perm allow <uuid>` is painful.
  // If the user sends "1", "2", or "3" and there is exactly one pending
  // permission for this chat, map it: 1→allow, 2→allow_session, 3→deny.
  //
  // Input normalization: mobile keyboards / IM clients may send fullwidth
  // digits (１２３), digits with zero-width joiners, or other Unicode
  // variants. NFKC normalization folds them all to ASCII 1/2/3.
  if (
    adapter.channelType === 'feishu'
    || adapter.channelType === 'qq'
    || adapter.channelType === 'weixin'
  ) {
    // eslint-disable-next-line no-control-regex
    const normalized = rawText.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (/^[123]$/.test(normalized)) {
      const pendingLinks = store.listPendingPermissionLinksByChat(msg.address.chatId);
      if (pendingLinks.length === 1) {
        const actionMap: Record<string, string> = { '1': 'allow', '2': 'allow_session', '3': 'deny' };
        const action = actionMap[normalized];
        const permId = pendingLinks[0].permissionRequestId;
        const callbackData = `perm:${action}:${permId}`;
        const handled = broker.handlePermissionCallback(callbackData, msg.address.chatId);
        const label = normalized === '1' ? 'Allow' : normalized === '2' ? 'Allow Session' : 'Deny';
        if (handled) {
          await deliver(adapter, {
            address: msg.address,
            text: `${label}: recorded.`,
            parseMode: 'plain',
            replyToMessageId: msg.messageId,
          });
        } else {
          await deliver(adapter, {
            address: msg.address,
            text: `Permission not found or already resolved.`,
            parseMode: 'plain',
            replyToMessageId: msg.messageId,
          });
        }
        ack();
        return;
      }
      if (pendingLinks.length > 1) {
        // Multiple pending permissions — numeric shortcut is ambiguous.
        await deliver(adapter, {
          address: msg.address,
          text: `Multiple pending permissions (${pendingLinks.length}). Please use the full command:\n/perm allow|allow_session|deny <id>`,
          parseMode: 'plain',
          replyToMessageId: msg.messageId,
        });
        ack();
        return;
      }
      // pendingLinks.length === 0: no pending permissions, fall through as normal message
    } else if (rawText !== normalized && /^[123]$/.test(rawText) === false) {
      // Log when normalization changed the text — helps diagnose encoding issues
      const codePoints = [...rawText].map(c => 'U+' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'));
      console.log(`[bridge-manager] Shortcut candidate raw codepoints: ${codePoints.join(' ')} → normalized: "${normalized}"`);
    }
  }

  // Check for IM commands (before sanitization — commands are validated individually)
  if (rawText.startsWith('/') && !summaryPrompt) {
    await handleCommand(adapter, msg, rawText);
    ack();
    return;
  }

  // Sanitize general message text before routing to conversation engine
  const { text, truncated } = sanitizeInput(summaryPrompt || rawText);
  if (truncated) {
    console.warn(`[bridge-manager] Input truncated from ${rawText.length} to ${text.length} chars for chat ${msg.address.chatId}`);
    store.insertAuditLog({
      channelType: adapter.channelType,
      chatId: msg.address.chatId,
      direction: 'inbound',
      messageId: msg.messageId,
      summary: `[TRUNCATED] Input truncated from ${rawText.length} chars`,
    });
  }

  if (!text && !hasAttachments) { ack(); return; }

  // Regular message — route to conversation engine
  const profile = await syncFeishuAgentProfile(adapter, msg);
  const binding = router.resolve(msg.address);
  if (profile) {
    router.updateBinding(binding.id, {
      workingDirectory: profile.workspace,
      ...(profile.model !== 'default' ? { model: profile.model } : {}),
    });
    binding.workingDirectory = profile.workspace;
    if (profile.model !== 'default') {
      binding.model = profile.model;
      store.updateSessionModel(binding.codepilotSessionId, profile.model);
    }
  }

  // Notify adapter that message processing is starting (e.g., typing indicator)
  try {
    adapter.onMessageStart?.(msg.address.chatId, binding.codepilotSessionId);
  } catch (err) {
    console.warn('[bridge-manager] Message start hook failed:', formatBridgeError(err));
  }

  // Create an AbortController so /stop can cancel this task externally
  const taskAbort = new AbortController();
  const state = getState();
  state.activeTasks.set(binding.codepilotSessionId, taskAbort);

  // ── Streaming preview setup ──────────────────────────────────
  let previewState: StreamingPreviewState | null = null;
  const caps = adapter.getPreviewCapabilities?.(msg.address.chatId) ?? null;
  if (caps?.supported) {
    previewState = {
      draftId: generateDraftId(),
      chatId: msg.address.chatId,
      lastSentText: '',
      lastSentAt: 0,
      degraded: false,
      throttleTimer: null,
      pendingText: '',
    };
  }

  const streamCfg = previewState ? getStreamConfig(adapter.channelType) : null;

  // Build the preview onPartialText callback (or undefined if preview not supported)
  const previewOnPartialText = (previewState && streamCfg) ? (fullText: string) => {
    const ps = previewState!;
    const cfg = streamCfg!;
    if (ps.degraded) return;

    // Truncate to maxChars + ellipsis
    ps.pendingText = fullText.length > cfg.maxChars
      ? fullText.slice(0, cfg.maxChars) + '...'
      : fullText;

    const delta = ps.pendingText.length - ps.lastSentText.length;
    const elapsed = Date.now() - ps.lastSentAt;

    if (delta < cfg.minDeltaChars && ps.lastSentAt > 0) {
      // Not enough new content — schedule trailing-edge timer if not already set
      if (!ps.throttleTimer) {
        ps.throttleTimer = setTimeout(() => {
          ps.throttleTimer = null;
          if (!ps.degraded) flushPreview(adapter, ps, cfg);
        }, cfg.intervalMs);
      }
      return;
    }

    if (elapsed < cfg.intervalMs && ps.lastSentAt > 0) {
      // Too soon — schedule trailing-edge timer to ensure latest text is sent
      if (!ps.throttleTimer) {
        ps.throttleTimer = setTimeout(() => {
          ps.throttleTimer = null;
          if (!ps.degraded) flushPreview(adapter, ps, cfg);
        }, cfg.intervalMs - elapsed);
      }
      return;
    }

    // Clear any pending trailing-edge timer and flush immediately
    if (ps.throttleTimer) {
      clearTimeout(ps.throttleTimer);
      ps.throttleTimer = null;
    }
    flushPreview(adapter, ps, cfg);
  } : undefined;

  // ── Streaming card setup (Feishu CardKit v2) ──────────────────
  // If the adapter supports streaming cards (e.g. Feishu), wire up
  // onStreamText, onToolEvent, and onStreamEnd callbacks.
  // These run in parallel with the existing preview system — Feishu
  // uses cards instead of message edit for streaming.
  const hasStreamingCards = typeof adapter.onStreamText === 'function';
  const toolCallTracker = new Map<string, ToolCallInfo>();

  const onStreamCardText = hasStreamingCards ? (fullText: string) => {
    try { adapter.onStreamText!(msg.address.chatId, fullText); } catch { /* non-critical */ }
  } : undefined;

  const onToolEvent = hasStreamingCards ? (toolId: string, toolName: string, status: 'running' | 'complete' | 'error') => {
    if (toolName) {
      toolCallTracker.set(toolId, { id: toolId, name: toolName, status });
    } else {
      // tool_result doesn't carry name — update existing entry's status
      const existing = toolCallTracker.get(toolId);
      if (existing) existing.status = status;
    }
    try {
      adapter.onToolEvent!(msg.address.chatId, Array.from(toolCallTracker.values()));
    } catch { /* non-critical */ }
  } : undefined;

  // Combined partial text callback: streaming preview + streaming cards
  const onPartialText = (previewOnPartialText || onStreamCardText) ? (fullText: string) => {
    if (previewOnPartialText) previewOnPartialText(fullText);
    if (onStreamCardText) onStreamCardText(fullText);
  } : undefined;

  try {
    // Pass permission callback so requests are forwarded to IM immediately
    // during streaming (the stream blocks until permission is resolved).
    // Use text or empty string for image-only messages (prompt is still required by streamClaude)
    const promptText = text || (hasAttachments ? 'Describe this image.' : '');

    const result = await engine.processMessage(binding, promptText, async (perm) => {
      await broker.forwardPermissionRequest(
        adapter,
        msg.address,
        perm.permissionRequestId,
        perm.toolName,
        perm.toolInput,
        binding.codepilotSessionId,
        perm.suggestions,
        msg.messageId,
      );
    }, taskAbort.signal, hasAttachments ? msg.attachments : undefined, onPartialText, onToolEvent,
    profile ? buildFeishuAgentContext(profile) : undefined);

    // Finalize streaming card if adapter supports it.
    // onStreamEnd awaits any in-flight card creation and returns true if a card
    // was actually finalized (meaning content is already visible to the user).
    let cardFinalized = false;
    if (hasStreamingCards && adapter.onStreamEnd) {
      try {
        const status = result.hasError ? 'error' : 'completed';
        cardFinalized = await adapter.onStreamEnd(
          msg.address.chatId,
          status,
          result.responseText,
          msg.address.sessionKey,
        );
      } catch (err) {
        console.warn('[bridge-manager] Card finalize failed:', err instanceof Error ? err.message : err);
      }
    }

    // Send response text — render via channel-appropriate format.
    // Skip if streaming card was finalized (content already in card).
    if (result.responseText) {
      if (!cardFinalized) {
        await deliverResponse(adapter, msg.address, result.responseText, binding.codepilotSessionId, msg.messageId);
      }
    } else if (result.hasError) {
      const errorResponse: OutboundMessage = {
        address: msg.address,
        text: `<b>Error:</b> ${escapeHtml(result.errorMessage)}`,
        parseMode: 'HTML',
        replyToMessageId: msg.messageId,
      };
      await deliver(adapter, errorResponse);
    }

    // Persist the actual SDK session ID for future resume.
    // Errors and interruptions preserve the existing SDK session. Only an
    // explicit /new command starts a handed-off session.
    if (binding.id) {
      try {
        const update = computeSdkSessionUpdate(result.sdkSessionId, result.hasError);
        if (update !== null) {
          store.updateSdkSessionId(binding.codepilotSessionId, update);
        }
      } catch { /* best effort */ }
    }
  } finally {
    // Clean up preview state
    if (previewState) {
      if (previewState.throttleTimer) {
        clearTimeout(previewState.throttleTimer);
        previewState.throttleTimer = null;
      }
      adapter.endPreview?.(msg.address.chatId, previewState.draftId);
    }

    // If task was aborted and streaming card is still active, finalize as interrupted
    if (hasStreamingCards && adapter.onStreamEnd && taskAbort.signal.aborted) {
      try {
        await adapter.onStreamEnd(msg.address.chatId, 'interrupted', '', msg.address.sessionKey);
      } catch { /* best effort */ }
    }

    state.activeTasks.delete(binding.codepilotSessionId);
    // Notify adapter that message processing ended
    try {
      adapter.onMessageEnd?.(msg.address.chatId);
    } catch (err) {
      console.warn('[bridge-manager] Message end hook failed:', formatBridgeError(err));
    }
    // Commit the offset only after full processing (success or failure)
    ack();
  }
}

/**
 * Handle IM slash commands.
 */
async function handleCommand(
  adapter: BaseChannelAdapter,
  msg: InboundMessage,
  text: string,
): Promise<void> {
  const { store } = getBridgeContext();

  // Extract command and args (handle /command@botname format)
  const parts = text.split(/\s+/);
  const command = parts[0].split('@')[0].toLowerCase();
  const args = parts.slice(1).join(' ').trim();

  // Run dangerous-input detection on the full command text
  const dangerCheck = isDangerousInput(text);
  if (dangerCheck.dangerous) {
    store.insertAuditLog({
      channelType: adapter.channelType,
      chatId: msg.address.chatId,
      direction: 'inbound',
      messageId: msg.messageId,
      summary: `[BLOCKED] Dangerous input detected: ${dangerCheck.reason}`,
    });
    console.warn(`[bridge-manager] Blocked dangerous command input from chat ${msg.address.chatId}: ${dangerCheck.reason}`);
    await deliver(adapter, {
      address: msg.address,
      text: `Command rejected: invalid input detected.`,
      parseMode: 'plain',
      replyToMessageId: msg.messageId,
    });
    return;
  }

  let response = '';

  switch (command) {
    case '/start':
      response = [
        '<b>Agent Harbor</b>',
        '',
        'Send any message to interact with Claude.',
        '',
        '<b>Commands:</b>',
        '/new [path] - Start new session',
        '/sum [requirement] - Summarize this thread for handoff',
        '/bind &lt;session_id&gt; - Bind to existing session',
        '/cwd /path - Change working directory',
        '/mode plan|code|ask - Change mode',
        '/status - Show current status',
        '/sessions - List recent sessions',
        '/stop - Stop current session',
        '/perm allow|allow_session|deny &lt;id&gt; - Respond to permission',
        '/help - Show this help',
      ].join('\n');
      break;

    case '/new': {
      // Abort any running task on the current session before creating a new one
      const oldBinding = router.resolve(msg.address);
      const st = getState();
      const oldTask = st.activeTasks.get(oldBinding.codepilotSessionId);
      if (oldTask) {
        oldTask.abort();
        st.activeTasks.delete(oldBinding.codepilotSessionId);
      }

      const profile = await syncFeishuAgentProfile(adapter, msg, true);
      let workDir: string | undefined;
      if (args) {
        const validated = validateWorkingDirectory(args);
        if (!validated) {
          response = 'Invalid path. Must be an absolute path without traversal sequences.';
          break;
        }
        workDir = validated;
      } else if (profile) {
        workDir = profile.workspace;
      }
      const recentChatMessages = getState().recentInboundByRoute.get(inboundRouteKey(msg)) || [];
      const handoff = collectNewSessionHandoff(oldBinding.codepilotSessionId, recentChatMessages, profile);
      const binding = router.createBinding(msg.address, workDir);
      store.addMessage(binding.codepilotSessionId, 'user', handoff.full);
      if (profile?.model && profile.model !== 'default') {
        router.updateBinding(binding.id, { model: profile.model });
        store.updateSessionModel(binding.codepilotSessionId, profile.model);
        binding.model = profile.model;
      }
      response = `New session created with same-chat handoff.\nSession: <code>${binding.codepilotSessionId.slice(0, 8)}...</code>\nCWD: <code>${escapeHtml(binding.workingDirectory || '~')}</code>\n\n${handoff.preview}`;
      break;
    }

    case '/bind': {
      if (!args) {
        response = 'Usage: /bind &lt;session_id&gt;';
        break;
      }
      if (!validateSessionId(args)) {
        response = 'Invalid session ID format. Expected a 32-64 character hex/UUID string.';
        break;
      }
      const binding = router.bindToSession(msg.address, args);
      if (binding) {
        response = `Bound to session <code>${args.slice(0, 8)}...</code>`;
      } else {
        response = 'Session not found.';
      }
      break;
    }

    case '/cwd': {
      if (!args) {
        response = 'Usage: /cwd /path/to/directory';
        break;
      }
      const validatedPath = validateWorkingDirectory(args);
      if (!validatedPath) {
        response = 'Invalid path. Must be an absolute path without traversal sequences or special characters.';
        break;
      }
      const binding = router.resolve(msg.address);
      router.updateBinding(binding.id, { workingDirectory: validatedPath });
      response = `Working directory set to <code>${escapeHtml(validatedPath)}</code>`;
      break;
    }

    case '/mode': {
      if (!validateMode(args)) {
        response = 'Usage: /mode plan|code|ask';
        break;
      }
      const binding = router.resolve(msg.address);
      router.updateBinding(binding.id, { mode: args });
      response = `Mode set to <b>${args}</b>`;
      break;
    }

    case '/status': {
      const binding = router.resolve(msg.address);
      response = [
        '<b>Bridge Status</b>',
        '',
        `Session: <code>${binding.codepilotSessionId.slice(0, 8)}...</code>`,
        `CWD: <code>${escapeHtml(binding.workingDirectory || '~')}</code>`,
        `Mode: <b>${binding.mode}</b>`,
        `Model: <code>${binding.model || 'default'}</code>`,
      ].join('\n');
      break;
    }

    case '/sessions': {
      const bindings = router.listBindings(adapter.channelType);
      if (bindings.length === 0) {
        response = 'No sessions found.';
      } else {
        const lines = ['<b>Sessions:</b>', ''];
        for (const b of bindings.slice(0, 10)) {
          const active = b.active ? 'active' : 'inactive';
          lines.push(`<code>${b.codepilotSessionId.slice(0, 8)}...</code> [${active}] ${escapeHtml(b.workingDirectory || '~')}`);
        }
        response = lines.join('\n');
      }
      break;
    }

    case '/stop': {
      const binding = router.resolve(msg.address);
      const st = getState();
      const taskAbort = st.activeTasks.get(binding.codepilotSessionId);
      if (taskAbort) {
        taskAbort.abort();
        st.activeTasks.delete(binding.codepilotSessionId);
        response = 'Stopping current task...';
      } else {
        response = 'No task is currently running.';
      }
      break;
    }

    case '/perm': {
      // Text-based permission approval fallback (for channels without inline buttons)
      // Usage: /perm allow <id> | /perm allow_session <id> | /perm deny <id>
      const permParts = args.split(/\s+/);
      const permAction = permParts[0];
      const permId = permParts.slice(1).join(' ');
      if (!permAction || !permId || !['allow', 'allow_session', 'deny'].includes(permAction)) {
        response = 'Usage: /perm allow|allow_session|deny &lt;permission_id&gt;';
        break;
      }
      const callbackData = `perm:${permAction}:${permId}`;
      const handled = broker.handlePermissionCallback(callbackData, msg.address.chatId);
      if (handled) {
        response = `Permission ${permAction}: recorded.`;
      } else {
        response = `Permission not found or already resolved.`;
      }
      break;
    }

    case '/help':
      response = [
        '<b>Agent Harbor Commands</b>',
        '',
        '/new [path] - Start new session',
        '/sum [requirement] - Summarize this thread for handoff',
        '/bind &lt;session_id&gt; - Bind to existing session',
        '/cwd /path - Change working directory',
        '/mode plan|code|ask - Change mode',
        '/status - Show current status',
        '/sessions - List recent sessions',
        '/stop - Stop current session',
        '/perm allow|allow_session|deny &lt;id&gt; - Respond to permission request',
        '1/2/3 - Quick permission reply (Feishu/QQ/WeChat, single pending)',
        '/help - Show this help',
      ].join('\n');
      break;

    default:
      response = `Unknown command: ${escapeHtml(command)}\nType /help for available commands.`;
  }

  if (response) {
    await deliver(adapter, {
      address: msg.address,
      text: response,
      parseMode: 'HTML',
      replyToMessageId: msg.messageId,
    });
  }
}

// ── SDK Session Update Logic ─────────────────────────────────

/**
 * Compute the sdkSessionId value to persist after a conversation result.
 * Returns the new value to write, or null if no update is needed.
 *
 * Rules:
 * - If result has sdkSessionId AND no error → save the new ID
 * - Errors, timeouts, and manual stops → preserve the existing ID
 * - Otherwise → no update needed
 */
export function computeSdkSessionUpdate(
  sdkSessionId: string | null | undefined,
  hasError: boolean,
): string | null {
  if (sdkSessionId && !hasError) {
    return sdkSessionId;
  }
  return null;
}

// ── Test-only export ─────────────────────────────────────────
// Exposed so integration tests can exercise handleMessage directly
// without wiring up the full adapter loop.
/** @internal */
export const _testOnly = {
  handleMessage,
  collectNewSessionHandoff,
  summaryPromptForCommand,
  cleanSummaryHistory,
  buildSummaryEvidencePrompt,
  getFeishuThreadId,
  getRealImChatId,
  formatBridgeError,
  isImmediateControlMessage,
  commandLockKey,
};
