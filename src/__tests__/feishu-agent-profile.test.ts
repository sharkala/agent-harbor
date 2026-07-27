import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import {
  buildFeishuAgentContext,
  parseFeishuAgentProfile,
  profileNeedsRefresh,
} from '../../node_modules/@agent-harbor/core/src/lib/bridge/feishu-agent-profile.js';

describe('Feishu agent profile', () => {
  it('extracts workspace, responsibility, skills, model, and document links', () => {
    const profile = parseFeishuAgentProfile('oc_test', [
      'This group owns product documentation and release notes.',
      'Workspace: /tmp/example-project',
      '项目总说明：https://example.feishu.cn/wiki/abc',
      '选题库：https://example.feishu.cn/base/def',
      'Preferred skills: docs、release-notes',
      '模型：gpt-test',
    ].join('\n'), { revision: '7' });

    assert.equal(profile.workspace, '/tmp/example-project');
    assert.match(profile.responsibility, /product documentation/);
    assert.deepEqual(profile.preferredSkills, ['docs', 'release-notes']);
    assert.equal(profile.model, 'gpt-test');
    assert.equal(profile.documents.length, 2);
    assert.equal(profile.documents[0].name, '项目总说明');
    assert.equal(profile.documents[0].usage, 'required');
    assert.equal(profile.documents[1].usage, 'on-demand');
    assert.equal(profile.announcementRevision, '7');
  });

  it('uses the safe default workspace and does not include announcement text in context metadata', () => {
    const profile = parseFeishuAgentProfile('oc_test', '本群负责日常协作。');
    assert.equal(profile.workspace, homedir());
    assert.equal(profile.skills, 'all');
    assert.equal('announcementContent' in profile, false);
    assert.match(buildFeishuAgentContext(profile), new RegExp(`Workspace: ${homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  it('refreshes missing profiles, forced profiles, and profiles older than one day', () => {
    const fresh = parseFeishuAgentProfile('oc_test', '测试');
    assert.equal(profileNeedsRefresh(null), true);
    assert.equal(profileNeedsRefresh(fresh), false);
    assert.equal(profileNeedsRefresh(fresh, true), true);
    fresh.lastSyncedAt = new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString();
    assert.equal(profileNeedsRefresh(fresh), true);
  });
});
