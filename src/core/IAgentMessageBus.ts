import type { AgentMessage } from './messages.js';
import type { MessageType } from './types.js';
import type { IMessageHandler } from './IAgent.js';

/** 消息处理回调 */
export type MessageHandler = (msg: AgentMessage) => Promise<void>;

/**
 * Agent 间消息总线。
 *
 * 核心职责：
 * 1. 注册/注销 Agent（通过 agentId）
 * 2. 点对点消息路由
 * 3. 广播消息
 * 4. 基于消息类型的发布-订阅
 * 5. 请求-响应模式（用于同步等待回复）
 */
export interface IAgentMessageBus {
  /** 注册一个消息处理器 */
  register(agentId: string, handler: IMessageHandler): void;

  /** 注销 */
  unregister(agentId: string): void;

  /** 点对点发送消息 */
  send(message: AgentMessage): Promise<void>;

  /** 广播消息给所有已注册的 Agent（排除发送者） */
  broadcast(message: Omit<AgentMessage, 'to'>, excludeIds?: string[]): Promise<void>;

  /** 类型化事件订阅（不关心发送者是谁） */
  on(type: MessageType, handler: MessageHandler): void;

  /** 取消类型化订阅 */
  off(type: MessageType, handler: MessageHandler): void;

  /**
   * 请求-响应模式。
   * 发送消息并等待指定 correlationId 的回复。
   * 超时抛出 TimeoutError。
   */
  request(message: AgentMessage, timeoutMs?: number): Promise<AgentMessage>;

  /** 获取已注册的 agentId 列表 */
  getRegisteredIds(): string[];

  /** 获取消息日志（用于调试和存档） */
  getMessageLog(): readonly AgentMessage[];

  /** 清空消息日志 */
  clearMessageLog(): void;
}

/** 请求超时错误 */
export class MessageTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessageTimeoutError';
  }
}
