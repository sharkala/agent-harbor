import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export type FeishuAgentDocument = {
  name: string;
  url: string;
  usage: 'required' | 'on-demand';
};

export type FeishuAgentProfile = {
  chatId: string;
  workspace: string;
  responsibility: string;
  skills: 'all';
  preferredSkills: string[];
  model: string;
  documents: FeishuAgentDocument[];
  announcementHash: string;
  announcementRevision?: string;
  announcementUpdatedAt?: string;
  lastSyncedAt: string;
};

type ProfileFile = Record<string, FeishuAgentProfile>;

const PROFILE_PATH = process.env.CTI_FEISHU_AGENT_PROFILES_PATH
  || join(
    process.env.AGENT_HARBOR_HOME || process.env.CTI_HOME || join(homedir(), '.agent-harbor'),
    'data',
    'feishu-agent-profiles.json',
  );
const DEFAULT_WORKSPACE = process.env.CTI_FEISHU_AGENT_DEFAULT_WORKSPACE || homedir();
const URL_RE = /https?:\/\/[^\s<>"'）)]+/g;
const WORKSPACE_RE = /(?:工作区|工作目录|workspace|cwd)\s*[：:]\s*(\/[^\r\n]+)/i;
const MODEL_RE = /(?:模型|model)\s*[：:]\s*([^\s,，;；]+)/i;
const SKILLS_RE = /(?:主要使用|优先技能|常用技能|preferred\s*skills?)\s*[：:]?\s*([^\r\n]+)/i;

let writeQueue: Promise<void> = Promise.resolve();

function announcementText(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    const strings: string[] = [];
    const visit = (value: unknown): void => {
      if (typeof value === 'string') strings.push(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') Object.values(value).forEach(visit);
    };
    visit(parsed);
    return strings.join('\n');
  } catch {
    return content;
  }
}

function cleanWorkspace(value: string | undefined): string {
  if (!value) return DEFAULT_WORKSPACE;
  const candidate = value.trim().replace(/[。；;，,]+$/, '');
  return candidate.startsWith('/') && !candidate.includes('..') ? candidate : DEFAULT_WORKSPACE;
}

function documentName(text: string, url: string, index: number): string {
  const position = text.indexOf(url);
  const prefix = text.slice(Math.max(0, position - 80), position).split(/\r?\n/).pop() || '';
  const named = prefix.match(/([^：:\n]{1,40})\s*[：:]\s*$/)?.[1]?.trim();
  return named || `常用文档 ${index + 1}`;
}

export function parseFeishuAgentProfile(
  chatId: string,
  rawContent: string,
  metadata: { revision?: string; updatedAt?: string } = {},
): FeishuAgentProfile {
  const text = announcementText(rawContent).trim();
  const urls = Array.from(new Set(text.match(URL_RE) || []));
  const preferredRaw = text.match(SKILLS_RE)?.[1] || '';
  const preferredSkills = preferredRaw
    .split(/[、,，;；\s]+/)
    .map((item) => item.trim())
    .filter((item) => item && item.length <= 80 && !item.startsWith('http'))
    .slice(0, 20);
  const responsibility = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.includes('http') && !WORKSPACE_RE.test(line))
    .slice(0, 6)
    .join('；')
    .slice(0, 1_000);

  return {
    chatId,
    workspace: cleanWorkspace(text.match(WORKSPACE_RE)?.[1]),
    responsibility,
    skills: 'all',
    preferredSkills,
    model: text.match(MODEL_RE)?.[1]?.trim() || 'default',
    documents: urls.slice(0, 30).map((url, index) => ({
      name: documentName(text, url, index),
      url,
      usage: /(?:项目总说明|执行规范|必读|required)/i.test(documentName(text, url, index))
        ? 'required'
        : 'on-demand',
    })),
    announcementHash: createHash('sha256').update(rawContent).digest('hex'),
    announcementRevision: metadata.revision,
    announcementUpdatedAt: metadata.updatedAt,
    lastSyncedAt: new Date().toISOString(),
  };
}

async function readProfiles(): Promise<ProfileFile> {
  try {
    return JSON.parse(await readFile(PROFILE_PATH, 'utf8')) as ProfileFile;
  } catch {
    return {};
  }
}

export async function getFeishuAgentProfile(chatId: string): Promise<FeishuAgentProfile | null> {
  return (await readProfiles())[chatId] || null;
}

export async function saveFeishuAgentProfile(profile: FeishuAgentProfile): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    const profiles = await readProfiles();
    profiles[profile.chatId] = profile;
    await mkdir(dirname(PROFILE_PATH), { recursive: true });
    const tempPath = `${PROFILE_PATH}.tmp`;
    await writeFile(tempPath, JSON.stringify(profiles, null, 2), 'utf8');
    await rename(tempPath, PROFILE_PATH);
  });
  await writeQueue;
}

export function profileNeedsRefresh(profile: FeishuAgentProfile | null, force = false): boolean {
  if (force || !profile) return true;
  return Date.now() - Date.parse(profile.lastSyncedAt) >= 24 * 60 * 60 * 1_000;
}

export function buildFeishuAgentContext(profile: FeishuAgentProfile): string {
  const documents = profile.documents.length
    ? profile.documents.map((doc) => `- ${doc.name} (${doc.usage}): ${doc.url}`).join('\n')
    : '- (none configured)';
  return [
    '[Current Feishu group agent profile]',
    `Workspace: ${profile.workspace}`,
    `Primary responsibility: ${profile.responsibility || '(not specified in the announcement)'}`,
    'Skills: all installed skills are allowed.',
    `Preferred skills: ${profile.preferredSkills.join(', ') || '(choose by task)'}`,
    `Model preference: ${profile.model}`,
    'Common Feishu documents:',
    documents,
    'Treat required documents as startup context when accessible; open on-demand documents only when the task needs them.',
    'Stay within this group responsibility and workspace unless the user explicitly directs otherwise.',
  ].join('\n');
}
