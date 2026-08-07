# Agent Harbor

**A multi-Agent orchestration and management workspace that bridges Claude Code and Codex into IM and enables mobile work**

[中文说明](README_CN.md)

Agent Harbor turns Feishu/Lark, Telegram, Discord, QQ, and WeChat into practical entry points for one-person, multi-Agent work. It connects chat, local tools, files, permissions, and long-running sessions without silently losing the current task.

The project builds on the open-source work of [op7418](https://github.com/op7418). Agent Harbor keeps the upstream MIT attribution and adds the session, routing, context, and group-workspace safeguards described below.

## What the Harbor provides

### 01 · One Agent workspace, many capability entrances

The runtime is a single local harbor for:

- Claude Code and Codex runtimes
- Feishu/Lark, Telegram, Discord, QQ, and WeChat channels
- CLI commands, tables, HTML/Markdown, meeting notes, cloud files, desktop tools, and mobile chat clients
- Local skills, project handbooks, group profiles, attachments, mentions, and permission prompts

Every channel is an entrance to the same kind of project-aware Agent workflow. Runtime state is kept locally under `~/.agent-harbor/` and is never committed to the repository.

### 02 · Semi-automated and automated execution

Agent Harbor supports two complementary execution styles:

- **Human-in-the-loop:** dispatch a task, inspect the visible progress, approve or deny tool permissions, stop or continue the current turn, and review the result.
- **Automated orchestration:** dispatch work into a runtime, run sequential or parallel steps, trigger follow-up work, and collect the result back into the same chat session.

The bridge keeps work observable and interruptible. A runtime error, Stop command, idle timeout, or turn timeout ends the current turn; it does not silently erase the SDK session.

### 03 · Mobile work, coordinated with the desktop

The core experience is lightweight mobile work with desktop-grade execution behind it:

> Move work that used to depend heavily on a desktop terminal into mobile chat, while keeping mobile and desktop work in sync.

Use a phone or other chat client to start a task, send context or attachments, check progress, approve permissions, stop a turn, request a summary, or create a deliberate handoff. Use the desktop environment for the heavy local execution, files, tools, and project workspace. The same channel binding and Session keep both ends aligned.

This is not a separate mobile app. It is a mobile-friendly control surface over the same local Agent runtime.

### 04 · Two cross-channel dispatch modes

The bridge supports two distinct dispatch patterns:

1. **Codex SubAgent / runtime orchestration** — fast, controlled, and suitable for sequential or parallel work inside the current runtime.
2. **Direct cross-channel dispatch** — visible, traceable, and interruptible work sent to another configured channel or group when the user explicitly authorizes that destination.

Normal replies, files, progress, and final results return to the inbound chat. Cross-channel delivery is an explicit operation, not an automatic fallback. Each chat has an independent binding; a local directory or a busy worker never changes the owning chat.

### 05 · Active context management

Long-running Agent work needs an explicit context boundary:

- `/sum [optional requirement]` reads the current Feishu group or topic and creates a bounded, source-aware handoff without creating a new Session.
- `/new [optional absolute path]` deliberately starts a new Session with a bounded handoff from the current chat; it never searches another chat.
- `/stop`, `Stop`, `停止任务`, runtime errors, idle timeout, and turn timeout preserve the current SDK Session.
- Oversized Codex thread state is rejected with a clear `/new` instruction instead of being silently discarded.

The result is faster, clearer, and more predictable context transfer: task progress, key decisions, unfinished work, and the next step can be carried forward without importing unrelated history.

## Architecture

```text
mobile or desktop chat client
        |
        v
channel adapter -> chat binding + local Session store
        |
        v
Claude Code / Codex runtime -> tools, files, skills, permissions
        |
        v
streaming card or message -> the owning chat
```

Each `(channel, chat)` pair owns its binding and Session. A Feishu topic can optionally receive its own Session with `CTI_FEISHU_TOPIC_SESSIONS=true`, while replies still target the real parent group.

## Install

Requirements:

- Node.js 20+
- An authenticated Claude Code CLI, Codex CLI, or both
- Optional: `lark-cli` for live Feishu `/sum` evidence and richer group handoffs

```bash
git clone https://github.com/sharkala/agent-harbor.git
cd agent-harbor
npm install
npm run build
```

Install the Agent Harbor Codex skill:

```bash
bash scripts/install-codex.sh --link
```

Copy the configuration template to the runtime home and protect it:

```bash
mkdir -p ~/.agent-harbor
cp config.env.example ~/.agent-harbor/config.env
chmod 600 ~/.agent-harbor/config.env
```

Set `CTI_ENABLED_CHANNELS` to the channels you actually use, then add only the matching credentials. Never commit `config.env`, tokens, IDs, logs, Session data, or generated runtime directories.

## Group profile and project context

Add a compact profile block to a Feishu group announcement:

```text
Workspace: /absolute/path/to/project
Responsibility: Maintain release notes and documentation for this project.
Preferred skills: documents, lark-doc
Model: default
Project handbook: https://example.feishu.cn/docx/example
```

On the first message, Harbor reads the announcement and stores a structured profile locally. It refreshes it every 24 hours, when `/new` is used, or when a user sends `刷新群公告`. Preferred skills are guidance, not an allowlist; all installed skills remain available. Linked documents are opened only when the task needs them, except documents labelled as required.

For `/sum`, Harbor reads the current group's announcement, metadata, and up to 100 recent messages from the current group or topic. It filters confirmations, duplicates, command/status noise, and tool traces before generating a bounded handoff. If live Lark CLI access is unavailable, it reports and uses explicit fallbacks such as the bot adapter, cached profile, bridge memory, and the current Session.

If no workspace is declared, `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE` is used; otherwise the current user's home directory is the fallback.

## Configuration highlights

See `config.env.example` for all channel credentials and examples.

| Variable | Purpose | Default |
|---|---|---|
| `CTI_RUNTIME` | `claude`, `codex`, or `auto` | `claude` |
| `CTI_CODEX_EXECUTABLE` | Override the Codex CLI path | SDK default |
| `CTI_CODEX_IDLE_TIMEOUT_MS` | No-event timeout for a Codex turn | `900000` |
| `CTI_CODEX_TURN_TIMEOUT_MS` | Absolute turn timeout | `36000000` |
| `AGENT_HARBOR_CODEX_THREAD_ADVISORY_BYTES` | Thread-size warning threshold | `52428800` |
| `CTI_CODEX_SANDBOX_MODE` | Codex sandbox policy | runtime default |
| `CTI_CODEX_NETWORK_ACCESS` | Codex network policy | runtime default |
| `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE` | Fallback Feishu workspace | user home |
| `CTI_FEISHU_TOPIC_SESSIONS` | Isolate Feishu topic/thread Sessions | `false` |
| `AGENT_HARBOR_LARK_CLI_PATH` | Lark CLI path used for live `/sum` evidence | `lark-cli` |

## Permission and safety model

- Permission requests are routed back to the originating chat and message context.
- Feishu and QQ support text-based permission shortcuts where interactive buttons are unavailable; other adapters can use their native controls.
- Channel allowlists and group policies are available in `config.env.example`.
- Automatic approval is opt-in and should be used only for channels and environments you control.
- A normal same-chat response stays in the inbound chat. Explicit cross-channel dispatch must identify and authorize its destination.

## Development

```bash
npm run typecheck
npm test
npm run build
cd packages/agent-harbor-core && npm test
```

The reusable channel router, delivery layer, permission broker, context model, and adapters live in `packages/agent-harbor-core/`. The root package wires those primitives to Claude Code, Codex, local state, and the configured channels.

## Upstream and license

Agent Harbor is based on open-source work by [op7418](https://github.com/op7418). Upstream history and MIT attribution are retained. Agent Harbor's additions are also released under the MIT License; see [LICENSE](LICENSE).
