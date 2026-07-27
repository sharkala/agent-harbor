import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FeishuAdapter } from '@agent-harbor/core/src/lib/bridge/adapters/feishu-adapter.js';

describe('Feishu CardKit v1 streaming', () => {
  it('creates a v1 streaming card with a session stop button', async () => {
    let createdCard: any;
    const adapter = new FeishuAdapter() as any;
    adapter.restClient = {
      cardkit: {
        v1: {
          card: {
            create: async (request: any) => {
              createdCard = JSON.parse(request.data.data);
              return { data: { card_id: 'card-1' } };
            },
          },
        },
      },
      im: {
        message: {
          reply: async () => ({ data: { message_id: 'message-1' } }),
          create: async () => ({ data: { message_id: 'message-1' } }),
        },
      },
    };

    const ok = await adapter._doCreateStreamingCard('chat-1', 'incoming-1', 'session-1');
    assert.equal(ok, true);
    const button = createdCard.body.elements
      .flatMap((element: any) => element.columns || [])
      .flatMap((column: any) => column.elements || [])
      .find((element: any) => element.tag === 'button');
    assert.equal(button.value.callback_data, 'task:stop:session-1');
    assert.equal(adapter.activeCards.get('chat-1').sessionId, 'session-1');
  });

  it('marks streaming as degraded and emits bounded static previews', async () => {
    const adapter = new FeishuAdapter() as any;
    const sent: string[] = [];
    adapter.restClient = {};
    adapter.sendAsCardKit1Static = async (_chatId: string, text: string) => {
      sent.push(text);
      return { ok: true, messageId: 'message-1' };
    };
    adapter.markStreamingDegraded('chat-1');
    adapter.sendStreamingFallbackPreview('chat-1', 'x'.repeat(2_000));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(adapter.degradedStreamingChats.has('chat-1'), true);
    assert.equal(sent.length, 2);
    assert.ok(sent[1].length <= 1_803);
  });
});
