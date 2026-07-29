import type { ChatMessage } from './types.js';

/** LLM 调用选项 */
export interface ChatOptions {
  systemPrompt: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';
}

/** LLM 调用响应 */
export interface ChatResponse {
  content: string;
  tokensUsed: { input: number; output: number };
}

/**
 * LLM Provider 抽象接口。
 *
 * 所有 AI 调用都通过此接口进行。Agent 不关心底层是
 * Deepseek、OpenAI 还是其他厂商 —— 只依赖此接口。
 */
export interface ILLMProvider {
  readonly name: string;
  readonly model: string;

  /** 模型上下文窗口大小（token 数） */
  readonly contextWindow: number;

  /** 单次调用 */
  chat(options: ChatOptions): Promise<ChatResponse>;

  /** 流式输出（用于实时展示剧情） */
  chatStream(options: ChatOptions): AsyncIterable<string>;

  /** 估算文本 token 数（供 Compactor 判断阈值） */
  estimateTokens(text: string): number;
}

/** LLM Provider 工厂接口 */
export interface ILLMProviderFactory {
  create(config: Record<string, string>): ILLMProvider;
}
