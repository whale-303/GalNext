import OpenAI from 'openai';
import type { ILLMProvider, ChatOptions, ChatResponse } from '../core/ILLMProvider.js';
import type { ChatMessage } from '../core/types.js';
import { Logger } from '../utils/logger.js';

/**
 * Deepseek LLM Provider。
 *
 * Deepseek API 兼容 OpenAI SDK 格式，只需替换 baseURL。
 */
export class DeepseekProvider implements ILLMProvider {
  public readonly name = 'deepseek';
  public readonly model: string;
  public readonly contextWindow = 65536; // Deepseek-v3 默认 64K

  private client: OpenAI;
  private logger = new Logger('DeepseekProvider');

  constructor(apiKey: string, model: string, baseUrl: string) {
    this.model = model || 'deepseek-chat';
    this.client = new OpenAI({
      apiKey,
      baseURL: baseUrl || 'https://api.deepseek.com',
    });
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
    // Deepseek 的 tokenizer 近似：中文 ~1.5 字/token，英文 ~4 字/token
    // 简化估算：总字符数 / 2.5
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
