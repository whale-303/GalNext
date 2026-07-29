# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

GalNext is an AI Agents-driven GalGame engine / world simulator. Multiple LLM-powered agents collaborate in a three-tier hierarchy to autonomously generate and evolve narrative storylines in real time. The engine lives in `/src`; a CLI demo lives in `/demo/cli`.

**Tech stack:** TypeScript, Node.js, Deepseek API (primary, via OpenAI-compatible SDK), OpenAI API (optional).

## Architecture

### Agent Hierarchy

```
Iterator Agent  ─── 世界推演调度者 (top-level director)
  │  Judges world stability, expands world state, spawns Subject Agents for events.
  │
  ▼
Subject Agent  ─── 事件模拟器 (event-level simulator)
  │  Focuses on one event. Calls Entity Agents turn-by-turn, simulates outcomes,
  │  reports results back to Iterator.
  │
  ▼
Entity Agent  ─── 实体行动模拟 (individual actor)
     Simulates one autonomous entity (character, spirit, sentient object, etc.).
     Receives situational intel → outputs an action.
```

A fourth cross-cutting agent:

- **Compactor Agent** — monitors context windows of all other agents. When an agent's context runs low, compresses it using that agent's authorized KV scope.

### Core Design Rule: Interface-Based Decoupling

All inter-class calls must use abstract interfaces, never concrete implementations. Every agent depends on interfaces (`IAgent`, `IWorldKVStore`, `ILLMProvider`, `IAgentMessageBus`), not on other concrete agent classes.

### Four I/O Channels (Every Agent)

| Channel | Interface | Purpose |
|---------|-----------|---------|
| KV I/O | `IScopedKVStore` (Proxy over `IWorldKVStore`) | Permission-scoped world state read/write |
| Message I/O | `IAgentMessageBus` | Agent-to-agent communication via typed messages |
| LLM I/O | `ILLMProvider` | AI model calls (chat/chatStream/estimateTokens) |
| Agent Creation | `IAgentFactory` | Creating child agents without `new` |

### Message Type Contract (from `design.md`)

| Type | Direction | Purpose |
|------|-----------|---------|
| `event.dispatch` | Iterator → Subject | Assign an event for simulation |
| `event.intel` | Iterator → Subject | Push real-time updates |
| `event.report` | Subject → Iterator | Real-time progress report |
| `event.completed` | Subject → Iterator | Event finished + summary |
| `entity.intel` | Subject → Entity | Push situational intel |
| `entity.request` | Subject → Entity | Request action generation |
| `entity.action` | Entity → Subject | **Entity's action output** (first-class message, must be processed) |
| `compact.request` | Compactor → any | Request context compression |
| `compact.completed` | any → Compactor | Compression acknowledgement |
| `system.error` | any → any | Error notification |
| `system.shutdown` | any → any | Graceful shutdown request |

### World State (`/src/world/`)

All world data stored as KV pairs in the `World` class. Key prefixes: `worldview.*`, `entity.<id>.*`, `event.*`, `relation.*`, `global.*`. Full serialization/deserialization for save/load.

### LLM Provider (`/src/llm/`)

Factory pattern: `ILLMProvider` → `DeepseekProvider`, `OpenAIProvider`. Provider selection via `LLM_PROVIDER` env var.

## Planning & Implementation Guidelines

### Rule -1: Always Check and Update `framework-design.md`

**`framework-design.md` is the authoritative architecture document for this project.** It supersedes any stale information in this CLAUDE.md regarding code structure.

- **Before making any code change**, read `framework-design.md` to understand the current architecture, the relevant Agent I/O contracts, known traps, and existing design decisions.
- **After making any code change**, update `framework-design.md` if the change affects: architecture, Agent I/O contracts, message types, data flow, key design decisions, or known traps/troubleshooting.
- This applies to **all** files — `src/` and `demo/`.

### Rule 0: Engine Changes Require a Written Plan + Authorization

**Any modification to files under `src/` (the engine) MUST follow a two-step process:**

1. **Write a plan** — describe what files will change, why the change is needed, the architectural impact, and how it aligns with `design.md` and `framework-design.md`. Write this plan to a file or present it inline.
2. **Obtain user authorization** — the user must explicitly approve the plan before any `src/` files are modified.

This does NOT apply to `demo/` files — the demo is the consumer of the engine and can be modified freely. But if a demo change reveals a need to modify the engine, the plan-and-authorize rule kicks in.

### Rule 1: Design Document is the Source of Truth

**Every architectural decision must be traceable to `design.md`.** Before implementing any agent behavior, re-read the relevant section in `design.md`. The design document defines each agent's I/O contract — what messages it sends, what messages it receives, and what it should do with them.

Example failure: "silently ignore `entity.action`" — design.md clearly states Subject Agent must "实时输入Entity Agents并读取输出" (input to Entity Agents and read their output). An `entity.action` message is the Entity's output; ignoring it violates the I/O contract.

### Rule 2: Every Message Type Must Have an Explicit Handler

No message type should silently fall through to a `default` branch without a design justification. For each agent, check `design.md` to determine which message types it must handle, and implement explicit `case` blocks for all of them. The `default` branch should only catch truly unexpected messages (and must report them back to the sender via `system.error`).

### Rule 3: Don't Silently Ignore Messages the Design Says to Process

If the design says an agent should "read" or "process" a type of input, the handler must do something observable: log it, add it to context, update state, or trigger further processing. Silently `break`-ing violates the traceability requirement — there should be evidence in logs/context that the message was received and acted upon.

### Rule 4: When Using Subagents for Bug Fixes, Give Full Context

When delegating a bug fix to a subagent, provide:
1. The full error message and stack trace
2. The relevant sections from `design.md` (so the subagent can verify the fix aligns with the design)
3. The broader architectural context (not just the failing file)
4. Explicit instruction to read all affected files before making changes

Without the design document context, subagents tend to apply minimal patches that fix the immediate crash but violate the architectural intent.

### Rule 5: Prefer Architectural Alignment Over Minimal Patches

When fixing a bug, first ask: "Is the current architecture aligned with `design.md`?" If the answer is no, fix the architecture, not just the symptom. The three rounds of `AccessDeniedError` fixes were a symptom of this — we patched entity ID normalization and ScopedKVStore nesting, but the root cause (LLM generates keys outside authorized scope) required a systemic fix (`trySet()` + Prompt constraints).

### Rule 6: Run `npx tsc --noEmit` After Every Change

TypeScript compilation must pass with zero errors before considering any fix complete.

## Key Project Files

- **`design.md`** — 原始设计稿，Agent I/O 契约的权威来源
- **`framework-design.md`** — 当前实现的架构文档，修改代码前后必读
- **`implementation-plan.md`** — 详细实现思路

## Project Structure

```
src/
├── index.ts              # GalNextEngine launcher (含 abort())
├── core/                 # All abstract interfaces + types + message definitions
├── world/                # World (IWorldKVStore) + ScopedKVStore (permission proxy)
├── llm/                  # DeepseekProvider, OpenAIProvider, LLMProviderFactory
├── agents/               # All Agent implementations + AgentFactory + MessageBus + prompts
└── utils/                # Config loader, logger, entity ID normalization

demo/
├── worlds/               # 世界预设 (.md 格式, 启动时自动发现)
│   ├── magic.md          # 魔法中世纪世界
│   └── scifi.md          # 近未来科幻世界
└── cli/
    ├── main.ts           # 主菜单入口 (菜单驱动, 无命令行参数)
    ├── PlayerMode.ts     # Player 交互模式 (/save, /menu, /quit 命令)
    ├── AutoMode.ts       # Auto 自动推演 (/save, /menu, /quit 命令)
    ├── PlayerAgent.ts    # 玩家实体 (IMessageHandler + CLI 输入替代 LLM)
    ├── world-loader.ts   # .md 世界文件解析器 → Record<string, unknown>
    └── world-presets.ts  # 硬编码预设 (遗留, 已迁移到 .md 文件)
```

## Running

```bash
npm run demo:player       # 启动主菜单 (交互式)
npm run demo:auto         # 启动主菜单 (自动推演)
# 主菜单内有:
#   [1] 开始新游戏 → 选择世界 → Player 模式
#   [2] 读取存档 → 选择存档文件 → 继续
#   [3] 自动推演 → 选择世界 → Auto 模式
# 推演中命令: /save [path], /menu (返回主菜单), /quit

npm run typecheck         # TypeScript check (tsc --noEmit)
```
