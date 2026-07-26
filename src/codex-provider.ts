/**
 * Codex Provider — LLMProvider implementation backed by @openai/codex-sdk.
 *
 * Maps Codex SDK thread events to the SSE stream format consumed by
 * the bridge conversation engine, making Codex a drop-in alternative
 * to the Claude Code SDK backend.
 *
 * Requires `@openai/codex-sdk` to be installed (optionalDependency).
 * The provider lazily imports the SDK at first use and throws a clear
 * error if it is not available.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LLMProvider, StreamChatParams } from 'claude-to-im/src/lib/bridge/host.js';
import type { PendingPermissions } from './permission-gateway.js';
import { sseEvent } from './sse-utils.js';

/** MIME → file extension for temp image files. */
const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const BRIDGE_CHILD_GUARD_PROMPT = [
  'Bridge runtime safety rule:',
  '- This Codex thread is running as a child of Agent Harbor.',
  '- Never stop, restart, kickstart, bootout, unload, or otherwise terminate the bridge service from this thread.',
  '- Do not run launchctl or daemon stop/restart commands for the bridge from this child thread.',
  '- If bridge changes need a restart, report that a local Codex desktop/terminal session must restart it after the current Feishu response is complete.',
  '- Keep project searches scoped to the task\'s named project directory. Do not scan ~/.codex/sessions, ~/.claude-to-im, or unrelated projects unless the user explicitly requests bridge/session diagnosis.',
  '- Check file size before reading large files; narrow or summarize files over 2 MB, and inspect thumbnails instead of repeatedly loading full-resolution images when possible.',
  '- Return normal results through this bridge response. Do not use lark-cli to send to another chat unless the user explicitly requests cross-chat delivery and the destination chat is verified.',
].join('\n');

function withBridgeChildGuard(prompt: string): string {
  return `${BRIDGE_CHILD_GUARD_PROMPT}\n\nUser request:\n${prompt}`;
}

// All SDK types kept as `any` because @openai/codex-sdk is optional.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CodexModule = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CodexInstance = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ThreadInstance = any;

/**
 * Map bridge permission modes to Codex approval policies.
 * - 'acceptEdits' (code mode) → 'on-failure' (auto-approve most things)
 * - 'plan' → 'on-request' (ask before executing)
 * - 'default' (ask mode) → 'on-request'
 */
function toApprovalPolicy(permissionMode?: string): string {
  switch (permissionMode) {
    case 'acceptEdits': return 'on-failure';
    case 'plan': return 'on-request';
    case 'default': return 'on-request';
    default: return 'on-request';
  }
}

/** Whether to forward bridge model to Codex CLI. Default: false (use Codex current/default model). */
function shouldPassModelToCodex(): boolean {
  return process.env.CTI_CODEX_PASS_MODEL === 'true';
}

/** Allow Codex to run outside a trusted Git repository when explicitly enabled. */
function shouldSkipGitRepoCheck(): boolean {
  return process.env.CTI_CODEX_SKIP_GIT_REPO_CHECK === 'true';
}

/** Optional Codex sandbox override: read-only | workspace-write | danger-full-access. */
function getCodexSandboxMode(): string | undefined {
  return process.env.CTI_CODEX_SANDBOX_MODE || undefined;
}

/** Optional Codex network access override for workspace-write/danger-full-access runs. */
function getCodexNetworkAccessEnabled(): boolean | undefined {
  const value = process.env.CTI_CODEX_NETWORK_ACCESS;
  if (value === undefined || value === '') return undefined;
  return value === 'true' || value === '1' || value === 'enabled';
}

function getPositiveEnvNumber(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getCodexIdleTimeoutMs(): number {
  return getPositiveEnvNumber('CTI_CODEX_IDLE_TIMEOUT_MS', 15 * 60 * 1000);
}

function getCodexTurnTimeoutMs(): number {
  return getPositiveEnvNumber('CTI_CODEX_TURN_TIMEOUT_MS', 10 * 60 * 60 * 1000);
}

function getCodexThreadMaxBytes(): number {
  return getPositiveEnvNumber('CTI_CODEX_THREAD_MAX_BYTES', 10 * 1024 * 1024);
}

export function codexThreadExceedsLimit(
  threadId: string,
  maxBytes = getCodexThreadMaxBytes(),
  sessionsRoot = path.join(os.homedir(), '.codex', 'sessions'),
): boolean {
  if (!fs.existsSync(sessionsRoot)) return false;
  const suffix = `-${threadId}.jsonl`;
  const pending = [sessionsRoot];

  while (pending.length > 0) {
    const directory = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        try {
          return fs.statSync(entryPath).size > maxBytes;
        } catch {
          return false;
        }
      }
    }
  }
  return false;
}

export class CodexProvider implements LLMProvider {
  private sdk: CodexModule | null = null;
  private codex: CodexInstance | null = null;

  /** Maps session IDs to Codex thread IDs for resume. */
  private threadIds = new Map<string, string>();

  constructor(private pendingPerms: PendingPermissions) {}

  /**
   * Lazily load the Codex SDK. Throws a clear error if not installed.
   */
  private async ensureSDK(): Promise<{ sdk: CodexModule; codex: CodexInstance }> {
    if (this.sdk && this.codex) {
      return { sdk: this.sdk, codex: this.codex };
    }

    try {
      this.sdk = await (Function('return import("@openai/codex-sdk")')() as Promise<CodexModule>);
    } catch {
      throw new Error(
        '[CodexProvider] @openai/codex-sdk is not installed. ' +
        'Install it with: npm install @openai/codex-sdk'
      );
    }

    // Resolve API key: CTI_CODEX_API_KEY > CODEX_API_KEY > OPENAI_API_KEY > (login auth)
    const apiKey = process.env.CTI_CODEX_API_KEY
      || process.env.CODEX_API_KEY
      || process.env.OPENAI_API_KEY
      || undefined;
    const baseUrl = process.env.CTI_CODEX_BASE_URL || undefined;
    const codexPathOverride = process.env.CTI_CODEX_EXECUTABLE || undefined;

    const CodexClass = this.sdk.Codex;
    this.codex = new CodexClass({
      ...(codexPathOverride ? { codexPathOverride } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    });

    return { sdk: this.sdk, codex: this.codex };
  }

  streamChat(params: StreamChatParams): ReadableStream<string> {
    const self = this;

    return new ReadableStream<string>({
      start(controller) {
        (async () => {
          const tempFiles: string[] = [];
          try {
            const { codex } = await self.ensureSDK();

            // Resolve or create thread
            const inMemoryThreadId = self.threadIds.get(params.sessionId);
            let savedThreadId = inMemoryThreadId || params.sdkSessionId || undefined;
            if (savedThreadId && codexThreadExceedsLimit(savedThreadId)) {
              throw new Error(
                `Codex thread ${savedThreadId} exceeds the transcript size limit. ` +
                'The existing session was preserved; send /new to create a handed-off session.',
              );
            }

            const approvalPolicy = toApprovalPolicy(params.permissionMode);
            const passModel = shouldPassModelToCodex();

            const threadOptions: Record<string, unknown> = {
              ...(passModel && params.model ? { model: params.model } : {}),
              ...(params.workingDirectory ? { workingDirectory: params.workingDirectory } : {}),
              ...(shouldSkipGitRepoCheck() ? { skipGitRepoCheck: true } : {}),
              ...(getCodexSandboxMode() ? { sandboxMode: getCodexSandboxMode() } : {}),
              ...(getCodexNetworkAccessEnabled() !== undefined ? { networkAccessEnabled: getCodexNetworkAccessEnabled() } : {}),
              approvalPolicy,
            };

            // Build input: Codex SDK UserInput supports { type: "text" } and
            // { type: "local_image", path: string }. We write base64 data to
            // temp files so the SDK can read them as local images.
            const imageFiles = params.files?.filter(
              f => f.type.startsWith('image/')
            ) ?? [];

            const guardedPrompt = withBridgeChildGuard(params.prompt);

            let input: string | Array<Record<string, string>>;
            if (imageFiles.length > 0) {
              const parts: Array<Record<string, string>> = [
                { type: 'text', text: guardedPrompt },
              ];
              for (const file of imageFiles) {
                const ext = MIME_EXT[file.type] || '.png';
                const tmpPath = path.join(os.tmpdir(), `cti-img-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
                fs.writeFileSync(tmpPath, Buffer.from(file.data, 'base64'));
                tempFiles.push(tmpPath);
                parts.push({ type: 'local_image', path: tmpPath });
              }
              input = parts;
            } else {
              input = guardedPrompt;
            }

            while (true) {
              let thread: ThreadInstance;
              if (savedThreadId) {
                try {
                  thread = codex.resumeThread(savedThreadId, threadOptions);
                } catch {
                  thread = codex.startThread(threadOptions);
                }
              } else {
                thread = codex.startThread(threadOptions);
              }

              const turnAbort = new AbortController();
              const externalSignal = params.abortController?.signal;
              const forwardExternalAbort = () => turnAbort.abort(externalSignal?.reason);
              if (externalSignal?.aborted) {
                forwardExternalAbort();
              } else {
                externalSignal?.addEventListener('abort', forwardExternalAbort, { once: true });
              }

              let idleTimer: ReturnType<typeof setTimeout>;
              const resetIdleTimer = () => {
                clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                  turnAbort.abort(new Error(`Codex turn idle timeout after ${getCodexIdleTimeoutMs()}ms`));
                }, getCodexIdleTimeoutMs());
              };
              resetIdleTimer();
              const turnTimer = setTimeout(() => {
                turnAbort.abort(new Error(`Codex turn timeout after ${getCodexTurnTimeoutMs()}ms`));
              }, getCodexTurnTimeoutMs());

              try {
                const { events } = await thread.runStreamed(input, { signal: turnAbort.signal });

                for await (const event of events) {
                  resetIdleTimer();

                  switch (event.type) {
                    case 'thread.started': {
                      const threadId = event.thread_id as string;
                      self.threadIds.set(params.sessionId, threadId);

                      controller.enqueue(sseEvent('status', {
                        session_id: threadId,
                      }));
                      break;
                    }

                    case 'item.completed': {
                      const item = event.item as Record<string, unknown>;
                      self.handleCompletedItem(controller, item);
                      break;
                    }

                    case 'turn.completed': {
                      const usage = event.usage as Record<string, unknown> | undefined;
                      const threadId = self.threadIds.get(params.sessionId);

                      controller.enqueue(sseEvent('result', {
                        usage: usage ? {
                          input_tokens: usage.input_tokens ?? 0,
                          output_tokens: usage.output_tokens ?? 0,
                          cache_read_input_tokens: usage.cached_input_tokens ?? 0,
                        } : undefined,
                        ...(threadId ? { session_id: threadId } : {}),
                      }));
                      break;
                    }

                    case 'turn.failed': {
                      const error = (event as { message?: string }).message;
                      controller.enqueue(sseEvent('error', error || 'Turn failed'));
                      break;
                    }

                    case 'error': {
                      const error = (event as { message?: string }).message;
                      controller.enqueue(sseEvent('error', error || 'Thread error'));
                      break;
                    }
                  }
                }
                break;
              } catch (err) {
                if (externalSignal?.aborted) {
                  break;
                }
                const abortReason = turnAbort.signal.reason;
                const effectiveError = turnAbort.signal.aborted && abortReason instanceof Error
                  ? abortReason
                  : err;
                // A failed Codex process must not leave an in-memory thread ID
                // that overrides the binding's cleared sdkSessionId on the next turn.
                self.threadIds.delete(params.sessionId);
                throw effectiveError;
              } finally {
                clearTimeout(idleTimer!);
                clearTimeout(turnTimer);
                externalSignal?.removeEventListener('abort', forwardExternalAbort);
              }
            }

            controller.close();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[codex-provider] Error:', err instanceof Error ? err.stack || err.message : err);
            try {
              controller.enqueue(sseEvent('error', message));
              controller.close();
            } catch {
              // Controller already closed
            }
          } finally {
            // Clean up temp image files
            for (const tmp of tempFiles) {
              try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            }
          }
        })();
      },
    });
  }

  /**
   * Map a completed Codex item to SSE events.
   */
  private handleCompletedItem(
    controller: ReadableStreamDefaultController<string>,
    item: Record<string, unknown>,
  ): void {
    const itemType = item.type as string;

    switch (itemType) {
      case 'agent_message': {
        const text = (item.text as string) || '';
        if (text) {
          controller.enqueue(sseEvent('text', text));
        }
        break;
      }

      case 'command_execution': {
        const toolId = (item.id as string) || `tool-${Date.now()}`;
        const command = item.command as string || '';
        const output = item.aggregated_output as string || '';
        const exitCode = item.exit_code as number | undefined;
        const isError = exitCode != null && exitCode !== 0;

        controller.enqueue(sseEvent('tool_use', {
          id: toolId,
          name: 'Bash',
          input: { command },
        }));

        const resultContent = output || (isError ? `Exit code: ${exitCode}` : 'Done');
        controller.enqueue(sseEvent('tool_result', {
          tool_use_id: toolId,
          content: resultContent,
          is_error: isError,
        }));
        break;
      }

      case 'file_change': {
        const toolId = (item.id as string) || `tool-${Date.now()}`;
        const changes = item.changes as Array<{ path: string; kind: string }> || [];
        const summary = changes.map(c => `${c.kind}: ${c.path}`).join('\n');

        controller.enqueue(sseEvent('tool_use', {
          id: toolId,
          name: 'Edit',
          input: { files: changes },
        }));

        controller.enqueue(sseEvent('tool_result', {
          tool_use_id: toolId,
          content: summary || 'File changes applied',
          is_error: false,
        }));
        break;
      }

      case 'mcp_tool_call': {
        const toolId = (item.id as string) || `tool-${Date.now()}`;
        const server = item.server as string || '';
        const tool = item.tool as string || '';
        const args = item.arguments as unknown;
        const result = item.result as { content?: unknown; structured_content?: unknown } | undefined;
        const error = item.error as { message?: string } | undefined;

        const resultContent = result?.content ?? result?.structured_content;
        const resultText = typeof resultContent === 'string' ? resultContent : (resultContent ? JSON.stringify(resultContent) : undefined);

        controller.enqueue(sseEvent('tool_use', {
          id: toolId,
          name: `mcp__${server}__${tool}`,
          input: args,
        }));

        controller.enqueue(sseEvent('tool_result', {
          tool_use_id: toolId,
          content: error?.message || resultText || 'Done',
          is_error: !!error,
        }));
        break;
      }

      case 'reasoning': {
        // Reasoning is internal; emit as status
        const text = (item.text as string) || '';
        if (text) {
          controller.enqueue(sseEvent('status', { reasoning: text }));
        }
        break;
      }
    }
  }
}
