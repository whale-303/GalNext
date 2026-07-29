import { config as dotenvConfig } from 'dotenv';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 在 ESM 环境下获取 __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** 应用全局配置 */
export interface AppConfig {
  llmProvider: string;
  deepseekApiKey: string;
  deepseekModel: string;
  deepseekBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  maxIteratorLoops: number;
  maxSubjectTurns: number;
  contextThresholdTokens: number;
}

/** 加载并解析配置 */
export function loadConfig(envPath?: string): AppConfig {
  const path = envPath ?? resolve(__dirname, '..', '..', '.env');
  dotenvConfig({ path });

  const env = process.env;

  return {
    llmProvider: env.LLM_PROVIDER ?? 'deepseek',
    deepseekApiKey: env.DEEPSEEK_API_KEY ?? '',
    deepseekModel: env.DEEPSEEK_MODEL ?? 'deepseek-chat',
    deepseekBaseUrl: env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com',
    openaiApiKey: env.OPENAI_API_KEY ?? '',
    openaiModel: env.OPENAI_MODEL ?? 'gpt-4o',
    maxIteratorLoops: Number(env.MAX_ITERATOR_LOOPS) || 100,
    maxSubjectTurns: Number(env.MAX_SUBJECT_TURNS) || 20,
    contextThresholdTokens: Number(env.CONTEXT_THRESHOLD_TOKENS) || 8000,
  };
}
