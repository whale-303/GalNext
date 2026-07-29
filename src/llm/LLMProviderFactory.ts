import type { ILLMProvider, ILLMProviderFactory } from '../core/ILLMProvider.js';
import { DeepseekProvider } from './DeepseekProvider.js';
import { OpenAIProvider } from './OpenAIProvider.js';
import type { AppConfig } from '../utils/config.js';

/**
 * LLM Provider 工厂。
 *
 * 读取配置，根据 LLM_PROVIDER 环境变量路由到对应的 Provider 实现。
 */
export class LLMProviderFactory implements ILLMProviderFactory {
  create(config: Record<string, string>): ILLMProvider {
    const provider = config.LLM_PROVIDER ?? config.llmProvider ?? 'deepseek';

    switch (provider.toLowerCase()) {
      case 'deepseek': {
        const apiKey = config.DEEPSEEK_API_KEY ?? config.deepseekApiKey ?? '';
        const model = config.DEEPSEEK_MODEL ?? config.deepseekModel ?? 'deepseek-chat';
        const baseUrl = config.DEEPSEEK_BASE_URL ?? config.deepseekBaseUrl ?? 'https://api.deepseek.com';

        if (!apiKey) {
          throw new Error('DEEPSEEK_API_KEY 未设置，请在 .env 文件中配置');
        }
        return new DeepseekProvider(apiKey, model, baseUrl);
      }

      case 'openai': {
        const apiKey = config.OPENAI_API_KEY ?? config.openaiApiKey ?? '';
        const model = config.OPENAI_MODEL ?? config.openaiModel ?? 'gpt-4o';

        if (!apiKey) {
          throw new Error('OPENAI_API_KEY 未设置，请在 .env 文件中配置');
        }
        return new OpenAIProvider(apiKey, model);
      }

      default:
        throw new Error(`不支持的 LLM Provider: "${provider}". 支持: deepseek, openai`);
    }
  }

  /** 便捷方法：从 AppConfig 创建 */
  static createFromAppConfig(config: AppConfig): ILLMProvider {
    const factory = new LLMProviderFactory();
    // 将 AppConfig 转为 Record<string, string>
    const record: Record<string, string> = {
      LLM_PROVIDER: config.llmProvider,
      DEEPSEEK_API_KEY: config.deepseekApiKey,
      DEEPSEEK_MODEL: config.deepseekModel,
      DEEPSEEK_BASE_URL: config.deepseekBaseUrl,
      OPENAI_API_KEY: config.openaiApiKey,
      OPENAI_MODEL: config.openaiModel,
    };
    return factory.create(record);
  }
}
