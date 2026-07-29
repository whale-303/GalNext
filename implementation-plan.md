# GalNext 实现思路

## 1. 总体架构

### 1.1 分层设计

```
┌─────────────────────────────────────────┐
│              Demo Layer (/demo)          │
│  Player Mode (交互)  │  Auto Mode (自动)  │
├─────────────────────────────────────────┤
│           Application Layer (/src)       │
│  ┌─────────┐ ┌──────────┐ ┌──────────┐  │
│  │Iterator │ │ Subject  │ │ Entity   │  │
│  │ Agent   │ │ Agent    │ │ Agent    │  │
│  └────┬────┘ └────┬─────┘ └────┬─────┘  │
│       └───────────┼────────────┘         │
│                   │                      │
│  ┌────────────────┴──────────────────┐   │
│  │       AgentMessageBus             │   │
│  │   (观察者模式 / 中介者模式)         │   │
│  └───────────────────────────────────┘   │
│                                          │
│  ┌──────────────┐  ┌──────────────────┐  │
│  │ Compactor    │  │ World (KV Store) │  │
│  │ Agent        │  │ + 序列化/反序列化  │  │
│  └──────────────┘  └──────────────────┘  │
├─────────────────────────────────────────┤
│           Infrastructure Layer           │
│  ┌──────────────────────────────────┐   │
│  │        LLMProvider Factory        │   │
│  │  Deepseek │ OpenAI │ Anthropic... │   │
│  └──────────────────────────────────┘   │
│  ┌────────────┐  ┌──────────────────┐   │
│  │  Config     │  │  Logger / Utils  │   │
│  └────────────┘  └──────────────────┘   │
└─────────────────────────────────────────┘
```

### 1.2 核心设计原则

1. **依赖倒置**：所有类之间的调用基于抽象接口，不依赖具体实现
2. **依赖注入**：Agent 不自行创建依赖，由外部注入 IWorldKVStore、ILLMProvider 等
3. **单一职责**：每个 Agent 只负责一个层级的推演逻辑
4. **开闭原则**：新增 LLM Provider 或 Agent 类型无需修改已有代码

---

## 2. ⭐ Agent I/O 抽象化（核心设计重点）

这是整个引擎最重要的架构决策。每个 Agent 拥有 **三条 I/O 通道**，每条通道都通过抽象接口隔离，Agent 之间**绝不直接持有对方的引用**。

### 2.1 Agent I/O 全景图

```
                        ┌─────────────────────────┐
                        │     IWorldKVStore        │  ← 通道一：世界状态读写
                        │  (权限受 authorizedKeys   │
                        │   动态约束)               │
                        └─────┬───────┬───────┬─────┘
                              │       │       │
              ┌───────────────┼───────┼───────┼───────────────┐
              │               │       │       │               │
              ▼               ▼       ▼       ▼               ▼
         ┌─────────┐    ┌──────────┐  ┌──────────┐   ┌──────────────┐
         │Iterator │    │ Subject  │  │ Entity   │   │  Compactor   │
         │ Agent   │    │ Agent    │  │ Agent    │   │  Agent       │
         └────┬────┘    └────┬─────┘  └────┬─────┘   └──────┬───────┘
              │              │             │                │
              │    ┌─────────┼─────────────┼────────────────┘
              │    │         │             │
              ▼    ▼         ▼             ▼
         ┌──────────────────────────────────────────┐
         │          IAgentMessageBus                 │  ← 通道二：Agent 间通信
         │   (点对点消息 + 类型化事件订阅)             │
         └──────────────────────────────────────────┘

         ┌──────────────────────────────────────────┐
         │          ILLMProvider                     │  ← 通道三：AI 调用
         │   (chat / chatStream / estimateTokens)   │
         └──────────────────────────────────────────┘

         ┌──────────────────────────────────────────┐
         │       IAgentFactory                      │  ← 通道四：Agent 创建
         │   (createIterator / createSubject /       │
         │    createEntity / createCompactor)        │
         └──────────────────────────────────────────┘
```

**核心约束**：
- 任何 Agent 都不持有另一个 Agent 的实例引用 —— 只持有 `IAgentMessageBus` 的引用
- 任何 Agent 都不直接操作 KV Map —— 只通过 `IWorldKVStore` 接口，且受 `authorizedKeys` 约束
- 任何 Agent 都不关心 LLM 是哪个厂商 —— 只通过 `ILLMProvider` 接口调用
- Agent 的创建不通过 `new` —— 只通过 `IAgentFactory` 抽象工厂

### 2.2 通道一：KV I/O — 权限受限的世界状态访问

这是 Agent 读取/写入世界状态的**唯一入口**。每个 Agent 持有的不是裸 `IWorldKVStore`，而是一个**带权限过滤的代理（ScopedKVStore）**。

```typescript
// ========== 基础 KV 存储接口 ==========
interface IWorldKVStore {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): boolean;
  has(key: string): boolean;
  keys(): IterableIterator<string>;

  // 序列化 / 反序列化
  serialize(): SerializedWorld;
  deserialize(data: SerializedWorld): void;
}

// ========== 权限受限的 KV 视图（Agent 实际持有的对象） ==========
interface IScopedKVStore {
  // 只能读取 authorizedKeys 范围内的 key
  get<T>(key: string): T | undefined;

  // 只能读取 authorizedKeys 范围内的所有 KV
  getAccessibleState(): Record<string, unknown>;

  // 写操作（Iterator/Subject/Compactor 有写权限；Entity 只读）
  set?(key: string, value: unknown): void;
  delete?(key: string): boolean;
}

// ========== 权限过滤器实现（代理模式 / Proxy Pattern） ==========
class ScopedKVStore implements IScopedKVStore {
  constructor(
    private readonly worldStore: IWorldKVStore,
    private readonly authorizedKeys: string[],     // 如 ['entity.A.*', 'worldview.magic']
    private readonly writable: boolean = false      // Entity Agent 为 false
  ) {}

  get<T>(key: string): T | undefined {
    if (!this.isAuthorized(key)) {
      throw new AccessDeniedError(`Key "${key}" 不在授权范围内`);
    }
    return this.worldStore.get<T>(key);
  }

  getAccessibleState(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const pattern of this.authorizedKeys) {
      // 按通配符前缀匹配
      for (const key of this.worldStore.keys()) {
        if (matchPattern(key, pattern)) {
          result[key] = this.worldStore.get(key);
        }
      }
    }
    return result;
  }

  set(key: string, value: unknown): void {
    if (!this.writable) throw new AccessDeniedError('该 Agent 无写入权限');
    this.worldStore.set(key, value);
  }

  private isAuthorized(key: string): boolean {
    return this.authorizedKeys.some(pattern => matchPattern(key, pattern));
  }
}
```

**设计要点**：
- **ScopedKVStore 是一个代理（Proxy Pattern）**，不复制数据，而是对底层 IWorldKVStore 施加访问控制
- 每个 Agent 构造时注入其专属的 `IScopedKVStore`，由创建者（Iterator 或 Subject）决定其 `authorizedKeys` 和读写权限
- Entity Agent 的 `writable = false` —— 实体只能观察世界，不能直接修改世界状态（行动通过 Subject 推演后写回）
- Compactor 需要遍历 Agent 的 `authorizedKeys` 来决定压缩时提取哪些 KV —— 这也是通过接口获取，不是直接翻 Agent 内部状态

### 2.3 通道二：Message I/O — 类型化消息总线

Agent 之间**绝不直接调用方法**。所有通信走 MessageBus，发送方只知道接收方的 `agentId`（字符串），不知道对方的具体类型。

```typescript
// ========== 消息结构（严格的类型化设计） ==========
interface AgentMessage {
  readonly from: string;       // sender agentId
  readonly to: string;         // receiver agentId（点对点）或 '*'（广播）
  readonly type: MessageType;
  readonly payload: unknown;
  readonly timestamp: number;
  readonly correlationId?: string;  // 用于请求-响应配对
}

// 按设计稿定义的 Agent 间通信语义，设计具体的消息类型：
type MessageType =
  // Iterator → Subject
  | 'event.dispatch'      // 派发事件给 Subject（payload: { eventId, description, authorizedKeys }）
  | 'event.intel'         // 向 Subject 推送最新动向（payload: { update }）

  // Subject → Iterator
  | 'event.report'        // 向 Iterator 上报事态（payload: { eventId, outcome, affectedKV }）
  | 'event.completed'     // 事件结束通知（payload: { eventId, summary }）

  // Subject → Entity
  | 'entity.intel'        // 向 Entity 推送情报（payload: { situation, accessibleKV? }）
  | 'entity.request'      // 要求 Entity 生成行动（payload: { promptContext }）

  // Entity → Subject
  | 'entity.action'       // Entity 上报行动（payload: { action, reasoning, target }）

  // Compactor → 任意 Agent
  | 'compact.request'     // 请求压缩某 Agent 的上下文
  | 'compact.completed';  // 压缩完成通知

// ========== 消息总线接口 ==========
interface IAgentMessageBus {
  // 生命周期
  register(agentId: string, handler: IMessageHandler): void;
  unregister(agentId: string): void;

  // 点对点发送
  send(message: AgentMessage): Promise<void>;

  // 广播（发给所有注册的 Agent）
  broadcast(message: Omit<AgentMessage, 'to'>): Promise<void>;

  // 类型化事件订阅（观察者模式）
  // Agent 不关心消息从哪来，只关心消息类型
  on(type: MessageType, handler: MessageHandler): void;
  off(type: MessageType, handler: MessageHandler): void;

  // 请求-响应模式（用于同步等待回复）
  request(message: AgentMessage, timeoutMs: number): Promise<AgentMessage>;
}

type MessageHandler = (msg: AgentMessage) => Promise<void>;

interface IMessageHandler {
  handleMessage(msg: AgentMessage): Promise<void>;
}
```

**设计要点**：
- **发送方不知接收方类型**：Iterator 发送 `event.dispatch` 时只知道目标 `agentId` 是一个字符串，不知道对方是 `SubjectAgent` 还是 `MockSubjectAgent`
- **接收方不知发送方类型**：通过 `on('event.dispatch', handler)` 订阅，handler 只拿到 `AgentMessage`，不感知发送方是谁
- **MessageType 枚举是 I/O 契约**：新增 Agent 通信场景 = 新增 MessageType，不修改已有代码（开闭原则）
- **correlationId 支持异步请求-响应**：Subject 等待 Entity 行动时可以 `request()` + `await`

### 2.4 通道三：LLM I/O — 统一的 AI 调用接口

```typescript
interface ILLMProvider {
  readonly name: string;
  readonly model: string;

  chat(options: ChatOptions): Promise<ChatResponse>;
  chatStream(options: ChatOptions): AsyncIterable<string>;
  estimateTokens(text: string): number;       // 供 Compactor 使用
  readonly contextWindow: number;             // 供 Compactor 判断阈值
}

interface ChatOptions {
  systemPrompt: string;
  messages: Message[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';           // JSON 模式用于结构化输出
}

interface ChatResponse {
  content: string;
  tokensUsed: { input: number; output: number };
}
```

Agent 持有 `ILLMProvider` 的引用（通过构造函数注入），通过统一接口调用，不感知底层是 Deepseek 还是 OpenAI。

### 2.5 通道四：Agent 创建 I/O — 抽象工厂

Agent 不通过 `new` 创建其他 Agent。创建行为走抽象工厂：

```typescript
interface IAgentFactory {
  // 创建 Iterator（由 World 在启动时调用）
  createIterator(config: IteratorConfig): Promise<IAgent>;

  // 创建 Subject（由 Iterator 在派发事件时调用）
  // Iterator 指定 authorizedKeys 范围，工厂负责构造 ScopedKVStore 并注入
  createSubject(config: SubjectConfig): Promise<IAgent>;

  // 创建 Entity（由 Subject 在需要角色行动时调用）
  createEntity(config: EntityConfig): Promise<IAgent>;

  // 创建 Compactor（由 World 在启动时调用）
  createCompactor(config: CompactorConfig): Promise<IAgent>;
}

// ========== 配置对象（不暴露具体类名） ==========
interface SubjectConfig {
  eventId: string;
  eventDescription: string;
  authorizedKeys: string[];          // Iterator 划定该 Subject 可读的 KV 范围
  parentIteratorId: string;          // 用于消息路由，不是对象引用
  llmProvider: ILLMProvider;         // 注入
  messageBus: IAgentMessageBus;      // 注入
}

interface EntityConfig {
  entityId: string;
  entityName: string;
  background: string;
  values: string;
  authorizedKeys: string[];          // Subject 划定该 Entity 可读的 KV 范围
  parentSubjectId: string;           // 用于消息路由
  llmProvider: ILLMProvider;
  messageBus: IAgentMessageBus;
}
```

**设计要点**：
- `parentIteratorId` / `parentSubjectId` 是**字符串 ID**，不是对象引用 —— 子 Agent 通过 MessageBus 发送消息到该 ID
- 工厂负责构造 `ScopedKVStore`（基于 `authorizedKeys` 生成）并注入到新 Agent
- 换 Agent 实现（如 Mock 测试）只需换工厂，调用方代码零改动

### 2.6 I/O 抽象的数据流示意

以一次完整的 "Iterator 派发事件 → Subject 推演 → 回报" 为例：

```
Iterator                          MessageBus                    Subject
   │                                  │                            │
   │ 1. 判稳通过，需要创建 Subject      │                            │
   │ ──→ factory.createSubject({       │                            │
   │       authorizedKeys: [...],      │                            │
   │       parentIteratorId: "iter_1"  │                            │
   │     })                            │                            │
   │  ←── IAgent (subject_1)          │                            │
   │                                  │                            │
   │ 2. 发送事件（不直接调用 Subject 方法）│                            │
   │ ──→ bus.send({                   │                            │
   │       to: "subject_1",           │                            │
   │       type: 'event.dispatch',    │                            │
   │       payload: { eventId, desc } │                            │
   │     })                           │                            │
   │                                  │ ──→ subject_1              │
   │                                  │     handleMessage()        │
   │                                  │                            │
   │                                  │          Subject 内部推演... │
   │                                  │          通过 bus 调用 Entity│
   │                                  │                            │
   │                                  │ ←── bus.send({             │
   │                                  │       to: "iter_1",        │
   │                                  │       type: 'event.report',│
   │                                  │       payload: { outcome } │
   │                                  │     })                     │
   │  ←── handleMessage()             │                            │
   │ 3. 处理回报，更新 KV Store        │                            │
   │ ──→ scopedKVStore.set(...)       │                            │
```

**关键点**：Iterator 和 Subject 之间没有直接方法调用。所有交互是**异步消息**。这带来几个好处：
- Subject 可以换成任何实现了 `IMessageHandler` 的东西（测试 mock、远程 Agent、WebSocket 桥接）
- 消息可以被记录、重放、审计
- 存档时消息队列和 Agent 状态可以独立序列化

### 2.7 各 Agent 的 I/O 权限矩阵

| Agent | KV 读权限 | KV 写权限 | 可发送消息类型 | 可创建的子 Agent |
|-------|----------|----------|---------------|-----------------|
| **Iterator** | 全部 | 全部 | `event.dispatch`, `event.intel` | Subject |
| **Subject** | 由 Iterator 指定的 `authorizedKeys` | 指定范围内的 key | `event.report`, `event.completed`, `entity.intel`, `entity.request` | Entity |
| **Entity** | 由 Subject 指定的 `authorizedKeys` | **无**（只读） | `entity.action` | 无 |
| **Compactor** | 读取所有 Agent 的 `authorizedKeys` 列表 + 对应 KV | 可写 Agent 上下文摘要 | `compact.request`, `compact.completed` | 无 |

---

## 3. 核心接口定义

### 3.1 IAgent — Agent 统一契约

```typescript
interface IAgent extends IMessageHandler {
  readonly id: string;
  readonly type: AgentType;

  // 获取当前上下文（用于 Compactor 分析 —— 通过接口获取，不暴露内部数据结构）
  getContext(): AgentContext;

  // 获取该 Agent 的权限声明（Compactor 通过此接口获知需要压缩哪些 KV）
  getAuthorizedKeys(): string[];

  // 获取该 Agent 的 KV 访问器（Compactor 用来读取应压缩的 KV 数据）
  getKVStore(): IScopedKVStore;

  // 生命周期
  initialize(): Promise<void>;
  shutdown(): Promise<void>;
}

// Agent 不直接实现 IAgent，而是继承抽象基类，基类负责 I/O 管道连接
abstract class BaseAgent implements IAgent {
  protected readonly kvStore: IScopedKVStore;      // 注入的权限受限 KV
  protected readonly llmProvider: ILLMProvider;    // 注入的 LLM
  protected readonly messageBus: IAgentMessageBus;  // 注入的消息总线
  protected readonly factory: IAgentFactory;        // 注入的工厂（如需创建子 Agent）

  constructor(deps: AgentDependencies) {
    this.kvStore = deps.kvStore;
    this.llmProvider = deps.llmProvider;
    this.messageBus = deps.messageBus;
    this.factory = deps.factory;
  }

  // 子类只需实现业务逻辑，I/O 管道由基类管理
  abstract handleMessage(msg: AgentMessage): Promise<void>;
  abstract getContext(): AgentContext;
  abstract getAuthorizedKeys(): string[];
  abstract initialize(): Promise<void>;
  abstract shutdown(): Promise<void>;
}
```

### 3.2 Key 命名规范

| 前缀 | 含义 | 示例 |
|------|------|------|
| `worldview.` | 世界观设定 | `worldview.magic_system`, `worldview.technology_level` |
| `entity.<id>.` | 实体属性 | `entity.A.name`, `entity.A.background`, `entity.A.values` |
| `event.<id>.` | 事件记录 | `event.evt_001.description`, `event.evt_001.status` |
| `relation.<id1>.<id2>` | 实体间关系 | `relation.A.B` → `"敌对"` |
| `global.` | 全局状态 | `global.stability`, `global.timeline` |

---

## 4. Agent 实现细节

### 4.1 Iterator Agent（世界推演调度者）

**I/O 特征**：
- **KV 读写**：全局权限，读写所有 key；判稳时读取 `global.*` 和 `event.*`；扩充时写入新 `entity.*` 和 `worldview.*`
- **消息收发**：发送 `event.dispatch` / `event.intel` 给 Subject；接收 Subject 的 `event.report` / `event.completed`
- **子 Agent 创建**：通过 `IAgentFactory.createSubject()` 创建 Subject，指定 `authorizedKeys`

**核心循环**：
```
while (推演未终止) {
  1. 判稳 → 通过 ILLMProvider.chat() 分析 KV Store 中 global.stability
     ├── 稳定 → 扩充世界状态（通过 scopedKVStore.set() 写入新设定）
     │          通过 factory.createSubject() 创建 Subject
     │          通过 bus.send({ type: 'event.dispatch' }) 派发事件
     └── 不稳定 → 等待 bus.on('event.report') 收到活跃 Subject 回报
  2. 根据 Subject 回报通过 scopedKVStore.set() 更新世界状态
  3. 循环
}
```

**状态机**：
```
  ┌─────────┐    判稳通过    ┌──────────┐
  │ IDLE    │ ────────────→ │ EXPAND   │
  └─────────┘               └────┬─────┘
       ▲                         │ factory.createSubject()
       │    收到 event.report    ▼
       │               ┌──────────────┐
       └────────────── │ WAITING      │
                       └──────────────┘
```

### 4.2 Subject Agent（事件模拟器）

**I/O 特征**：
- **KV 读写**：只能访问 Iterator 指定的 `authorizedKeys` 范围；推演结果通过 `scopedKVStore.set()` 写回
- **消息收发**：接收 Iterator 的 `event.dispatch` / `event.intel`；发送 `event.report` 给 Iterator；发送 `entity.request` 给 Entity；接收 Entity 的 `entity.action`
- **子 Agent 创建**：通过 `IAgentFactory.createEntity()` 按需创建 Entity

**核心循环**：
```
while (事件未结束) {
  1. 通过 scopedKVStore.getAccessibleState() 读取当前事件相关 KV
  2. 通过 ILLMProvider.chat() 分析：下一回合谁应该行动
  3. 通过 factory.createEntity() 获取/创建对应 Entity Agent
  4. 通过 bus.request({ to: entityId, type: 'entity.request' }) 发送情报并等待
  5. 收到 entity.action 后，通过 ILLMProvider.chat() 模拟推演
  6. 通过 scopedKVStore.set() 写入推演结果
  7. 终局判定（LLM 判断）：
     ├── 继续 → 回到步骤 1
     └── 结束 → bus.send({ to: parentIteratorId, type: 'event.completed' })
}
```

**状态机**：
```
  ┌─────────┐ 接收event.dispatch ┌──────────┐
  │ IDLE    │ ─────────────────→ │ ANALYZE  │
  └─────────┘                    └────┬─────┘
       ▲                              │ factory.createEntity()
       │                              ▼
       │                     ┌──────────────┐
       │                     │ CALL_ENTITY  │
       │                     └──────┬───────┘
       │                            │ bus.request('entity.request')
       │                            ▼
       │                     ┌──────────────┐
       │                     │ SIMULATE     │ ← ILLMProvider.chat()
       │                     └──────┬───────┘
       │                            │
       │                     ┌──────┴──────┐
       │                     │  终局判定?   │ ← ILLMProvider.chat()
       │                     └──────┬──────┘
       │                 否 ←──────┼──────→ 是
       │                           │         ▼
       └───────────────────────────┘    bus.send('event.completed')
```

### 4.3 Entity Agent（实体行动模拟）

**I/O 特征**：
- **KV 读写**：只读 `authorizedKeys` 范围内的 KV（`writable = false`）
- **消息收发**：接收 Subject 的 `entity.request` / `entity.intel`；回复 `entity.action`
- **子 Agent 创建**：无
- **LLM 调用**：唯一功能——将情报 + KV 上下文 → LLM → 行动输出

```typescript
class EntityAgent extends BaseAgent {
  async handleMessage(msg: AgentMessage): Promise<void> {
    if (msg.type === 'entity.request') {
      // 1. 读取权限内的世界状态
      const worldContext = this.kvStore.getAccessibleState();

      // 2. 构造 Prompt
      const prompt = this.buildPrompt(msg.payload, worldContext);

      // 3. 调用 LLM（唯一的 I/O 操作）
      const response = await this.llmProvider.chat({
        systemPrompt: ENTITY_SYSTEM_PROMPT,
        messages: [...this.context, { role: 'user', content: prompt }],
        responseFormat: 'json',
      });

      // 4. 解析行动并通过消息总线返回
      const action = this.parseAction(response.content);
      await this.messageBus.send({
        from: this.id,
        to: msg.from,             // 回复给发送方 Subject
        type: 'entity.action',
        payload: action,
        timestamp: Date.now(),
      });
    }
  }
}
```

**Prompt 模板**：
```
你是 {entity.name}。
背景：{entity.background}
价值观：{entity.values}
当前位置：{entity.location}
已知情报：{intel}

当前事件背景：{eventContext}
相关世界设定：{accessibleKV}

请决定你的行动。以JSON格式返回：
{
  "action": "描述你的具体行动",
  "reasoning": "你为何这样做",
  "target": "行动目标（如有）",
  "expectedOutcome": "你期望的结果"
}
```

### 4.4 Compactor Agent（上下文压缩）

**I/O 特征**：
- **KV 读写**：读取所有 Agent 的 `getAuthorizedKeys()` + `getKVStore()`，写回压缩后的摘要
- **消息收发**：主动发送 `compact.request` 给目标 Agent；不接收消息（定时触发或事件触发）
- **子 Agent 创建**：无

**压缩流程**（所有操作通过接口完成）：
```
1. 遍历所有已注册 Agent（通过 World 提供的 IAgent 列表）
2. 对每个 Agent 调用 agent.getContext() 获取 estimatedTokens
3. 若超过阈值（如 contextWindow * 0.8）：
   a. 调用 agent.getAuthorizedKeys() 获取权限声明
   b. 调用 agent.getKVStore().getAccessibleState() 读取相关 KV
   c. 通过 ILLMProvider.chat() 生成压缩摘要
   d. 通过 bus.send({ type: 'compact.request' }) 通知目标 Agent 替换上下文
```

---

## 5. World 类设计

```typescript
class World implements IWorldKVStore {
  private store: Map<string, unknown>;
  private agents: Map<string, IAgent>;          // 持有 IAgent 接口，不是具体类
  private messageBus: IAgentMessageBus;
  private llmProvider: ILLMProvider;
  private agentFactory: IAgentFactory;

  // 启动推演
  async startSimulation(config: SimulationConfig): Promise<void> {
    // 通过工厂创建 Iterator（不 new）
    const iterator = await this.agentFactory.createIterator({
      llmProvider: this.llmProvider,
      messageBus: this.messageBus,
      kvStore: new ScopedKVStore(this, ['*'], true),  // 全局读写权限
    });
    this.agents.set(iterator.id, iterator);
    this.messageBus.register(iterator.id, iterator);
    // ... 触发 Iterator 开始循环
  }

  serialize(): SerializedWorld { /* KV + agent contexts */ }
  deserialize(data: SerializedWorld): void { /* 恢复 KV + 重建 agents */ }
}
```

---

## 6. LLM Provider 实现

```typescript
interface ILLMProviderFactory {
  create(config: AppConfig): ILLMProvider;
}

class LLMProviderFactory implements ILLMProviderFactory {
  create(config: AppConfig): ILLMProvider {
    switch (config.llmProvider) {
      case 'deepseek':
        return new DeepseekProvider(config.deepseekApiKey, config.deepseekModel);
      case 'openai':
        return new OpenAIProvider(config.openaiApiKey, config.openaiModel);
      default:
        throw new Error(`Unsupported LLM provider: ${config.llmProvider}`);
    }
  }
}
```

`.env` 配置：
```env
LLM_PROVIDER=deepseek
DEEPSEEK_API_KEY=sk-xxx
DEEPSEEK_MODEL=deepseek-chat
OPENAI_API_KEY=sk-xxx
OPENAI_MODEL=gpt-4o
MAX_ITERATOR_LOOPS=100
MAX_SUBJECT_TURNS=20
CONTEXT_THRESHOLD_TOKENS=8000
```

---

## 7. Demo 实现

### 7.1 Player 模式

```
Subject 上报情报 → bus.send({ type: 'event.report' })
        │
        ▼
生成选项（LLM 根据事件背景生成 3-4 个对剧情影响有区别的选项）
        │
        ▼
前端展示选项 → 玩家选择
        │
        ▼
Player Agent 将选中行动通过 bus.send({ type: 'entity.action' }) 上报 Subject
```

**Player Agent 的关键抽象**：它在 IAgentMessageBus 上的行为与普通 Entity Agent **完全一致**（相同的消息类型、相同的 I/O 接口），区别仅在于 `handleMessage('entity.request')` 时不调用 LLM，而是将选择呈现给人类玩家。

### 7.2 存档/读档

存档 = `world.serialize()` + 所有 Agent 的 `getContext()` 快照 → JSON。
读档 = JSON → `world.deserialize()` → 通过 `IAgentFactory` 重建所有 Agent → 恢复消息队列。

---

## 8. 建议实现顺序

| 阶段 | 内容 | 产出 |
|------|------|------|
| **Phase 1** | 项目脚手架 + 所有 I/O 接口定义（`IScopedKVStore`, `IAgentMessageBus`, `ILLMProvider`, `IAgentFactory`, `IAgent`） | I/O 抽象层就绪 |
| **Phase 2** | `ScopedKVStore` + `World` 类 + 序列化/反序列化 | KV 权限代理可用 |
| **Phase 3** | LLM Provider 层（Deepseek + 工厂） | AI 调用可用 |
| **Phase 4** | `AgentMessageBus` 实现 + `BaseAgent` 抽象基类 | 消息通道可用 |
| **Phase 5** | `EntityAgent` 实现（通过 I/O 接口注入） | 最底层 Agent 可运行 |
| **Phase 6** | `IAgentFactory` 实现 + `SubjectAgent` | 事件推演可用 |
| **Phase 7** | `IteratorAgent` | 完整推演循环运转 |
| **Phase 8** | `CompactorAgent` | 长时推演可持续 |
| **Phase 9** | Demo UI + Player/Auto 模式 + 存档读档 | 可游玩的游戏 |

**依赖关系**：Phase 1 所有接口必须先定；Phase 2-4 可并行；Phase 5-7 强依赖顺序；Phase 8-9 可并行。

---

## 9. 技术难点与对策

| 难点 | 对策 |
|------|------|
| **I/O 抽象泄漏** | 严格的接口定义 + 编译时检查；禁止在 Agent 实现中 import 具体类 |
| **LLM 输出格式不稳定** | `responseFormat: 'json'` + JSON Schema 校验 + 解析失败重试（最多 3 次） |
| **上下文无限膨胀** | Compactor 通过 `getAuthorizedKeys()` + `getKVStore()` 接口精准压缩 |
| **推演发散（剧情跑偏）** | Iterator 的判稳逻辑作为"锚点"，定期拉回主线 |
| **并发 Agent 状态一致性** | MessageBus 中同一 KV 分区的写操作串行化 |
| **Deepseek API 限流** | 指数退避重试 + 请求队列 |
| **存档过大** | 压缩旧消息历史为摘要后再序列化 |
| **消息丢失 / 重放** | MessageBus 内置消息日志 + correlationId 去重 |
