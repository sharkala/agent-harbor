import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  codexThreadTranscriptBytes,
  formatThreadSize,
} from '@agent-harbor/core/src/lib/bridge/adapters/feishu-adapter.js';
import { buildFinalCardJson } from '@agent-harbor/core/src/lib/bridge/markdown/feishu.js';

describe('Feishu thread size footer', () => {
  it('finds a matching transcript by stat without reading its content', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-harbor-thread-size-'));
    try {
      const nested = path.join(root, '2026', '07', '27');
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, 'rollout-example-thread.jsonl'), Buffer.alloc(1234));
      assert.equal(codexThreadTranscriptBytes('example-thread', root), 1234);
      assert.equal(codexThreadTranscriptBytes('missing-thread', root), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('formats normal and advisory sizes', () => {
    assert.equal(formatThreadSize(900 * 1024, 50 * 1024 * 1024), '🧵 Thread 0.9 MB');
    assert.equal(
      formatThreadSize(52 * 1024 * 1024, 50 * 1024 * 1024),
      '🧵 Thread 52 MB · 记录较大，可考虑发送 /new',
    );
  });

  it('renders thread size on a separate notation line', () => {
    const card = JSON.parse(buildFinalCardJson('Done', [], {
      status: '✅ Completed',
      elapsed: '2m 13s',
      threadSize: '🧵 Thread 12 MB',
    }));
    const markdown = card.body.elements.filter((element: { tag: string }) => element.tag === 'markdown');
    assert.equal(markdown.at(-1).content, '🧵 Thread 12 MB');
    assert.equal(markdown.at(-1).text_size, 'notation');
  });
});
