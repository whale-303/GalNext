import type { IAgent, AgentDependencies } from '../core/IAgent.js';
import type { ILLMProvider } from '../core/ILLMProvider.js';
import type { IAgentMessageBus } from '../core/IAgentMessageBus.js';
import type { IAgentFactory } from '../core/IAgentFactory.js';
import type { IScopedKVStore } from '../core/IScopedKVStore.js';
import type { AgentMessage } from '../core/messages.js';
import { createMessage } from '../core/messages.js';
import type { AgentType, AgentContext, AgentStatus, ChatMessage } from '../core/types.js';
import { Logger } from '../utils/logger.js';

/**
 * Agent 抽象基类。
 *
 * 负责管理 I/O 管道（KV、LLM、MessageBus、Factory）和通用状态。
 * 子类只需实现：
 *   - handleMessage()  —— 核心业务逻辑
 *   - getAgentType()   —— 返回 AgentType 字面量
 */
export abstract class BaseAgent implements IAgent {
  public readonly id: string;
  public readonly type: AgentType;

  protected readonly kvStore: IScopedKVStore;
  protected readonly llmProvider: ILLMProvider;
  protected readonly messageBus: IAgentMessageBus;
  protected readonly factory: IAgentFactory;
  protected readonly parentId: string | undefined;

  protected logger: Logger;
  protected contextMessages: ChatMessage[] = [];
  protected contextSummary: string | undefined;
  protected _status: AgentStatus = 'idle';

  constructor(deps: AgentDependencies) {
    this.id = deps.id;
    this.type = this.getAgentType();
    this.kvStore = deps.kvStore;
    this.llmProvider = deps.llmProvider;
    this.messageBus = deps.messageBus;
    this.factory = deps.factory;
    this.parentId = deps.parentId;
    this.logger = new Logger(`${this.type}:${this.id.slice(0, 8)}`);
  }

  // ========== 抽象方法 —— 子类必须实现 ==========

  /** 返回 Agent 类型标识 */
  protected abstract getAgentType(): AgentType;

  /** 核心消息处理 —— 每个 Agent 类型的业务逻辑入口 */
  abstract handleMessage(msg: AgentMessage): Promise<void>;

  // ========== IAgent 接口实现 ==========

  get status(): AgentStatus {
    return this._status;
  }

  getContext(): AgentContext {
    return {
      estimatedTokens: this.estimateCurrentTokens(),
      recentMessages: [...this.contextMessages],
      summary: this.contextSummary,
    };
  }

  getAuthorizedKeys(): string[] {
    return [...this.kvStore.authorizedKeys];
  }

  getKVStore(): IScopedKVStore {
    return this.kvStore;
  }

  getParentId(): string | undefined {
    return this.parentId;
  }

  async initialize(): Promise<void> {
    this._status = 'running';
    this.logger.info('初始化完成');
  }

  async shutdown(): Promise<void> {
    this._status = 'completed';
    this.logger.info('已关闭');
  }

  // ========== 上下文管理（供子类使用） ==========

  /** 向上下文追加消息 */
  protected addToContext(role: 'user' | 'assistant' | 'system', content: string): void {
    this.contextMessages.push({ role, content });
  }

  /** 设置上下文摘要（由 Compactor 写入） */
  protected setSummary(summary: string): void {
    this.contextSummary = summary;
  }

  /** 替换上下文（由 Compactor 触发） */
  protected replaceContext(messages: ChatMessage[], summary?: string): void {
    this.contextMessages = messages;
    this.contextSummary = summary;
    this.logger.debug(
      `上下文已更新: ${messages.length} 条消息, ` +
      `estimatedTokens=${this.estimateCurrentTokens()}`,
    );
  }

  /** 估算当前上下文 token 数 */
  protected estimateCurrentTokens(): number {
    let text = '';
    if (this.contextSummary) text += this.contextSummary + '\n';
    for (const msg of this.contextMessages) {
      text += msg.content + '\n';
    }
    return this.llmProvider.estimateTokens(text);
  }

  // ========== LLM 调用快捷方法（供子类使用） ==========

  /** 调用 LLM 并返回文本 */
  protected async callLLM(
    systemPrompt: string,
    userPrompt: string,
    responseFormat: 'text' | 'json' = 'text',
  ): Promise<string> {
    // 若存在压缩摘要（Compactor 生成），注入 system prompt，
    // 确保压缩后的历史知识对后续 LLM 调用可见
    const effectiveSystemPrompt = this.contextSummary
      ? `${systemPrompt}\n\n## 历史上下文摘要（此前对话已被压缩）\n${this.contextSummary}`
      : systemPrompt;

    const response = await this.llmProvider.chat({
      systemPrompt: effectiveSystemPrompt,
      messages: [
        ...this.contextMessages,
        { role: 'user', content: userPrompt },
      ],
      responseFormat,
    });
    return response.content;
  }

  /** 调用 LLM 并解析为 JSON */
  protected async callLLMJSON<T>(systemPrompt: string, userPrompt: string): Promise<T> {
    const content = await this.callLLM(systemPrompt, userPrompt, 'json');
    try {
      return JSON.parse(content) as T;
    } catch {
      // 尝试从 markdown 代码块中提取 JSON
      const match = content.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (match && match[1]) {
        return JSON.parse(match[1].trim()) as T;
      }
      throw new Error(`无法解析 LLM JSON 响应: ${content.slice(0, 200)}`);
    }
  }

  // ========== 状态管理 ==========

  protected setStatus(status: AgentStatus): void {
    this._status = status;
    this.logger.debug(`状态变更: ${status}`);
  }

  /**
   * 处理未知消息类型 —— 记录警告并反馈给发送方。
   *
   * 防止发送方反复发送未被处理的消息类型。
   * 如果收到的消息已经是 system.error，则不再回复，防止无限错误循环。
   */
  protected async handleUnknownMessage(msg: AgentMessage): Promise<void> {
    this.logger.warn(`未处理的消息类型: ${msg.type} (来自 ${msg.from})`);
    // 防止无限错误循环：收到 system.error 不再回复
    if (msg.type === 'system.error') return;
    // 反馈给发送方，告知其消息类型未被处理
    await this.messageBus.send(createMessage(
      this.id,
      msg.from,
      'system.error',
      {
        reason: 'unhandled_message_type',
        messageType: msg.type,
        receiverId: this.id,
        receiverType: this.type,
        detail: `Agent "${this.id}" (type: ${this.type}) 不处理消息类型 "${msg.type}"`,
      },
    ));
  }
}
