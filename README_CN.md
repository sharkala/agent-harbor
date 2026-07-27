# Agent Harbor

**多渠道 Agent 运行时与 Session 桥接器**

[English](README.md)

Agent Harbor 把 Claude Code 或 Codex 接入飞书/Lark、Telegram、Discord、QQ 和微信。项目基于 [op7418](https://github.com/op7418) 的开源工作，重点增强群工作区、长任务和 Session 安全。

## 核心能力

- **Session 不乱清空**：Stop、Error、空闲超时和整轮超时只结束当前一轮，不会自动清空 SDK Session ID。
- **只允许主动换 Session**：只有 `/new` 创建新 Session，并把当前群内最近上下文做成有限交接；不会从其他群抓任务。
- **群公告 Agent 配置**：群公告可以指定工作区、主要职责、优先技能、模型和常用飞书文档。
- **可选话题隔离**：开启 `CTI_FEISHU_TOPIC_SESSIONS=true` 后，每个飞书话题/thread 使用独立 Session，回复仍发往真实父群。
- **Codex 运行控制**：支持指定 Codex CLI、沙箱、网络、15 分钟空闲等待、整轮超时和超大 thread 保护。
- **飞书体验**：CardKit v1 流式/降级卡片、附件、真实 mention、权限操作和自然语言 Stop。
- **五个平台、两套运行时**：飞书、Telegram、Discord、QQ、微信；Claude Code、Codex 或自动选择。

## 工作方式

```text
飞书或其他 IM
  -> 渠道适配器
  -> 当前群绑定与本地 Session
  -> Claude Code 或 Codex
  -> 回传到同一个群
```

每个群都有独立绑定和 Session。运行数据统一放在 `~/.agent-harbor/`，并且不会进入 Git。旧版升级后首次启动会把已有的旧运行目录安全复制到新目录，同时保留旧目录作为备份。

## 安装

需要 Node.js 20+，以及已经登录的 Claude Code CLI 或 Codex CLI。若要使用信息最完整的飞书 `/sum` 交接，建议另外安装并登录 Lark CLI；不可用时会自动降级到机器人 Adapter 和本地 profile 缓存。

```bash
git clone https://github.com/sharkala/agent-harbor.git
cd agent-harbor
npm install
npm run build
```

安装为 Codex Skill：

```bash
bash scripts/install-codex.sh --link
```

把 `config.env.example` 复制为 `~/.agent-harbor/config.env`，只填写需要的渠道，并执行 `chmod 600`。

## 新群怎么配置

第一次创建功能时只需全局安装一次。以后新建飞书群，在群公告中写一个很短的配置块即可：

```text
工作区：/项目的绝对路径
主要职责：负责本项目的发布说明和文档维护
优先技能：documents、lark-doc
模型：default
项目总说明：https://example.feishu.cn/docx/example
```

群里第一次发消息时，Harbor 会读取公告并在本地保存结构化 Agent Profile。之后每 24 小时自动刷新一次；使用 `/new` 或发送“刷新群公告”也会立即重读。Agent 仍可使用全部已安装技能，“优先技能”只表示本群常用技能，不是限制名单。

飞书中的 `/sum [可选补充要求]` 会通过只读 Lark CLI 实时读取当前群公告、群信息，以及当前群或话题最近最多 100 条消息。系统会先过滤低信息确认、重复消息、命令、状态卡和工具过程，再按固定章节生成交接；如果 Lark CLI 无法读取，则依次使用机器人 Adapter、缓存 profile、bridge 内存和当前 Session，并在总结中明确标注实际取数来源。

公告中的常用文档只保存名称、链接和用途。标为“项目总说明、执行规范、必读”的文档会作为启动必读，其余文档只在任务需要时打开。公告没有指定工作区时，使用 `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE`，再没有则使用当前用户主目录。

## Session 安全规则

- `/stop`、`Stop`、`停止任务`、Error、空闲超时、整轮超时：只停止当前输出，保留 Session。
- `/new [可选绝对路径]`：唯一正常换 Session 的入口。
- `/sum [可选补充要求]`：总结当前飞书群或话题，但不创建新 Session。
- `/new` 最多读取当前 Session 最近 12 条消息，交接内容最多 24,000 字符，绝不读取其他群。
- Codex thread 文件过大时会提示用户主动 `/new`，不会静默清空或自动换绑。

## 关键配置

完整渠道凭据示例见 `config.env.example`。

| 配置 | 作用 | 默认值 |
|---|---|---|
| `CTI_RUNTIME` | `claude`、`codex` 或 `auto` | `claude` |
| `CTI_CODEX_EXECUTABLE` | 指定 Codex CLI 路径 | SDK 默认 |
| `CTI_CODEX_IDLE_TIMEOUT_MS` | Codex 无新事件等待时间 | `900000`（15 分钟） |
| `CTI_CODEX_TURN_TIMEOUT_MS` | 单轮绝对最长时间 | `36000000`（10 小时） |
| `AGENT_HARBOR_CODEX_THREAD_ADVISORY_BYTES` | 卡片中的 Thread 体积提醒值，不会阻断恢复 | `52428800` |
| `CTI_CODEX_SANDBOX_MODE` | Codex 沙箱策略 | 运行时默认 |
| `CTI_CODEX_NETWORK_ACCESS` | Codex 网络策略 | 运行时默认 |
| `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE` | 群默认工作区 | 用户主目录 |
| `CTI_FEISHU_TOPIC_SESSIONS` | 隔离飞书话题/thread Session | `false` |
| `AGENT_HARBOR_LARK_CLI_PATH` | 飞书 `/sum` 实时取数使用的可选 Lark CLI 路径 | `lark-cli` |

## 开发验证

```bash
npm run typecheck
npm test
npm run build
cd packages/agent-harbor-core && npm test
```

严禁提交 `.env`、`config.env`、Session、消息历史、日志、Token、机器人 ID、群 ID 和运行目录。

## 上游与许可证

本项目基于 [op7418](https://github.com/op7418) 的开源工作。Git 历史、原作者署名和 MIT License 均保留；详见 [LICENSE](LICENSE)。
