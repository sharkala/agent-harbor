# Agent Harbor

**将 Claude Code 和 Codex 桥接进 IM，并支持移动端办公的多 Agent 编排和管理工作台**

[English](README.md)

Agent Harbor 把飞书/Lark、Telegram、Discord、QQ 和微信变成一个真正可用的单人多 Agent 工作入口。它把聊天、文件、工具、权限和长时间运行的 Session 接到同一个本地运行时，同时避免当前任务被悄悄清空或串到别的群。

本项目基于 [op7418](https://github.com/op7418) 的开源工作。Agent Harbor 保留上游 MIT 署名，并增加了 Session、路由、上下文和群工作区安全能力。

## 五个核心模块

### 01 · 一个 Agent 工作台，多种能力入口

运行时统一承载：

- Claude Code 与 Codex
- 飞书/Lark、Telegram、Discord、QQ、微信
- CLI 命令、多维表格、HTML/Markdown、会议记录、云文件、桌面工具和移动端聊天
- 本地 Skill、项目说明、群公告配置、附件、真实 mention 和权限确认

每个渠道都是项目型 Agent 工作流的入口。运行数据统一放在 `~/.agent-harbor/`，不会进入 Git。

### 02 · 半自动化与自动化并行

Agent Harbor 同时支持两种工作方式：

- **半自动化 / 人始终在环**：派发任务、查看可见进度、批准或拒绝工具权限、停止或继续当前轮次、审核结果。
- **自动化 / 多群工作流**：把工作派发给运行时，按顺序或并行执行步骤，触发后续任务，并把结果回收到同一个聊天 Session。

桥接过程可见、可控、可干预。Runtime Error、Stop、空闲超时或整轮超时只结束当前轮，不会静默清空 SDK Session。

### 03 · 移动端办公，与桌面端协同

核心能力是移动端轻量化办公，同时保留桌面端的完整执行能力：

> 把原本重度依赖桌面端的工作，搬到移动端也能完成。

你可以在手机或其他移动聊天客户端上发起任务、补充上下文、发送附件、查看进度、批准权限、停止当前轮、请求总结或创建交接；重度本地执行、文件、工具和项目工作区仍由桌面环境承担。两端通过同一个群绑定和 Session 保持同步。

这不是另做一个移动 App，而是把移动端变成同一套本地 Agent 运行时的轻量控制面。

### 04 · 跨群多任务派发的两种模式

桥接支持两种明确的派发模式：

1. **Codex SubAgent / 运行时编排**：速度快、可控，适合当前运行时内部的顺序或并行工作。
2. **直接跨群派发**：只有在用户明确授权目标后，才把可见、可追踪、可干预的任务发往另一个已配置渠道或群。

普通回复、文件、进度和最终结果默认回到真实入站群。跨群发送是显式动作，不是自动 fallback。每个群拥有独立绑定；本地目录占用或某个 Worker 忙碌，都不能改变任务归属群。

### 05 · 主动管理上下文，不等 Agent 变慢

长任务必须有明确的上下文边界：

- `/sum [可选要求]` 实时读取当前飞书群或话题，生成有来源、有限长度的交接，不创建新 Session。
- `/new [可选绝对路径]` 主动创建新 Session，只从当前群生成有限交接，绝不搜索其他群。
- `/stop`、`Stop`、`停止任务`、Runtime Error、空闲超时和整轮超时只停止当前输出，保留原 SDK Session。
- Codex thread 过大时明确提示使用 `/new`，不会静默丢弃上下文。

因此，任务进度、关键决定、未完成事项和下一步可以被主动压缩并继续，而不是把无关历史一起搬进来。

## 工作方式

```text
移动端或桌面端聊天
        |
        v
渠道适配器 -> 群绑定 + 本地 Session 存储
        |
        v
Claude Code / Codex -> 工具、文件、Skill、权限
        |
        v
流式卡片或消息 -> 回到任务所属群
```

每个 `(渠道, 群)` 组合都有独立绑定和 Session。设置 `CTI_FEISHU_TOPIC_SESSIONS=true` 后，每个飞书话题/thread 可以有独立 Session，但回复仍然回到真实父群。

## 安装

需要：

- Node.js 20+
- 已登录的 Claude Code CLI、Codex CLI，或两者都安装
- 可选：`lark-cli`，用于实时读取飞书 `/sum` 证据和生成更完整的群交接

```bash
git clone https://github.com/sharkala/agent-harbor.git
cd agent-harbor
npm install
npm run build
```

安装 Agent Harbor Codex Skill：

```bash
bash scripts/install-codex.sh --link
```

创建运行时配置并保护权限：

```bash
mkdir -p ~/.agent-harbor
cp config.env.example ~/.agent-harbor/config.env
chmod 600 ~/.agent-harbor/config.env
```

把 `CTI_ENABLED_CHANNELS` 设置为实际要使用的渠道，只填写对应凭据。严禁把 `config.env`、Token、ID、日志、Session 和生成的运行目录提交到 Git。

## 群公告与项目上下文

在飞书群公告中加入一段简短配置：

```text
工作区：/项目的绝对路径
主要职责：负责本项目的发布说明和文档维护
优先技能：documents、lark-doc
模型：default
项目说明：https://example.feishu.cn/docx/example
```

群里第一次发消息时，Harbor 读取公告并在本地保存结构化 Agent Profile。之后每 24 小时自动刷新；使用 `/new` 或发送“刷新群公告”也会立即重读。“优先技能”只是常用建议，不是限制名单；所有已安装 Skill 仍可使用。链接文档只在任务需要时打开，标记为必读的除外。

`/sum` 会读取当前群公告、群信息，以及当前群或话题最近最多 100 条消息；先过滤确认、重复消息、命令/状态噪声和工具过程，再生成有限长度交接。如果 Lark CLI 无法读取，会明确标注并使用机器人 Adapter、缓存 Profile、bridge 内存和当前 Session 等 fallback。

公告没有指定工作区时，使用 `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE`；否则回退到当前用户主目录。

## 关键配置

完整渠道凭据和示例见 `config.env.example`。

| 配置 | 作用 | 默认值 |
|---|---|---|
| `CTI_RUNTIME` | `claude`、`codex` 或 `auto` | `claude` |
| `CTI_CODEX_EXECUTABLE` | 指定 Codex CLI 路径 | SDK 默认 |
| `CTI_CODEX_IDLE_TIMEOUT_MS` | Codex 无新事件等待时间 | `900000` |
| `CTI_CODEX_TURN_TIMEOUT_MS` | 单轮绝对超时 | `36000000` |
| `AGENT_HARBOR_CODEX_THREAD_ADVISORY_BYTES` | Thread 体积提醒阈值 | `52428800` |
| `CTI_CODEX_SANDBOX_MODE` | Codex 沙箱策略 | 运行时默认 |
| `CTI_CODEX_NETWORK_ACCESS` | Codex 网络策略 | 运行时默认 |
| `CTI_FEISHU_AGENT_DEFAULT_WORKSPACE` | 飞书默认工作区 | 用户主目录 |
| `CTI_FEISHU_TOPIC_SESSIONS` | 隔离飞书话题/thread Session | `false` |
| `AGENT_HARBOR_LARK_CLI_PATH` | `/sum` 实时取证使用的 Lark CLI 路径 | `lark-cli` |

## 权限与安全

- 权限请求回到发起请求的原群和原消息上下文。
- 飞书和 QQ 在没有交互按钮时支持文本权限快捷操作；其他适配器使用各自的原生控件。
- `config.env.example` 提供渠道白名单和群策略配置。
- 自动批准权限是主动开启的选项，只应在自己控制的渠道和环境中使用。
- 普通同群回复始终留在入站群；跨群派发必须明确目标并得到授权。

## 开发验证

```bash
npm run typecheck
npm test
npm run build
cd packages/agent-harbor-core && npm test
```

可复用的渠道路由、投递层、权限 Broker、上下文模型和适配器位于 `packages/agent-harbor-core/`；根包负责把这些能力接到 Claude Code、Codex、本地状态和具体渠道。

## 上游与许可证

本项目基于 [op7418](https://github.com/op7418) 的开源工作。Git 历史、原作者署名和 MIT License 均保留；Agent Harbor 新增部分同样采用 MIT，详见 [LICENSE](LICENSE)。
