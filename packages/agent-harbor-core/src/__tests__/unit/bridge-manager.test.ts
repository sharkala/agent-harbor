/**
 * Unit tests for bridge-manager.
 *
 * Tests cover:
 * - Session lock concurrency: same-session serialization
 * - Session lock concurrency: different-session parallelism
 * - Bridge start/stop lifecycle
 * - Auto-start idempotency
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initBridgeContext } from '../../lib/bridge/context';
import type { BridgeStore, LifecycleHooks } from '../../lib/bridge/host';
import type { BaseChannelAdapter } from '../../lib/bridge/channel-adapter';

// ── Test the session lock mechanism directly ────────────────
// We test the processWithSessionLock pattern by extracting its logic.

function createSessionLocks() {
  const locks = new Map<string, Promise<void>>();

  function processWithSessionLock(sessionId: string, fn: () => Promise<void>): Promise<void> {
    const prev = locks.get(sessionId) || Promise.resolve();
    const current = prev.then(fn, fn);
    locks.set(sessionId, current);
    // Suppress unhandled rejection on the cleanup chain — callers handle the error on `current` directly
    current.finally(() => {
      if (locks.get(sessionId) === current) {
        locks.delete(sessionId);
      }
    }).catch(() => {});
    return current;
  }

  return { locks, processWithSessionLock };
}

describe('bridge-manager session locks', () => {
  it('serializes same-session operations', async () => {
    const { processWithSessionLock } = createSessionLocks();
    const order: number[] = [];

    const p1 = processWithSessionLock('session-1', async () => {
      await new Promise(r => setTimeout(r, 50));
      order.push(1);
    });

    const p2 = processWithSessionLock('session-1', async () => {
      order.push(2);
    });

    await Promise.all([p1, p2]);
    assert.deepStrictEqual(order, [1, 2], 'Same-session operations should be serialized');
  });

  it('allows different-session operations to run concurrently', async () => {
    const { processWithSessionLock } = createSessionLocks();
    const started: string[] = [];
    const completed: string[] = [];

    const p1 = processWithSessionLock('session-A', async () => {
      started.push('A');
      await new Promise(r => setTimeout(r, 50));
      completed.push('A');
    });

    const p2 = processWithSessionLock('session-B', async () => {
      started.push('B');
      await new Promise(r => setTimeout(r, 10));
      completed.push('B');
    });

    await Promise.all([p1, p2]);
    // Both should start before either completes (concurrent)
    assert.equal(started.length, 2);
    // B should complete first since it has shorter delay
    assert.equal(completed[0], 'B');
    assert.equal(completed[1], 'A');
  });

  it('continues after errors in locked operations', async () => {
    const { processWithSessionLock } = createSessionLocks();
    const order: number[] = [];

    const p1 = processWithSessionLock('session-1', async () => {
      order.push(1);
      throw new Error('test error');
    });

    const p2 = processWithSessionLock('session-1', async () => {
      order.push(2);
    });

    await p1.catch(() => {});
    await p2;
    assert.deepStrictEqual(order, [1, 2], 'Should continue after error');
  });

  it('cleans up completed locks', async () => {
    const { locks, processWithSessionLock } = createSessionLocks();

    await processWithSessionLock('session-1', async () => {});

    // Allow microtask to complete for finally() cleanup
    await new Promise(r => setTimeout(r, 0));
    assert.equal(locks.size, 0, 'Lock should be cleaned up after completion');
  });
});

describe('slash command dispatch', () => {
  const adapter = { channelType: 'feishu' } as unknown as BaseChannelAdapter;
  const message = (text: string, chatId = 'chat-1', sessionKey?: string) => ({
    messageId: 'message-1',
    address: { channelType: 'feishu', chatId, sessionKey },
    text,
    timestamp: Date.now(),
  });

  it('keeps permission and stop controls on the immediate path', async () => {
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    assert.equal(_testOnly.isImmediateControlMessage(adapter, message('/perm allow request-1')), true);
    assert.equal(_testOnly.isImmediateControlMessage(adapter, message('/stop')), true);
    assert.equal(_testOnly.isImmediateControlMessage(adapter, message('停止任务')), true);
  });

  it('treats potentially slow slash commands as asynchronous work', async () => {
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    assert.equal(_testOnly.isImmediateControlMessage(adapter, message('/new')), false);
    assert.equal(_testOnly.isImmediateControlMessage(adapter, message('/sum')), false);
    assert.equal(_testOnly.isImmediateControlMessage(adapter, message('/status')), false);
  });

  it('serializes commands by scoped chat while isolating other chats', async () => {
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    assert.equal(_testOnly.commandLockKey(message('/new', 'chat-1')), 'command:chat-1');
    assert.equal(_testOnly.commandLockKey(message('/sum', 'chat-1')), 'command:chat-1');
    assert.equal(_testOnly.commandLockKey(message('/sum', 'chat-2')), 'command:chat-2');
    assert.equal(
      _testOnly.commandLockKey(message('/sum', 'chat-1', 'chat-1:thread:topic-1')),
      'command:chat-1:thread:topic-1',
    );
  });
});

// ── Lifecycle tests ─────────────────────────────────────────

describe('bridge-manager lifecycle', () => {
  beforeEach(() => {
    // Clear bridge manager state
    delete (globalThis as Record<string, unknown>)['__bridge_manager__'];
    delete (globalThis as Record<string, unknown>)['__bridge_context__'];
  });

  it('getStatus returns not running when bridge has not started', async () => {
    const store = createMinimalStore({ remote_bridge_enabled: 'false' });
    initBridgeContext({
      store,
      llm: { streamChat: () => new ReadableStream() },
      permissions: { resolvePendingPermission: () => false },
      lifecycle: {},
    });

    // Import dynamically to get fresh module state
    const { getStatus } = await import('../../lib/bridge/bridge-manager');
    const status = getStatus();
    assert.equal(status.running, false);
    assert.equal(status.adapters.length, 0);
  });
});

describe('bridge session handoff safety', () => {
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)['__bridge_manager__'];
    delete (globalThis as Record<string, unknown>)['__bridge_context__'];
  });

  it('filters /new, bounds the handoff, and escapes the preview', async () => {
    const store = createMinimalStore();
    store.getMessages = () => ({
      messages: [
        { role: 'user', content: 'local <context>' },
      ],
    });
    initBridgeContext({
      store,
      llm: { streamChat: () => new ReadableStream() },
      permissions: { resolvePendingPermission: () => false },
      lifecycle: {},
    });
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    const result = _testOnly.collectNewSessionHandoff(
      'old',
      ['same chat <message>', '/new /tmp/project'],
      null,
    );
    assert.ok(result.full.includes('same chat <message>'));
    assert.ok(!result.full.includes('/new /tmp/project'));
    assert.ok(result.full.length <= 24_000);
    assert.ok(result.preview.includes('local &lt;context&gt;'));
    assert.ok(result.preview.includes('same chat &lt;message&gt;'));
  });

  it('removes tool noise and image markdown from the visible handoff preview', async () => {
    const store = createMinimalStore();
    store.getMessages = () => ({
      messages: [{ role: 'assistant', content: 'Useful result\n\n✅ Tools: Bash x 2\n![large](local.png)' }],
    });
    initBridgeContext({
      store,
      llm: { streamChat: () => new ReadableStream() },
      permissions: { resolvePendingPermission: () => false },
      lifecycle: {},
    });
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    const result = _testOnly.collectNewSessionHandoff('old', ['Current task'], null);
    assert.match(result.preview, /Useful result/);
    assert.doesNotMatch(result.preview, /Tools:|local\.png/);
    assert.match(result.preview, /完整交接已保存/);
  });

  it('prefers the real platform chat id over a scoped route', async () => {
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    const chatId = _testOnly.getRealImChatId({
      messageId: 'm1',
      address: { channelType: 'feishu', chatId: 'fallback', sessionKey: 'fallback:thread:t1' },
      text: 'hello',
      timestamp: Date.now(),
      raw: { message: { chat_id: 'real-chat' } },
    });
    assert.equal(chatId, 'real-chat');
  });
});

describe('/sum command', () => {
  it('creates a handoff prompt without creating a new session', async () => {
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    const prompt = _testOnly.summaryPromptForCommand('/sum');
    assert.ok(prompt);
    assert.match(prompt, /交接总结/);
    assert.match(prompt, /不要创建新 Thread/);
    assert.match(prompt, /静默忽略闲聊/);
  });

  it('accepts an optional requirement and ignores unrelated commands', async () => {
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    assert.match(_testOnly.summaryPromptForCommand('/summary 保留文件路径') || '', /保留文件路径/);
    assert.equal(_testOnly.summaryPromptForCommand('/new'), null);
  });

  it('filters low-information, duplicate, command, and status messages', async () => {
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    const cleaned = _testOnly.cleanSummaryHistory([
      { content: '好的' },
      { content: '/sum' },
      { content: '✅ Completed · 2s' },
      { content: '决定：使用新的发布流程' },
      { content: '决定：使用新的发布流程' },
    ]);
    assert.deepEqual(cleaned, ['决定：使用新的发布流程']);
  });

  it('uses live Lark CLI announcement and history as Feishu summary evidence', async () => {
    delete (globalThis as Record<string, unknown>)['__bridge_manager__'];
    delete (globalThis as Record<string, unknown>)['__bridge_context__'];
    const temp = mkdtempSync(join(tmpdir(), 'agent-harbor-lark-summary-'));
    const cli = join(temp, 'lark-cli-mock');
    writeFileSync(cli, `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
let data;
if (args.includes('/announcement')) data = { data: { content: '工作区：/tmp/project\\n群职责：维护发布流程' } };
else if (args.includes('chats get')) data = { data: { name: '发布群', description: '发布协作' } };
else data = { data: { messages: [
  { content: JSON.stringify({ text: '好的' }), create_time: '1785000000000' },
  { content: JSON.stringify({ text: '确认：下一步发布版本' }), create_time: '1785000060000' }
] } };
process.stdout.write(JSON.stringify(data));
`);
    chmodSync(cli, 0o755);
    const previousCli = process.env.AGENT_HARBOR_LARK_CLI_PATH;
    process.env.AGENT_HARBOR_LARK_CLI_PATH = cli;
    try {
      const store = createMinimalStore();
      const session = { id: 'session-1', working_directory: '/tmp/project', model: '' };
      const binding = {
        id: 'binding-1', channelType: 'feishu', chatId: 'chat-1', codepilotSessionId: session.id,
        sdkSessionId: '', workingDirectory: '/tmp/project', model: '', mode: 'code', active: true,
        createdAt: '', updatedAt: '',
      } as any;
      store.getChannelBinding = () => binding;
      store.getSession = () => session;
      store.getMessages = () => ({ messages: [{ role: 'user', content: '当前任务：准备发布' }] });
      initBridgeContext({
        store,
        llm: { streamChat: () => new ReadableStream() },
        permissions: { resolvePendingPermission: () => false },
        lifecycle: {},
      });
      const adapter = { channelType: 'feishu' } as unknown as BaseChannelAdapter;
      const { _testOnly } = await import('../../lib/bridge/bridge-manager');
      const result = await _testOnly.buildSummaryEvidencePrompt(adapter, {
        messageId: 'm1',
        address: { channelType: 'feishu', chatId: 'chat-1' },
        text: '/sum',
        timestamp: Date.now(),
        raw: { message: { chat_id: 'chat-1' } },
      }, '/sum');
      assert.equal(result.announcementStatus, 'lark-cli-live');
      assert.equal(result.historyStatus, 'lark-cli-live');
      assert.equal(result.rawHistoryCount, 2);
      assert.equal(result.effectiveHistoryCount, 1);
      assert.match(result.prompt, /发布群/);
      assert.match(result.prompt, /维护发布流程/);
      assert.match(result.prompt, /确认：下一步发布版本/);
      assert.match(result.prompt, /本次取数情况/);
    } finally {
      if (previousCli === undefined) delete process.env.AGENT_HARBOR_LARK_CLI_PATH;
      else process.env.AGENT_HARBOR_LARK_CLI_PATH = previousCli;
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('Codex SDK thread reset marker', () => {
  it('suppresses one stale SDK thread id', async () => {
    const { sdkSessionIdForRun } = await import('../../lib/bridge/conversation-engine');
    const binding = {
      sdkSessionId: 'stale-thread',
      resetSdkSessionOnNextRun: true,
    } as any;
    assert.equal(sdkSessionIdForRun(binding), undefined);
    binding.resetSdkSessionOnNextRun = false;
    assert.equal(sdkSessionIdForRun(binding), 'stale-thread');
  });
});

describe('best-effort IM lifecycle hooks', () => {
  it('continues when profile sync and message hooks fail', async () => {
    delete (globalThis as Record<string, unknown>)['__bridge_manager__'];
    delete (globalThis as Record<string, unknown>)['__bridge_context__'];
    const store = createMinimalStore();
    const session = { id: 'session-1', working_directory: '', model: '' };
    const binding = {
      id: 'binding-1', channelType: 'feishu', chatId: 'chat-1', codepilotSessionId: session.id,
      sdkSessionId: '', workingDirectory: '', model: '', mode: 'code', active: true,
      createdAt: '', updatedAt: '',
    } as any;
    store.getChannelBinding = () => binding;
    store.getSession = () => session;
    initBridgeContext({
      store,
      llm: { streamChat: () => new ReadableStream({ start(controller) { controller.close(); } }) },
      permissions: { resolvePendingPermission: () => false },
      lifecycle: {},
    });
    let starts = 0;
    let ends = 0;
    const adapter = {
      channelType: 'feishu',
      getChatAnnouncement: async () => { throw new Error('announcement unavailable'); },
      onMessageStart: () => { starts += 1; throw new Error('start unavailable'); },
      onMessageEnd: () => { ends += 1; throw new Error('end unavailable'); },
      send: async () => ({ ok: true }),
    } as unknown as BaseChannelAdapter;
    const { _testOnly } = await import('../../lib/bridge/bridge-manager');
    await _testOnly.handleMessage(adapter, {
      messageId: 'm1',
      address: { channelType: 'feishu', chatId: 'chat-1' },
      text: 'continue',
      timestamp: Date.now(),
    });
    assert.equal(starts, 1);
    assert.equal(ends, 1);
  });
});

function createMinimalStore(settings: Record<string, string> = {}): BridgeStore {
  return {
    getSetting: (key: string) => settings[key] ?? null,
    getChannelBinding: () => null,
    upsertChannelBinding: () => ({} as any),
    updateChannelBinding: () => {},
    listChannelBindings: () => [],
    getSession: () => null,
    createSession: () => ({ id: '1', working_directory: '', model: '' }),
    updateSessionProviderId: () => {},
    addMessage: () => {},
    getMessages: () => ({ messages: [] }),
    acquireSessionLock: () => true,
    renewSessionLock: () => {},
    releaseSessionLock: () => {},
    setSessionRuntimeStatus: () => {},
    updateSdkSessionId: () => {},
    updateSessionModel: () => {},
    syncSdkTasks: () => {},
    getProvider: () => undefined,
    getDefaultProviderId: () => null,
    insertAuditLog: () => {},
    checkDedup: () => false,
    insertDedup: () => {},
    cleanupExpiredDedup: () => {},
    insertOutboundRef: () => {},
    insertPermissionLink: () => {},
    getPermissionLink: () => null,
    markPermissionLinkResolved: () => false,
    listPendingPermissionLinksByChat: () => [],
    getChannelOffset: () => '0',
    setChannelOffset: () => {},
  };
}
