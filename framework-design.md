# GalNext Framework Design

> **这是项目的权威架构文档。修改任何代码前必须先阅读本文档。修改后必须更新本文档以反映变更。**

## 1. 分层架构

```
┌──────────────────────────────────────────────────┐
│                   Demo Layer                      │
│  demo/cli/                                        │
│  ├── main.ts          CLI 入口 + 主菜单            │
│  ├── PlayerMode.ts    Player 交互模式              │
│  ├── AutoMode.ts      Auto 自动推演               │
│  ├── PlayerAgent.ts   玩家实体 (IMessageHandler)   │
│  ├── world-loader.ts  世界 .md 规则解析器 (→ rules 字符串)   │
│  └── world-presets.ts 硬编码世界预设 (遗留)        │
│                                                    │
│  demo/worlds/        世界预设 (.md 格式)           │
│  ├── magic.md                                        │
│  └── scifi.md                                        │
├──────────────────────────────────────────────────┤
│                   Engine Layer                     │
│  src/index.ts        GalNextEngine 启动器          │
│                                                    │
│  src/core/           抽象接口层 (零实现)            │
│  ├── types.ts        类型定义                       │
│  ├── messages.ts     AgentMessage + 工厂函数       │
│  ├── IWorldKVStore.ts   世界 KV 存储接口           │
│  ├── IScopedKVStore.ts  权限代理 KV 接口           │
│  ├── IAgent.ts       Agent 统一接口                │
│  ├── IAgentMessageBus.ts  消息总线接口             │
│  ├── ILLMProvider.ts LLM 抽象接口                  │
│  ├── IAgentFactory.ts   Agent 抽象工厂接口         │
│  └── IAgentControl.ts   引擎控制接口 (Iterator/Compactor) │
│                                                    │
│  src/world/          世界状态层                     │
│  ├── World.ts        实现 IWorldKVStore            │
│  └── ScopedKVStore.ts 权限代理 (Proxy Pattern)     │
│                                                    │
│  src/llm/            LLM Provider 层               │
│  ├── DeepseekProvider.ts                           │
│  ├── OpenAIProvider.ts                             │
│  └── LLMProviderFactory.ts                         │
│                                                    │
│  src/agents/         Agent 实现层                   │
│  ├── BaseAgent.ts    抽象基类 (I/O 管道管理)       │
│  ├── AgentMessageBus.ts  消息总线                  │
│  ├── AgentFactory.ts    Agent 工厂                 │
│  ├── IteratorAgent.ts   世界推演调度者             │
│  ├── SubjectAgent.ts    事件模拟器                 │
│  ├── EntityAgent.ts     实体行动模拟               │
│  ├── CompactorAgent.ts  上下文压缩器               │
│  └── prompts.ts         LLM Prompt 模板            │
│                                                    │
│  src/utils/          工具层                         │
│  ├── config.ts       .env 配置加载                 │
│  ├── entity.ts       normalizeEntityId()           │
│  └── logger.ts       日志                          │
└──────────────────────────────────────────────────┘
```

## 2. Agent 架构

### 2.1 三层 Agent 层级

```
IteratorAgent (顶层调度者)
  │ Phase 1: buildInitialWorld(rules) → LLM 根据规则生成随机初始世界
  │ Phase 2: evaluateWorld() → 四驱动机制检查（因果链/阈值/时间/随机）
  │          → shouldCreateEvent? → expandWorld() → dispatchEvent()
  │          → !shouldCreateEvent? → 休眠等待
  │ 状态机: BUILD → EVALUATE → EXPAND → WAITING → (循环)
  │
  ├── 创建 SubjectAgent (通过 IAgentFactory)
  │     │ 接收 event.dispatch → 回合制推演
  │     │ 状态机: IDLE → ANALYZE → CALL_ENTITY → SIMULATE → 终局?
  │     │
  │     └── 创建 EntityAgent (通过 IAgentFactory)
  │           接收 entity.request → LLM → entity.action
  │
  └── CompactorAgent (横切)
       定时监控所有 Agent 上下文 → 超阈值 → 压缩
```

### 2.2 各 Agent I/O 契约

| Agent | KV 读 | KV 写 | 接收消息 | 发送消息 | 创建子Agent |
|-------|-------|-------|---------|---------|------------|
| **Iterator** | `*` (全量) | `*` (全量) | `event.report`, `event.completed`, `system.*`, `compact.*` | `event.dispatch`, `event.intel` | Subject |
| **Iterator (build phase)** | — (空世界) | `worldview.*`, `entity.*`, `relation.*`, `global.*` (LLM 生成) | `SimulationConfig.worldRules` (rules 字符串) | — (仅写 KV) | — |
| **Iterator (evaluate phase)** | `*` (全量) | `global.lastEvaluationTick`, `global.consecutiveStableTicks`, `global.lastEventTick` | — | — | — |
| **Subject** | authorizedKeys | authorizedKeys | `event.dispatch`, `event.intel`, `entity.action`, `system.*`, `compact.*` | `event.report`, `event.completed`, `entity.request`, `entity.intel` | Entity |
| **Entity** | authorizedKeys | writableKeys: `entity.<id>.context`（读宽写窄，仅上下文持久化） | `entity.request`, `entity.intel`, `system.*`, `compact.*` | `entity.action` | 无 |
| **Compactor** | `*` (全量) | `*` (全量) | `compact.request`, `compact.completed`, `system.*` | `compact.request` | 无 |

### 2.3 消息类型定义 (`src/core/types.ts`)

```typescript
type MessageType =
  | 'event.dispatch'     // Iterator → Subject: 派发事件
  | 'event.intel'        // Iterator → Subject: 最新动向
  | 'event.report'       // Subject → Iterator: 实时进展
  | 'event.completed'    // Subject → Iterator: 事件结束（payload 含 deadEntities，见 §5.17）
  | 'entity.intel'       // Subject → Entity: 推送情报
  | 'entity.request'     // Subject → Entity: 请求行动
  | 'entity.action'      // Entity → Subject: 行动输出（必须处理！）
  | 'compact.request'    // Compactor → 任意: 请求压缩
  | 'compact.completed'  // 任意 → Compactor: 压缩确认
  | 'system.error'       // 任意 → 任意: 错误通知
  | 'system.shutdown';   // 任意 → 任意: 关闭
```

## 3. Agent I/O 四大通道

每个 Agent 通过四条抽象通道与外界交互，**绝不直接持有其他 Agent 的具体类引用**。三个受控例外（均为接口类型，不破坏抽象化解耦）：
- Compactor 经 `IAgentFactory.getCreatedAgents()` 持有 `IAgent` 接口引用（见 §5.12）
- GalNextEngine（组合根）经 `IIteratorControl` / `ICompactorControl` 控制接口驱动生命周期（见 §5.15）
- GalNextEngine 经 `getFactory()` 向外部消费方暴露 `IAgentFactory` 接口（运行时注册 Agent 类 / 挂载实例，见 §5.16）

### 通道一：KV I/O (`IScopedKVStore`)

```
Agent → IScopedKVStore (权限代理) → IWorldKVStore (World 实例)
```

- `ScopedKVStore` 是 **Proxy Pattern**，不复制数据
- 每次 `get()`/`set()` 校验 key 是否匹配 `authorizedKeys` 中的通配符模式
- `trySet()` / `tryDelete()`：不抛异常版本，返回 boolean，用于 LLM 生成的未知 key
- `getAccessibleState()`：读取授权范围内所有 KV，遍历底层 `IWorldKVStore.keys()`
- **读宽写窄（writableKeys）**：可选的 `writableKeys` 模式列表使写操作（set/delete/trySet/tryDelete）仅按 writableKeys 校验，读仍按 authorizedKeys。Entity Agent 即此模式：`writable = true` 但 `writableKeys = ['entity.<id>.context']`，可读全授权范围、只能写自身上下文键

**已知陷阱：** `ScopedKVStore` 的底层必须是一个 `IWorldKVStore`（有 `keys()`），不能嵌套另一个 `ScopedKVStore`（没有 `keys()`）。创建 Entity 时必须传入真实的 `IWorldKVStore`。

### 通道二：Message I/O (`IAgentMessageBus`)

```
Agent.send() → IAgentMessageBus → 目标 Agent.handleMessage()
                                 → 类型订阅者 (on/off)
                                 → 请求-响应匹配 (correlationId)
```

- **点对点**：`send({to: agentId, ...})` → 路由到目标 handler
- **广播**：`broadcast()` → 所有已注册 handler（可排除）
- **类型订阅**：`on(type, handler)` — 不关心发送者，只关心消息类型
- **请求-响应**：`request(msg, timeout)` → 发送并等待匹配 correlationId 的回复
- Agent 间只通过 `agentId` (字符串) 路由，不持有对方引用

**已知陷阱：** `request()` 通过 correlationId 捕获回复后，消息仍会被投递到目标 handler。因此接收方的 `handleMessage` 必须显式处理该消息类型。

### 通道三：LLM I/O (`ILLMProvider`)

```
Agent → ILLMProvider.chat() → DeepseekProvider / OpenAIProvider
```

- `chat(options): ChatResponse` — 单次调用
- `chatStream(options): AsyncIterable<string>` — 流式
- `estimateTokens(text): number` — 供 Compactor 判断
- `contextWindow: number` — 模型窗口大小

### 通道四：Agent 创建 (`IAgentFactory`)

```
Iterator → IAgentFactory.createSubject(config) → SubjectAgent
Subject  → IAgentFactory.createEntity(config)  → EntityAgent
```

- `config` 中的 `parentIteratorId` / `parentSubjectId` 是**字符串**，不是对象引用
- 工厂负责构造 `ScopedKVStore`（基于 `authorizedKeys`）并注入
- `createEntity()` 时传入的 `worldStore` 必须是真实 `IWorldKVStore`，不能是 `ScopedKVStore`

## 4. 关键数据流

### 4.1 完整推演流程

```
World.start(initialWorldState?, worldRules?)
  → IteratorAgent.startSimulation(config)
    → Phase 1: buildInitialWorld()
        → 仅在 config.worldRules 存在时执行
        → LLM 调用 ITERATOR_BUILD_WORLD_PROMPT，注入 rules 全文
        → 生成 worldview.*, entity.*, global.* → 写入 KV
        → 持久化 worldview.rules.content 到 KV（供后续 expand 和存档使用）
        → 初始化 global.lastEvaluationTick=0, global.consecutiveStableTicks=0, global.tick=0
    → Phase 2: while (loop < maxLoops && !aborted):
        → global.tick++ (每次循环递增)
        → evaluateWorld()  [LLM 四驱动分析 KV → {shouldCreateEvent, triggerType, reasoning, suggestedEventDirection}]
            → 四驱动机制（优先级递减）:
              1. 因果链驱动 (Causal)   — 上一 Tick 的实体行动产生未解决冲突
              2. 状态阈值触发 (Threshold) — 全局/局部变量越过临界点
              3. 时间/周期驱动 (Temporal) — 世界时间线到达特定节点
              4. 随机/混沌注入 (Stochastic) — 稳态过久时 ~20% 概率随机扰动
            → 活跃 Subject > 0 时跳过评估
            → LLM 失败时 fail open（默认创建事件）
        → if shouldCreateEvent:
            → expandWorld(suggestedEventDirection)  [LLM 生成 newEntries + newEvent]
                → 每次调用从 KV 读取 worldview.rules.content 注入 Prompt
                → suggestedEventDirection 注入 Prompt 引导事件方向
            → dispatchEvent()
                → factory.createSubject()
                → subject.initialize()
                → bus.send('event.dispatch')
                  → SubjectAgent.runEventLoop()
                      → while (turn < maxTurns):
                          → analyzeEvent()          [LLM → nextActor + affectedKV]
                          → callEntity(nextActor)
                              → factory.createEntity()
                              → bus.request('entity.request')
                                → EntityAgent.handleRequest()
                                    → LLM → entity.action
                              → return payload
                          → simulateOutcome(action)  [LLM → outcome + affectedKV]
                          → pushIntelToAffectedEntities()  ['entity.intel' → 受影响的已注册实体]
                          → reportProgress()         ['event.report']
                      → reportCompletion()            ['event.completed']
                → Iterator.handleMessage('event.completed')
                    → 应用 affectedKV → 记录到 KV
                    → 向其余活跃 Subject 推送 'event.intel'（最新动向）
            → 重置 consecutiveStableTicks = 0
        → else (!shouldCreateEvent):
            → 递增 consecutiveStableTicks
            → 更新 global.consecutiveStableTicks
            → 无活跃 Subject 时延长休眠至 5 秒（世界真正稳态）
```

### 4.2 Player 模式特有流程

```
SubjectAgent → bus.request('entity.request', to='entity.player')
  → PlayerAgent.handleMessage('entity.request')
      → LLM 生成 3 个选项 → CLI 展示 → 玩家输入
      → bus.send('entity.action') [玩家选中的行动]
```

PlayerAgent 复刻了 EntityAgent 的 I/O 行为（相同的消息类型），但行动来源是 CLI 输入而非 LLM。

## 5. 关键设计决策与陷阱

### 5.1 normalizeEntityId()

LLM 返回的 entity ID 可能带 `entity.` 前缀（如 `entity.player`），但 KV key 是 `entity.player.name`。如果代码再加前缀 → `entity.entity.player.name` → 读不到数据 / 权限不匹配。

**所有涉及 entity ID 构造 KV key 的地方**都必须先 `normalizeEntityId()`。

### 5.2 affectedKV 写入容错

LLM 会自由生成 KV key（如 `mine.black_crystal_discovered`），超出 Subject 的 `authorizedKeys` 范围。使用 `trySet()` 而非 `set()` — 越权 key 跳过 + warn，不崩溃。

### 5.3 entity.action 不能静默忽略

设计稿明确要求 Subject Agent "实时输入Entity Agents并读取输出"。`entity.action` 在 SubjectAgent.handleMessage 中必须记录日志并更新上下文。

### 5.4 messageBus.request() 的双重投递

`request()` 通过 correlationId 捕获回复 → resolve promise，然后消息也被投递到 handleMessage。接收方必须在 handleMessage 中显式处理该消息类型。

### 5.5 IteratorAgent.abort()

`startSimulation()` 中有 `while` 循环。`/menu` 命令需要通过 `abort()` 中断循环。`while` 条件中检查 `!this.aborted` 标志。

### 5.6 Prompt 约束 LLM 的 KV 输出

所有返回 `affectedKV` 的 Prompt 都注入了 `{authorizedKeys}` 占位符，告知 LLM 可用的 key 前缀。但 Prompt 约束是软性的——仍需 `trySet()` 兜底。

### 5.7 worldRules 驱动的世界生成

`.md` 世界文件不再解析为固定 KV 值，而是作为 **规则约束** 全文传给 Iterator：

```
.md 文件 → world-loader → raw rules 字符串 → SimulationConfig.worldRules
  → Iterator.buildInitialWorld() → LLM 根据 rules 生成随机世界
  → worldview.rules.content 持久化到 KV
  → expandWorld() 每次从 KV 读取 rules 注入 Prompt
```

**关键设计：**
- **差异化生成**：每次 `buildInitialWorld()` 独立调用 LLM，同一 rules 产生不同世界
- **持续约束**：`expandWorld()` 从 KV 读取 `worldview.rules.content`（而非 `this.worldRules`），确保存档恢复后 rules 仍可访问
- **向后兼容**：`initialWorldState`（硬编码预设）在 `worldRules` 缺失时照常工作；两者可共存
- **兜底处理**：`buildInitialWorld()` LLM 调用失败时，推演从现有状态继续（不崩溃）
- **无强制玩家实体**：引擎不强制世界包含 "player" 实体——实体 ID 由 LLM 自拟。玩家/主角实体由世界规则（.md 文件）定义驱动（Prompt 要求"规则中定义了玩家/主角实体必须按规则生成"）。Player 模式依赖世界规则中声明 `ID: player` 的实体（demo 的世界文件均已声明）

### 5.8 存档恢复后的 worldRules

存档序列化时 `worldview.rules.content` 在 `kvState` 中，反序列化后自动恢复。`expandWorld()` 始终从 `worldStore.get('worldview.rules.content')` 读取，因此存档恢复后 rules 约束不丢失。

### 5.9 日志策略与主循环防静默

**所有 LLM 调用前必须有 `logger.info` 级别的日志**，确保用户在终端看到引擎正在做什么，避免长时间静默（LLM API 调用可能耗时 10-60+ 秒）。关键日志点：

| Agent | 位置 | 日志 |
|-------|------|------|
| Iterator | `evaluateWorld()` | `正在进行世界状态评估 (LLM, 四驱动机制)...` |
| Iterator | `evaluateWorld()` 结果 | `触发事件创建 \| 类型: {triggerType} \| {reasoning}` |
| Iterator | `evaluateWorld()` 结果 | `世界处于稳态，无事件触发 \| 连续稳态: N Tick` |
| Iterator | `expandWorld()` | `正在扩充世界状态 (LLM)...` |
| Iterator | 主循环迭代 | `=== 第 N/100 轮 ===` |
| Iterator | 等待 Subject | `世界不稳定，等待 N 个活跃 Subject 完成...` |
| Subject | `analyzeEvent()` | `分析事件状态 (LLM)...` |
| Subject | `callEntity()` | `调用实体 "xxx" → 等待行动决策...` |
| Subject | `simulateOutcome()` | `模拟推演 "xxx" 的行动结果 (LLM)...` |
| Subject | 回合迭代 | `--- 第 N/M 回合 ---` |
| Entity | `handleRequest()` | `生成 "xxx" 的行动决策 (LLM)...` |
| Subject | `analyzeEvent()` 结果 | `事件分析结果: nextActor=..., isComplete=...` |
| Subject | `callEntity()` 结果 | `实体 "xxx" 行动: ..., 目标: ..., 强度: ...` |
| Subject | `simulateOutcome()` 结果 | `推演结果: ..., 影响实体: [...]` |
| Subject | `runEventLoop()` 每回合 | `回合N 完成: xxx → action → outcome` |
| Entity | `handleRequest()` 结果 | `"xxx" 决策: action, 目标, 强度, 理由` |
| Entity | `loadContext()` | `"xxx" 从 KV 恢复了 N 条上下文消息` |
| Entity | `loadContext()` 失败 | `"xxx" 上下文恢复失败:` |
| Entity | `saveContext()` 失败 | `"xxx" 上下文持久化失败: 写入权限不足` |

**主循环防 CPU 空转**：`startSimulation()` 中当 `activeSubjects.size > 0` 时，主循环加入 2 秒 `setTimeout` 延时，避免 Iterator 在等待 Subject 完成事件推演期间 CPU 空转。当世界处于真正稳态（`!shouldCreateEvent` 且无活跃 Subject）时，延长休眠至 5 秒。`expandWorld()` 每次从 KV 读取 `worldview.rules.content` 注入 Prompt，确保存档恢复后 rules 约束不丢失。

**日志级别默认使用 `info`**（`Logger` 构造函数），可通过 `LOG_LEVEL` 环境变量覆盖（如 `LOG_LEVEL=debug` 显示 debug 日志）。所有周期性/进度类日志必须使用 `info` 级别（含 `event.report` / `entity.intel` 的接收日志）。

### 5.10 四驱动事件触发机制

Iterator 通过四种驱动机制主动发现/创造事件契机（优先级递减）：

1. **因果链驱动 (Causal Resolution)** — 上一 Tick 的实体行动是否产生未解决的冲突或连锁反应
2. **状态阈值触发 (Threshold Trigger)** — 全局/局部变量是否越过关键临界点
3. **时间/周期驱动 (Temporal/Periodic Trigger)** — 世界时间线是否到达特定节点
4. **随机/混沌注入 (Stochastic Injection)** — 稳态过久时的低概率随机扰动（~20%）

**LLM vs 代码职责分离：**

| 决策层 | 负责内容 |
|--------|---------|
| **LLM** | 定性分析：因果链检测、阈值跨越检测、时间/周期触发判断、事件方向建议（`suggestedEventDirection`） |
| **代码** | 定量决策：首 Tick 强制创建事件、随机注入概率（`Math.random() < 0.2`，连续稳态 ≥5 Tick）、Fail-open 兜底 |

IMPORTANT: LLM 不可信于随机二元决策——它总是倾向于回答"否"以避免承担责任。因此随机注入的概率判断必须由代码层完成。

`evaluateWorld()` 的完整决策流程：

```
LLM 评估 (定性分析)
  ↓
代码层覆盖 1: currentTick===1 && lastEventTick===0 → 强制触发 (temporal)
  ↓
代码层覆盖 2: consecutiveStableTicks>=5 && Math.random()<0.2 → 随机注入 (stochastic)
  ↓
最终决定
```

```typescript
interface EvaluationResult {
  shouldCreateEvent: boolean;
  triggerType: 'causal' | 'threshold' | 'temporal' | 'stochastic' | 'none';
  reasoning: string;
  suggestedEventDirection?: string;
}
```

**关键设计：**
- **活跃 Subject 优先**：`activeSubjects.size > 0` 时跳过评估，不创建新事件
- **Fail open**：LLM 评估失败时默认 `shouldCreateEvent: true`（而非阻止推演）
- **稳态追踪**：通过 `global.consecutiveStableTicks` 和内存计数器跟踪连续稳定 Tick，供随机注入机制参考
- **方向引导**：`suggestedEventDirection` 从评估阶段传递到 `expandWorld()`，注入 Prompt 引导 LLM 生成符合触发类型的事件；LLM 必须始终提供此字段（即使 `shouldCreateEvent=false`），因为代码层可能覆盖
- **首 Tick 强制事件**：世界构建后 Tick 1 必定创建事件，避免"新世界无事可分析"的死锁
- **引擎根据最终 `shouldCreateEvent` 决定是否调用 `expandWorld()` 创建事件**

### 5.11 Entity 上下文持久化

EntityAgent 的 LLM 对话上下文（`contextMessages`）在每次行动生成后自动持久化到世界 KV 状态中：

**持久化密钥：** `entity.<entityId>.context` — 存储为 JSON 字符串化的 `ChatMessage[]`

**生命周期：**
1. **初始化恢复**：`EntityAgent.initialize()` 调用 `loadContext()`，从 KV 读取 `entity.<id>.context` 并恢复到 `contextMessages`
2. **行动后保存**：`handleRequest()` 中，LLM 行动生成完成（成功或失败）后，调用 `saveContext()` 将当前 `contextMessages` 写入 KV
3. **存档/读档**：`entity.<id>.context` 是普通 KV 对，随 `World.serialize()` / `World.deserialize()` 自动序列化和恢复

**设计要点：**
- Entity 每次被 `SubjectAgent.callEntity()` 创建时，`AgentFactory.createEntity()` 调用 `agent.initialize()`，触发上下文恢复
- 同一 Entity 在不同回合/事件中被多次调用时，其历史行动记忆通过 KV 持久化得以保留
- 写入使用 `trySet()` 容错模式：如果 KV 实例不可写或 key 超出授权范围，静默跳过并记录警告
- `entity.<id>.context` 在 Entity 的 `authorizedKeys`（`entity.<id>.**`）范围内，正常通过权限校验

### 5.12 Compactor 自动发现动态 Agent

CompactorAgent 监控的 Agent 列表不再依赖外部一次性传入。每次 `checkAndCompact()` 检查时，会自动通过 `IAgentFactory.getCreatedAgents()` 发现推演过程中动态创建的新 Agent（Subject、Entity 等），确保所有 Agent 的上下文都能被监控和压缩。

**关键设计：**
- `IAgentFactory` 接口声明了 `getCreatedAgents(): IAgent[]` 和 `getAgent(id: string): IAgent | undefined`
- `CompactorAgent.syncAgentsFromFactory()` 在每次压缩检查前调用，将工厂中的 agent 同步到 `registeredAgents`
- `startMonitoring()` 的 `agents` 参数变为可选（引擎调用时不传，完全依赖工厂自动发现）
- 重复启动保护：`if (this.timer) return`
- 自身排除：同步时跳过 `agent.id === this.id`
- 自动清理：每次检查前过滤掉 `completed` 和 `error` 状态的 agent
- **双向同步**：`syncAgentsFromFactory()` 既发现工厂中新出现的 agent，也剔除已从工厂移除的 agent（如死亡移除的 Entity，见 §5.17）。经 `startMonitoring(agents)` 参数补种但不在工厂登记表中的 agent 会在下轮同步被剔除（引擎/demo 均不使用该参数）
- 经 `registerAgentInstance()` / `createAgent()` 挂载的外部/自定义 Agent 同样进入 `createdAgents`，被自动发现（见 §5.16）

### 5.13 intel 通道（最新动向 / 情报推送）

设计稿要求 Iterator "提供最新动向"、Entity "接受最新情报"。两条推送通道的发送时机：

| 通道 | 方向 | 发送时机 | payload |
|------|------|---------|---------|
| `event.intel` | Iterator → Subject | 收到某事件的 `event.completed` 后，向**其余活跃 Subject** 推送该事件的完成摘要（当前单 Subject 约束下少触发，多 Subject 并发时生效） | `{ update: string }` |
| `entity.intel` | Subject → Entity | 每回合 `simulateOutcome()` 后，向 `affectedEntities` 中**已在消息总线注册**的实体推送推演结果 | `{ situation: string }` |

**接收方行为（Rule 3 可观测性）：**
- Subject 收到 `event.intel` → 追加到 `eventProgress`
- Entity 收到 `entity.intel` → `addToContext('user', '[情报更新] ...')` + `saveContext()`（随上下文持久化到 KV）+ info 日志

### 5.14 上下文压缩闭环

压缩流程的完整闭环（此前存在两处断裂，已修复）：

```
Compactor 检测超阈值 → LLM 生成摘要
  → send('compact.request', {action:'replace_context', newContext})
    → 目标 Agent.replaceContext(recentMessages, summary)
    → 目标回复 'compact.completed' → Compactor 显式处理（info 日志确认）
  → 之后目标 Agent 的每次 callLLM()：
    contextSummary 存在时自动拼入 system prompt
    （"## 历史上下文摘要（此前对话已被压缩）"）
```

**关键设计：**
- **摘要必须回注 LLM**：`BaseAgent.callLLM()` 将 `contextSummary` 拼接进 systemPrompt——否则压缩等于删除历史
- **回执必须处理**：Compactor 的 `handleMessage` 有显式 `compact.completed` case；否则回执落入 default → 产生虚假 `system.error` 往返
- `compact.request` 无 `targetId` 时记录 warn（不静默忽略）

### 5.15 引擎控制接口、配置流转与优雅关闭

**控制接口（`src/core/IAgentControl.ts`）**：GalNextEngine 是组合根，需要驱动 Agent 生命周期（推演启动/中断、监控启停）。这些方法不属于消息契约，通过专用控制接口暴露，避免强转具体类：
- `IIteratorControl { startSimulation(config), abort() }` — IteratorAgent 实现
- `ICompactorControl { startMonitoring(), stopMonitoring() }` — CompactorAgent 实现

**配置流转**：`.env`（`MAX_ITERATOR_LOOPS` / `MAX_SUBJECT_TURNS` / `CONTEXT_THRESHOLD_TOKENS`）→ `loadConfig()` → `GalNextEngine.appConfig` → `SimulationConfig` → 各 Agent 构造配置（`IteratorConfig.maxLoops/maxSubjectTurns`、`CompactorConfig.contextThresholdTokens`）。Iterator 派发事件时将 `maxSubjectTurns` 传给 `SubjectConfig.maxTurns`。

**优雅关闭**：推演结束后（`startSimulation()` 返回），引擎通过 `messageBus.broadcast({ type: 'system.shutdown', from: 'engine' })` 广播关闭。各 Agent 在 `system.shutdown` handler 中自行清理（Compactor 停止定时器）。`abort()` 仍是标志位（立即中断主循环），广播负责后续清理。

**System/User Prompt 分离**：所有 `callLLMJSON` 调用点使用简短的角色定义 system prompt（`ITERATOR_SYSTEM_PROMPT` / `SUBJECT_SYSTEM_PROMPT` / `COMPACTOR_SYSTEM_PROMPT`），数据承载的完整模板仅作为 user prompt 发送。禁止 `callLLMJSON(userPrompt, userPrompt)` 双发模式（input token 翻倍）。

### 5.16 运行时 Agent 类注册与实例挂载

引擎不再要求新增 Agent 类型必须修改工厂源码。消费方可在运行时注册自定义 Agent 类，或直接挂载外部构造的实例。

**Factory 层（`IAgentFactory`，`AgentFactory` 实现）：**

| 方法 | 职责 |
|------|------|
| `registerAgentClass(type, ctor)` | 注册自定义 Agent 类（`type → AgentConstructor` 注册表）。与内建四种同名或重复注册时 warn 后覆盖；内建 `create*` 方法不受影响 |
| `createAgent(type, config)` | 实例化已注册的类：构造 `ScopedKVStore`（`writable` 默认 true，支持 `writableKeys` 读宽写窄）→ 总线去重注册 → 登记 `createdAgents` → `await initialize()`。未注册类型抛错。`config.id` 缺省时生成 `<type>_<uuid8>` |
| `registerAgentInstance(agent)` | 仅登记外部构造的 `IAgent` 实例到 `createdAgents`（Compactor 可发现、`getAgent()` 可查询）；总线注册与 initialize 由组合根编排 |

**Engine 层（`GalNextEngine`）：**

| 方法 | 职责 |
|------|------|
| `getFactory(): IAgentFactory` | 暴露工厂接口（不暴露具体类） |
| `registerAgentClass(type, ctor)` | 委托 factory |
| `createAgent(type, EngineAgentConfig)` | 自动注入 `llmProvider/messageBus/worldStore` 后委托 `factory.createAgent`（`EngineAgentConfig = Omit<CustomAgentConfig, 基础设施三项>`） |
| `registerAgent(agent, opts?)` | **完整挂载**：`factory.registerAgentInstance` + 总线注册 + 默认 `initialize()`（`{ initialize: false }` 跳过）。挂载后参与 Compactor 监控 |
| `registerHandler(id, handler)` | **轻量挂载**：仅总线注册。适用于只实现 `IMessageHandler` 的对象（如 CLI PlayerAgent），不进工厂、不参与 Compactor 监控 |

**关键设计：**
- `AgentType` 放宽为 `'iterator' | 'subject' | 'entity' | 'compactor' | (string & {})`——自定义类型名任意字符串，内建字面量保留补全（全代码库中 AgentType 仅作标签，无 switch/比较，放宽安全）
- 自定义类的构造签名固定为 `(deps: AgentDependencies, config: CustomAgentConfig)`；额外参数经 `config.params: Record<string, unknown>` 传递——避免自定义类收窄 config 参数类型引发 strictFunctionTypes 逆变不兼容
- factory 不持有 messageBus 引用（各 create 的 bus 均来自 config），因此实例挂载的总线注册/initialize 在引擎（组合根）编排，`registerAgentInstance` 只做登记
- 卸载走对称路径：`factory.removeAgent(id)`（仅登记表）与 `engine.unregisterAgent(id)`（shutdown + 总线注销 + 登记移除），见 §5.17
- 实际消费者示例：demo 的 NovelistAgent（`demo/cli/NovelistAgent.ts`）经 `registerAgentClass('novelist', ...)` + `createAgent` 挂载，订阅总线消息（素材队列 + 串行 writer，订阅回调只入队——总线对订阅者是 await 的）实时把推演写成小说，保存到 `demo/novels/`

### 5.17 角色死亡移除与 Agent 卸载

**死亡移除链路**（LLM 定性判死 / 代码定量执行的既有分工）：

```
Subject simulateOutcome LLM 输出 deadEntities（明确致死/永久退场才列出，重伤/昏迷不算）
  → SubjectAgent.recordDeadEntities()：归一化累积 + eventProgress 追加 [死亡] 标记（analyze LLM 可见）
  → 事件内三重守卫：
      · callEntity() 代码守卫：死者拒绝调用（deadEntities 集合 或 KV status=dead）
      · SUBJECT_ANALYZE_PROMPT 约束：死者不得作为 nextActor
      · pushIntelToAffectedEntities()：死者不再接收情报
  → reportCompletion()：event.completed payload 携带 deadEntities（所有完成路径全覆盖）
  → IteratorAgent.removeDeadEntity(id, eventId)：
      1. KV 标记 entity.<id>.status = 'dead'（幂等）
      2. agent.shutdown()（try/catch 容错）→ messageBus.unregister()（拒绝 pending 请求）→ factory.removeAgent()
      3. info 日志 [死亡移除] + addToContext（Rule 3 可观测）
  → Compactor 下轮 syncAgentsFromFactory() 双向同步时剔除监控
```

**KV 策略：标记保留档案**——不删除 `entity.<id>.*` keys，name/background/relation 等保留为世界史料（relation 不悬空，剧情可引用亡者）；`entity.<id>.context` 同样保留（若世界规则允许复活，记忆自然恢复）。

**死者复现守卫（代码定量兜底，防 LLM 仍点名死者）：**
- `IteratorAgent.dispatchEvent()`：过滤 `involvedEntities` 中 KV status=dead 的实体（warn 日志）；若全员已死则跳过派发
- `ITERATOR_EXPAND_PROMPT` 约束：dead 实体不得进入 `newEvent.involvedEntities`（可引用遗产/影响，或新增实体）

**引擎卸载 API**（与 registerAgent/registerHandler 对称）：
`engine.unregisterAgent(id, opts?: { shutdown?: boolean }): Promise<boolean>` —— 默认 shutdown（工厂中存在时）+ 总线注销 + 工厂登记移除；对 `registerHandler` 挂载的轻量 handler 同样有效（跳过 shutdown）。

**溯源说明**：`design.md`（原始设计稿）对实体生命周期终结空白，本机制为实现层扩展，仅记录于本文档。

## 6. 扩展指南

### 新增 LLM Provider
1. 实现 `ILLMProvider` 接口
2. 在 `LLMProviderFactory.create()` 中添加 case
3. 无需修改任何其他文件

### 新增 Agent 类型

**路径 A：运行时注册（推荐，无需修改引擎源码，见 §5.16）**
1. 继承 `BaseAgent`，实现 `getAgentType()`（返回自定义类型名）、`handleMessage()`
2. `engine.registerAgentClass('mytype', MyAgent)` 注册
3. `engine.createAgent('mytype', { authorizedKeys, params })` 实例化；或自行构造后 `engine.registerAgent(instance)` 挂载

**路径 B：内建（修改引擎源码，适用于核心层级 Agent）**
1. 继承 `BaseAgent`
2. 实现 `getAgentType()`, `handleMessage()`
3. 在 `AgentFactory` 中添加 `createXxx()` 方法
4. 在 `IAgentFactory` 接口中添加对应方法签名
5. 定义新的 `MessageType`（如果需要新的消息类型）

### 新增消息类型
1. 在 `src/core/types.ts` 的 `MessageType` 中添加
2. 在发送方和接收方的 `handleMessage` 中添加 case
3. 更新本文档的 2.3 节

### 新增世界预设

1. 在 `demo/worlds/` 下创建 `.md` 文件
2. 格式：以 `# 世界名称` 开头，内容为世界构建规则（流派约束、命名规范、角色塑造原则等）
3. 启动时自动发现，**每次运行由 LLM 根据规则生成不同的世界实例**
4. 如需固定预设，在 `world-presets.ts` 中添加 KV 常量和 `data` 字段

## 7. 存档格式

```typescript
interface SerializedWorld {
  version: number;           // 格式版本号
  timestamp: number;         // 保存时间戳
  kvState: Record<string, unknown>;  // 完整 KV 快照
  agents: SerializedAgent[];         // 预留字段（当前恒为空数组）
  messageLog: SerializedMessage[];   // 预留字段（当前恒为空数组）
}
```

存档通过 `World.serialize()` 生成，通过 `World.deserialize()` 恢复。

**当前实际行为**：仅序列化 KV 状态（`kvState`）。`agents` / `messageLog` 是预留字段，尚未实现 Agent 实例重建。Agent 上下文的持久化现状：
- **Entity**：上下文经 `entity.<id>.context` KV 键间接持久化（见 §5.11），读档后实体记忆完整恢复
- **Iterator / Subject / Compactor**：上下文不持久化，读档后从 KV 状态冷启动（世界状态完整，但 Agent 对话历史丢失）
