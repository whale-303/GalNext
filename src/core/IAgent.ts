import type { AgentMessage } from './messages.js';
import type { AgentType, AgentContext, AgentStatus } from './types.js';
import type { IScopedKVStore } from './IScopedKVStore.js';

/**
 * 消息处理器接口。
 * Agent 通过实现此接口来接收 MessageBus 转发的消息。
 */
export interface IMessageHandler {
  handleMessage(msg: AgentMessage): Promise<void>;
}

/**
 * Agent 统一接口。
 * 所有 Agent 类型（Iterator/Subject/Entity/Compactor）都必须实现此接口。
 *
 * 设计原则：
 * - 外部绝不直接调用 Agent 的业务方法 —— 所有通信通过 MessageBus
 * - 外部通过 getContext() / getAuthorizedKeys() / getKVStore() 读取 Agent 状态
 * - Agent 之间不持有对方引用，只通过 agentId（字符串）路由消息
 */
export interface IAgent extends IMessageHandler {
  readonly id: string;
  readonly type: AgentType;
  readonly status: AgentStatus;

  /** 获取上下文快照（供 Compactor 和序列化使用） */
  getContext(): AgentContext;

  /** 获取该 Agent 的授权 key 列表 */
  getAuthorizedKeys(): string[];

  /** 获取该 Agent 的 KV 访问器 */
  getKVStore(): IScopedKVStore;

  /** 获取父 Agent ID（如 Entity 的 parentSubjectId） */
  getParentId(): string | undefined;

  /** 生命周期：初始化 */
  initialize(): Promise<void>;

  /** 生命周期：关闭 */
  shutdown(): Promise<void>;
}

/** Agent 依赖项（通过构造函数注入） */
export interface AgentDependencies {
  id: string;
  kvStore: IScopedKVStore;
  llmProvider: import('./ILLMProvider.js').ILLMProvider;
  messageBus: import('./IAgentMessageBus.js').IAgentMessageBus;
  factory: import('./IAgentFactory.js').IAgentFactory;
  parentId?: string;
}
