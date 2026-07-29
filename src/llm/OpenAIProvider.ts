import OpenAI from 'openai';
import type { ILLMProvider, ChatOptions, ChatResponse } from '../core/ILLMProvider.js';
import { Logger } from '../utils/logger.js';

/**
 * OpenAI LLM Provider。
 */
export class OpenAIProvider implements ILLMProvider {
  public readonly name = 'openai';
  public readonly model: string;
  public readonly contextWindow: number;

  private client: OpenAI;
  private logger = new Logger('OpenAIProvider');

  // 已知模型的上下文窗口
  private static CONTEXT_WINDOWS: Record<string, number> = {
    'gpt-4o': 128000,
    'gpt-4o-mini': 128000,
    'gpt-4-turbo': 128000,
    'gpt-4': 8192,
    'gpt-3.5-turbo': 16385,
  };

  constructor(apiKey: string, model: string) {
    this.model = model || 'gpt-4o';
    this.contextWindow = OpenAIProvider.CONTEXT_WINDOWS[this.model] ?? 128000;
    this.client = new OpenAI({ apiKey });
  }

  async chat(options: ChatOptions): Promise<ChatResponse> {
    const messages = this.buildMessages(options);

    this.logger.debug(`发送请求: ${messages.length} 条消息, model=${this.model}`);

    const completion = await this.client.chat.completions.create({
      model: this.model,
      messages: messages as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
      temperature: options.temperature ?? 0.7,
      max_tokens: options.maxTokens ?? 4096,
      ...(options.responseFormat === 'json'
        ? { response_format: { type: 'json_object' as const } }
        : {}),
    });

    const content = completion.choices[0]?.message?.content ?? '';
    const usage = completion.usage;

    return {
      content,
      tokensUsed: {
        input: usage?.prompt_tokens ?? 0,
        output: usage?.completion_tokens ?? 0,
      },
    };
  }

  async *chatStream(options: ChatOptions): AsyncIterable<string> {
    const messages = this.buildMessages(options);

    const stream = await this.client.chat.completions.create({
      model: this.model,
      messages: messages as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
      temperature: options.temperature ?? 0.7,
      max_tokens: options.maxTokens ?? 4096,
      stream: true,
    });

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) yield delta;
    }
  }

  estimateTokens(text: string): number {
    return Math.ceil(text.length / 2.5);
  }

  private buildMessages(options: ChatOptions): Array<{
    role: 'system' | 'user' | 'assistant';
    content: string;
  }> {
    const result: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: options.systemPrompt },
    ];
    for (const msg of options.messages) {
      result.push({ role: msg.role, content: msg.content });
    }
    return result;
  }
}
