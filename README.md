# Agent Harbor

**Multi-Channel Agent Runtime & Session Bridge**

[中文说明](README_CN.md)

Agent Harbor connects Claude Code or Codex to Feishu/Lark, Telegram, Discord, QQ, and WeChat. It builds on the open-source work of [op7418](https://github.com/op7418), with extra safeguards for long-running agent sessions and Feishu group workspaces.

## Why Harbor

- **Durable sessions**: Stop, runtime errors, and timeouts end only the current turn. They do not silently clear the SDK session ID.
- **Explicit handoff**: only `/new` creates a new agent session. The new session receives a bounded handoff from the current chat, never global chat history.
- **Group agent profiles**: a Feishu group announcement can declare the workspace, responsibility, preferred skills, model, and common documents.
- **Optional topic isolation**: `CTI_FEISHU_TOPIC_SESSIONS=true` assigns each Feishu topic/thread its own Session while replies still target the real group.
- **Codex controls**: configurable executable, sandbox, network policy, 15-minute idle timeout, turn timeout, and thread-size guard.
- **Feishu UX**: CardKit v1 streaming/fallback cards, attachment input, mentions, permission actions, and natural-language Stop.
- **Five channels, two runtimes**: Feishu/Lark, Telegram, Discord, QQ, WeChat; Claude Code, Codex, or automatic fallback.

## Architecture

```text
IM platform
  -> channel adapter
  -> chat binding and local session store
  -> Claude Code or Codex runtime
  -> streaming card/message response to the same chat
```

Each chat has its own binding and session. Runtime data lives under `~/.agent-harbor/` and is excluded from Git. On first start after upgrading, Agent Harbor copies an existing legacy runtime directory into the new location and retains the old copy.

## Install

Requirements: Node.js 20+, plus an authenticated Claude Code CLI and/or Codex CLI. For the richest Feishu `/sum` handoff, install and sign in to `lark-cli`; Agent Harbor falls back to the bot adapter and local profile cache when it is unavailable.

```bash
git clone https://github.com/sharkala/agent-harbor.git
cd agent-harbor
npm install
npm run build
```

For Codex skill installation:

```bash
bash scripts/install-codex.sh --link
```

Copy `config.env.example` to `~/.agent-harbor/config.env`, add only the channels you use, and protect it with `chmod 600`.

## Feishu Group Profile

Add a compact block to the group announcement:

```text
Workspace: /absolute/path/to/project
Responsibility: Maintain release notes and documentation for this project.
Preferred skills: documents, lark-doc
Model: default
Project handbook: https://example.feishu.cn/docx/example
```

On the first message, Harbor reads the announcement and stores a structured profile locally. It refreshes it every 24 hours, when `/new` is used, or when a user sends `刷新群公告`. All installed skills remain available; preferred skills are guidance, not an allowlist. Linked documents are opened only when the task needs them, except documents labelled required.

On Feishu, `/sum [optional requirement]` performs a fresh, read-only Lark CLI lookup of the current group's announcement, group metadata, and up to 100 recent messages in the current group or topic. It removes low-information confirmations, duplicate messages, command/status noise, and tool traces before asking the agent for a fixed-section handoff. If Lark CLI cannot read a source, the bot adapter, cached profile, current bridge memory, and current Session are used as explicit fallbacks; the summary reports which sources were available.

If the announcement omits a workspace, `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE` is used, falling back to the current user's home directory.

## Session Rules

- `/stop`, `Stop`, `停止任务`, runtime errors, idle timeout, and turn timeout preserve the current SDK session.
- `/new [optional-absolute-path]` is the only normal session replacement path.
- `/sum [optional requirement]` summarizes the current Feishu group/topic without creating a new Session.
- `/new` reads at most 12 recent messages from the current bridge session, caps the handoff at 24,000 characters, and never searches another chat.
- Oversized Codex thread state is rejected with an instruction to use `/new`; it is not silently discarded.

## Important Configuration

See `config.env.example` for channel credentials and the complete examples.

| Variable | Purpose | Default |
|---|---|---|
| `CTI_RUNTIME` | `claude`, `codex`, or `auto` | `claude` |
| `CTI_CODEX_EXECUTABLE` | Override Codex CLI path | SDK default |
| `CTI_CODEX_IDLE_TIMEOUT_MS` | No-event timeout for a Codex turn | `900000` |
| `CTI_CODEX_TURN_TIMEOUT_MS` | Absolute Codex turn timeout | `36000000` (10 hours) |
| `AGENT_HARBOR_CODEX_THREAD_ADVISORY_BYTES` | Card warning threshold; never blocks resume | `52428800` |
| `CTI_CODEX_SANDBOX_MODE` | Codex sandbox policy | runtime default |
| `CTI_CODEX_NETWORK_ACCESS` | Codex network policy | runtime default |
| `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE` | Fallback group workspace | user home |
| `CTI_FEISHU_TOPIC_SESSIONS` | Isolate Feishu topic/thread Sessions | `false` |
| `AGENT_HARBOR_LARK_CLI_PATH` | Optional Lark CLI executable used for live Feishu `/sum` evidence | `lark-cli` |

## Development

```bash
npm run typecheck
npm test
npm run build
cd packages/agent-harbor-core && npm test
```

Never commit `.env`, `config.env`, session files, message history, logs, tokens, bot IDs, chat IDs, or generated runtime directories.

## Upstream and License

Agent Harbor is based on open-source work by [op7418](https://github.com/op7418). Upstream history and MIT attribution are retained. Agent Harbor's additions are also released under the MIT License; see [LICENSE](LICENSE).
