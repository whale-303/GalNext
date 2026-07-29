/**
 * Agent 类型。
 * 内建四种字面量保留自动补全；`(string & {})` 允许运行时注册的
 * 自定义 Agent 类使用任意类型名（见 IAgentFactory.registerAgentClass）。
 */
export type AgentType = 'iterator' | 'subject' | 'entity' | 'compactor' | (string & {});

/** Agent 状态机状态 */
export type AgentStatus = 'idle' | 'running' | 'waiting' | 'completed' | 'error';

/** 消息类型 —— Agent 间通信契约 */
export type MessageType =
  // Iterator → Subject
  | 'event.dispatch'      // 派发事件
  | 'event.intel'         // 推送最新动向

  // Subject → Iterator
  | 'event.report'        // 上报事态
  | 'event.completed'     // 事件结束

  // Subject → Entity
  | 'entity.intel'        // 推送情报
  | 'entity.request'      // 要求生成行动

  // Entity → Subject
  | 'entity.action'       // 上报行动

  // Compactor ↔ 任意 Agent
  | 'compact.request'     // 请求压缩
  | 'compact.completed'   // 压缩完成

  // 系统消息
  | 'system.error'        // 错误通知
  | 'system.shutdown';    // 关闭通知

/** LLM 消息角色 */
export type MessageRole = 'system' | 'user' | 'assistant';

/** LLM 对话消息 */
export interface ChatMessage {
  role: MessageRole;
  content: string;
}

/** 序列化后的世界状态 */
export interface SerializedWorld {
  version: number;
  timestamp: number;
  kvState: Record<string, unknown>;
  agents: SerializedAgent[];
  messageLog: SerializedMessage[];
}

/** 序列化后的 Agent */
export interface SerializedAgent {
  id: string;
  type: AgentType;
  authorizedKeys: string[];
  context: AgentContext;
  status: AgentStatus;
  parentId?: string;
}

/** 序列化后的消息 */
export interface SerializedMessage {
  from: string;
  to: string;
  type: string;
  payload: unknown;
  timestamp: number;
  correlationId?: string;
}

/** Agent 上下文快照（用于 Compactor 分析和序列化） */
export interface AgentContext {
  estimatedTokens: number;
  recentMessages: ChatMessage[];
  summary?: string;
}

/** 推演配置 */
export interface SimulationConfig {
  maxIteratorLoops: number;
  maxSubjectTurns: number;
  contextThresholdTokens: number;
  initialWorldState?: Record<string, unknown>;
  /** 世界构建规则（.md 文件原始内容），用于 LLM 生成初始世界和约束后续 expandWorld */
  worldRules?: string;
}
