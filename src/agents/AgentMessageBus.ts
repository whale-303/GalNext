import type { IAgentMessageBus, MessageHandler } from '../core/IAgentMessageBus.js';
import { MessageTimeoutError } from '../core/IAgentMessageBus.js';
import type { AgentMessage } from '../core/messages.js';
import type { MessageType } from '../core/types.js';
import type { IMessageHandler } from '../core/IAgent.js';
import { Logger } from '../utils/logger.js';
import { v4 as uuidv4 } from 'uuid';

/**
 * Agent 消息总线实现。
 *
 * 核心功能：
 * 1. 点对点消息路由（基于 agentId）
 * 2. 广播消息
 * 3. 类型化事件订阅（观察者模式）
 * 4. 请求-响应模式（带超时）
 * 5. 消息日志（用于调试和存档）
 */
export class AgentMessageBus implements IAgentMessageBus {
  private handlers = new Map<string, IMessageHandler>();
  private subscribers = new Map<string, MessageHandler[]>();
  private pendingRequests = new Map<string, {
    targetId: string;
    resolve: (msg: AgentMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private messageLog: AgentMessage[] = [];
  private logger = new Logger('MessageBus');

  // ========== 注册/注销 ==========

  register(agentId: string, handler: IMessageHandler): void {
    if (this.handlers.has(agentId)) {
      this.logger.warn(`Agent "${agentId}" 已注册，将被覆盖`);
    }
    this.handlers.set(agentId, handler);
    this.logger.debug(`注册 Agent: ${agentId}`);
  }

  unregister(agentId: string): void {
    this.handlers.delete(agentId);
    // 拒绝所有等待该 agent 回复的 pending 请求（否则 promise 永久挂起）
    for (const [correlationId, pending] of this.pendingRequests) {
      if (pending.targetId === agentId) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(correlationId);
        pending.reject(new MessageTimeoutError(
          `目标 Agent "${agentId}" 已注销，请求无法完成`,
        ));
      }
    }
    this.logger.debug(`注销 Agent: ${agentId}`);
  }

  // ========== 消息发送 ==========

  async send(message: AgentMessage): Promise<void> {
    // 检查是否有 pending 请求在等待这条消息（通过 correlationId 匹配）
    if (message.correlationId) {
      const pending = this.pendingRequests.get(message.correlationId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(message.correlationId);
        pending.resolve(message);
        // 同时也要投递给目标 handler
      }
    }

    const msg = { ...message, correlationId: message.correlationId ?? `msg_${uuidv4().slice(0, 8)}` };

    // 记录日志（补全 correlationId 后，保证审计日志与实际投递一致）
    this.messageLog.push(msg);

    // 触发类型订阅者
    const subs = this.subscribers.get(message.type) ?? [];
    for (const handler of subs) {
      try {
        await handler(msg);
      } catch (err) {
        this.logger.error(`订阅者处理消息 "${message.type}" 出错:`, err);
      }
    }

    // 点对点投递
    if (message.to !== '*') {
      const target = this.handlers.get(message.to);
      if (target) {
        try {
          await target.handleMessage(msg);
        } catch (err) {
          this.logger.error(`Agent "${message.to}" 处理消息出错:`, err);
        }
      } else {
        this.logger.warn(`目标 Agent "${message.to}" 未注册`);
      }
    }
  }

  async broadcast(message: Omit<AgentMessage, 'to'>, excludeIds?: string[]): Promise<void> {
    const exclude = new Set(excludeIds ?? []);
    const msg: AgentMessage = {
      ...message,
      to: '*',
      correlationId: message.correlationId ?? `broadcast_${uuidv4().slice(0, 8)}`,
    } as AgentMessage;

    this.messageLog.push(msg);

    // 触发类型订阅者
    const subs = this.subscribers.get(message.type) ?? [];
    for (const handler of subs) {
      try {
        await handler(msg);
      } catch (err) {
        this.logger.error(`订阅者处理广播消息 "${message.type}" 出错:`, err);
      }
    }

    // 投递给所有非排除的 handler
    for (const [agentId, handler] of this.handlers) {
      if (exclude.has(agentId)) continue;
      try {
        await handler.handleMessage(msg);
      } catch (err) {
        this.logger.error(`Agent "${agentId}" 处理广播消息出错:`, err);
      }
    }
  }

  // ========== 事件订阅 ==========

  on(type: MessageType, handler: MessageHandler): void {
    if (!this.subscribers.has(type)) {
      this.subscribers.set(type, []);
    }
    this.subscribers.get(type)!.push(handler);
  }

  off(type: MessageType, handler: MessageHandler): void {
    const subs = this.subscribers.get(type);
    if (subs) {
      const idx = subs.indexOf(handler);
      if (idx >= 0) subs.splice(idx, 1);
    }
  }

  // ========== 请求-响应 ==========

  async request(message: AgentMessage, timeoutMs: number = 30000): Promise<AgentMessage> {
    const correlationId = message.correlationId ?? `req_${uuidv4().slice(0, 8)}`;

    const msg: AgentMessage = {
      ...message,
      correlationId,
    } as AgentMessage;

    return new Promise<AgentMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(correlationId);
        reject(new MessageTimeoutError(
          `请求超时: to="${message.to}", type="${message.type}", timeout=${timeoutMs}ms`,
        ));
      }, timeoutMs);

      this.pendingRequests.set(correlationId, { targetId: message.to, resolve, reject, timer });

      // 发送消息（响应会被 send() 捕获并匹配 correlationId）
      this.send(msg).catch(err => {
        clearTimeout(timer);
        this.pendingRequests.delete(correlationId);
        reject(err);
      });
    });
  }

  // ========== 工具方法 ==========

  getRegisteredIds(): string[] {
    return Array.from(this.handlers.keys());
  }

  getMessageLog(): readonly AgentMessage[] {
    return this.messageLog;
  }

  clearMessageLog(): void {
    this.messageLog = [];
  }
}
