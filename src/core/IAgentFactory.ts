import type { IAgent, AgentDependencies } from './IAgent.js';
import type { ILLMProvider } from './ILLMProvider.js';
import type { IAgentMessageBus } from './IAgentMessageBus.js';
import type { IWorldKVStore } from './IWorldKVStore.js';

/** Iterator Agent 配置 */
export interface IteratorConfig {
  llmProvider: ILLMProvider;
  messageBus: IAgentMessageBus;
  worldStore: IWorldKVStore;
  maxLoops?: number;
  /** 派发给 Subject 的最大推演回合数（默认 20） */
  maxSubjectTurns?: number;
}

/** Subject Agent 配置 */
export interface SubjectConfig {
  eventId: string;
  eventDescription: string;
  authorizedKeys: string[];
  parentIteratorId: string;
  llmProvider: ILLMProvider;
  messageBus: IAgentMessageBus;
  worldStore: IWorldKVStore;
  maxTurns?: number;
}

/** Entity Agent 配置 */
export interface EntityConfig {
  entityId: string;
  entityName: string;
  background: string;
  values: string;
  authorizedKeys: string[];
  parentSubjectId: string;
  llmProvider: ILLMProvider;
  messageBus: IAgentMessageBus;
  worldStore: IWorldKVStore;
  writable?: boolean;   // 默认 false
  /** 写权限专用 key 模式（读宽写窄）。如仅允许写 entity.<id>.context */
  writableKeys?: string[];
}

/** Compactor Agent 配置 */
export interface CompactorConfig {
  llmProvider: ILLMProvider;
  messageBus: IAgentMessageBus;
  worldStore: IWorldKVStore;
  contextThresholdTokens?: number;
}

/**
 * 运行时注册的自定义 Agent 类构造函数。
 *
 * 自定义类需继承 BaseAgent（或自行实现 IAgent），
 * 构造签名为 (deps, config)；额外参数经 config.params 传递
 * （避免让自定义类收窄 config 参数类型引发逆变不兼容）。
 */
export type AgentConstructor = new (
  deps: AgentDependencies,
  config: CustomAgentConfig,
) => IAgent;

/** 自定义 Agent 配置（运行时注册的 Agent 类专用） */
export interface CustomAgentConfig {
  /** Agent ID，不传则自动生成 `<type>_<uuid8>` */
  id?: string;
  authorizedKeys: string[];
  /** 是否可写，默认 true（同 Iterator/Subject） */
  writable?: boolean;
  /** 写权限专用 key 模式（读宽写窄），可选 */
  writableKeys?: string[];
  parentId?: string;
  llmProvider: ILLMProvider;
  messageBus: IAgentMessageBus;
  worldStore: IWorldKVStore;
  /** 自定义类的额外构造参数 */
  params?: Record<string, unknown>;
}

/**
 * Agent 抽象工厂。
 *
 * Agent 之间不通过 `new` 创建对方。
 * Iterator 通过此工厂创建 Subject，Subject 通过此工厂创建 Entity。
 * 工厂负责：
 *   1. 基于 authorizedKeys 构造 ScopedKVStore 代理
 *   2. 注入 LLM Provider / MessageBus 等共享依赖
 *   3. 生成唯一的 agentId
 */
export interface IAgentFactory {
  createIterator(config: IteratorConfig): Promise<IAgent>;
  createSubject(config: SubjectConfig): Promise<IAgent>;
  createEntity(config: EntityConfig): Promise<IAgent>;
  createCompactor(config: CompactorConfig): Promise<IAgent>;

  /**
   * 运行时注册自定义 Agent 类。
   * 注册后可通过 createAgent(type, config) 实例化。
   */
  registerAgentClass(type: string, ctor: AgentConstructor): void;

  /**
   * 实例化已注册的自定义 Agent 类。
   * 与内建 create* 一致：构造 ScopedKVStore、注册到消息总线、
   * 登记到 createdAgents，并自动 initialize()。
   */
  createAgent(type: string, config: CustomAgentConfig): Promise<IAgent>;

  /**
   * 登记外部构造的 Agent 实例到工厂（createdAgents）。
   * 登记后 Compactor 可自动发现、getAgent() 可查询。
   * 注意：不做总线注册与 initialize()——由组合根（引擎）编排。
   */
  registerAgentInstance(agent: IAgent): void;

  /**
   * 从工厂登记表移除 Agent（createdAgents）。
   * 与 registerAgentInstance 对称：只做登记表操作，
   * 总线注销 / shutdown 由调用方编排（见引擎 unregisterAgent 与
   * Iterator 的死亡移除流程）。移除后 Compactor 下轮同步时剔除监控。
   * @returns 该 ID 是否存在（并被移除）
   */
  removeAgent(id: string): boolean;

  /** 获取工厂创建的所有 Agent 实例（包括动态创建的）。 */
  getCreatedAgents(): IAgent[];

  /** 根据 ID 获取 Agent 实例。 */
  getAgent(id: string): IAgent | undefined;
}
