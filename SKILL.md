---
name: agent-harbor
description: Manage the Agent Harbor bridge between Claude Code or Codex and Feishu/Lark, Telegram, Discord, QQ, or WeChat. Use for setup, start, stop, status, logs, reconfigure, and diagnosis.
argument-hint: "setup | start | stop | status | logs [N] | reconfigure | doctor"
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - AskUserQuestion
  - Grep
  - Glob
---

# Agent Harbor

Manage the bridge in this skill directory. Runtime configuration and data are stored under `~/.agent-harbor/`.

## Safety

- Never print tokens or secrets. Mask all but the last four characters.
- Never commit `~/.agent-harbor/`, `.env`, `config.env`, sessions, messages, logs, IDs, or credentials.
- Before starting, require `~/.agent-harbor/config.env`; otherwise show `config.env.example` and stop.
- If this agent is itself running as a child of the bridge, never stop, restart, unload, boot out, or kickstart that bridge. Tell the user to apply lifecycle changes from a separate local terminal after the current response completes.
- Stop, Error, and timeout end only the current turn. Do not clear an SDK Session ID. Session replacement requires an explicit `/new` from the user.
- Keep same-chat replies in the inbound chat. Do not send to a different chat unless the user explicitly requests it and the destination has been verified.

## Commands

Interpret the user's intent as one of:

| Intent | Action |
|---|---|
| setup, configure, 配置 | Setup |
| start, 启动桥接 | Start |
| stop, 停止桥接 | Stop |
| status, 状态 | Status |
| logs, 查看日志 | Logs |
| reconfigure, 修改配置 | Reconfigure |
| doctor, diagnose, 没反应 | Doctor |

Use `doctor` when the user reports a symptom; use `status` for a simple health check.

## Setup

If interactive questions are available, collect one value at a time and confirm it with secrets masked. Otherwise explain `config.env.example` and ask the user to create `~/.agent-harbor/config.env` manually.

1. Select channels: `telegram`, `discord`, `feishu`, `qq`, `weixin`.
2. Read `references/setup-guides.md` before requesting platform credentials.
3. Select runtime: `claude`, `codex`, or `auto`.
4. Collect default work directory, optional model, and `code`, `plan`, or `ask` mode.
5. Show a masked summary and obtain confirmation before writing.
6. Create `~/.agent-harbor/{data,logs,runtime,data/messages}` and write `config.env` with mode `600`.
7. Validate credentials using `references/token-validation.md`.

For WeChat, use `npm run weixin:login`; it uses QR login and stores the linked account locally. A new successful login replaces the previous linked account.

For Feishu, explain the two publication phases: publish credentials/scopes and bot capability first; start the bridge; then add the long-connection message event plus card action callback and publish again.

## Runtime Actions

First derive `SKILL_DIR` from this `SKILL.md` location.

- Start: `bash "$SKILL_DIR/scripts/daemon.sh" start`
- Stop: `bash "$SKILL_DIR/scripts/daemon.sh" stop`
- Status: `bash "$SKILL_DIR/scripts/daemon.sh" status`
- Logs: `bash "$SKILL_DIR/scripts/daemon.sh" logs N`, default `N=50`
- Doctor: `bash "$SKILL_DIR/scripts/doctor.sh"`

Do not run Stop from a bridge-child session; follow the Safety section.

For reconfiguration, read current settings, display a masked table, collect only changed values, update atomically, revalidate changed credentials, and tell the user a separate local session must restart the service if needed.

## Feishu Group Agent Profile

The bridge can structure the current group announcement into:

- workspace
- primary responsibility
- all-skills access with preferred skills
- model preference
- common document names, URLs, and required/on-demand usage

It refreshes on first use, every 24 hours, on `/new`, or when the user says `刷新群公告`. Do not copy the whole announcement into static configuration. Do not infer work from another chat.

`/new` creates a bounded same-chat handoff using at most 12 recent messages and 24,000 characters. If the handoff is ambiguous, ask the user what to continue.

On Feishu, `/sum [optional requirement]` does not create a Session. It first attempts read-only Lark CLI retrieval of the current group's live announcement, metadata, and up to 100 recent messages in the current group/topic, then cleans low-information and duplicate entries and generates a fixed-section handoff. Adapter/profile/Session data are best-effort fallbacks, and missing sources must be stated instead of guessed.

## Diagnosis

Use `scripts/doctor.sh`, then narrow the problem with `references/troubleshooting.md`. Common checks include configuration presence, CLI availability, build freshness, WebSocket readiness, Feishu permissions/callbacks, and current-chat binding state.

Do not restart a live bridge from a bridge-child diagnosis. Report when a separate local restart is required.
