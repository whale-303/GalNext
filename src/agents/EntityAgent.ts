import { BaseAgent } from './BaseAgent.js';
import type { AgentDependencies } from '../core/IAgent.js';
import type { AgentMessage } from '../core/messages.js';
import { createMessage, createReply } from '../core/messages.js';
import type { AgentType, ChatMessage } from '../core/types.js';
import type { EntityConfig } from '../core/IAgentFactory.js';
import { ENTITY_ACTION_PROMPT } from './prompts.js';

/**
 * Entity Agent —— 实体行动模拟器。
 *
 * 模拟一个有自主意识的实体（人物、动物、器灵等）。
 * I/O 特征：
 *   - KV: 读宽写窄 —— 可读 authorizedKeys 全范围，
 *         写仅限 writableKeys（entity.<id>.context，用于上下文持久化）
 *   - 消息: 接收 'entity.request'/'entity.intel'，回复 'entity.action'
 *   - LLM: 唯一功能 —— 情报 + KV → LLM → 行动
 *   - 上下文: 每次生成行动/接收情报后自动持久化到 KV，反序列化时自动恢复
 */
export class EntityAgent extends BaseAgent {
  private readonly entityName: string;
  private readonly background: string;
  private readonly values: string;
  private readonly entityId: string;

  constructor(deps: AgentDependencies, config: EntityConfig) {
    super(deps);
    this.entityId = config.entityId;
    this.entityName = config.entityName;
    this.background = config.background;
    this.values = config.values;
  }

  protected getAgentType(): AgentType {
    return 'entity';
  }

  // ========== 生命周期 ==========

  override async initialize(): Promise<void> {
    await super.initialize();
    await this.loadContext();
  }

  // ========== 上下文持久化 ==========

  /** 从 KV 恢复上下文（如果有） */
  private async loadContext(): Promise<void> {
    const savedContext = this.kvStore.get<string>(`entity.${this.entityId}.context`);
    if (savedContext) {
      try {
        const messages: ChatMessage[] = JSON.parse(savedContext);
        if (messages.length > 0) {
          this.replaceContext(messages);
          this.logger.info(`"${this.entityName}" 从 KV 恢复了 ${messages.length} 条上下文消息`);
        }
      } catch (err) {
        this.logger.warn(`"${this.entityName}" 上下文恢复失败:`, err);
      }
    }
  }

  /** 将上下文保存到 KV */
  private saveContext(): void {
    const context = this.getContext();
    const json = JSON.stringify(context.recentMessages);
    if (this.kvStore.trySet) {
      const ok = this.kvStore.trySet(`entity.${this.entityId}.context`, json);
      if (!ok) {
        this.logger.warn(`"${this.entityName}" 上下文持久化失败: 写入权限不足`);
      }
    } else if (this.kvStore.set) {
      this.kvStore.set(`entity.${this.entityId}.context`, json);
    }
  }

  async handleMessage(msg: AgentMessage): Promise<void> {
    switch (msg.type) {
      case 'entity.request': {
        await this.handleRequest(msg);
        break;
      }

      case 'entity.intel': {
        // 情报更新：加入上下文并持久化，不立即行动
        const intel = (msg.payload as { situation?: string })?.situation ?? '';
        this.addToContext('user', `[情报更新] ${intel}`);
        this.saveContext();
        this.logger.info(`"${this.entityName}" 收到情报: ${intel.slice(0, 80)}`);
        break;
      }

      case 'system.error': {
        const payload = msg.payload as {
          reason?: string;
          messageType?: string;
          detail?: string;
          error?: string;
        };
        this.logger.error(
          `收到错误通知 (来自 ${msg.from}): ${payload.detail ?? payload.error ?? JSON.stringify(payload)}`,
        );
        break;
      }

      case 'system.shutdown': {
        this.logger.info('收到关闭通知，执行清理并退出');
        await this.shutdown();
        break;
      }

      case 'compact.request': {
        const payload = msg.payload as {
          action?: string;
          newContext?: {
            summary?: string;
            keyFacts?: string[];
            recentMessages?: Array<{ role: string; content: string }>;
          };
        };
        if (payload.action === 'replace_context' && payload.newContext) {
          const messages: ChatMessage[] = (payload.newContext.recentMessages ?? []).map(m => ({
            role: m.role as ChatMessage['role'],
            content: m.content,
          }));
          this.replaceContext(messages, payload.newContext.summary);
        }
        await this.messageBus.send(createMessage(
          this.id, msg.from, 'compact.completed',
          { status: 'ok', receiverId: this.id },
        ));
        break;
      }

      case 'compact.completed': {
        const payload = msg.payload as { status?: string; receiverId?: string };
        this.logger.info(`压缩确认: ${payload.receiverId ?? 'unknown'} status=${payload.status ?? 'ok'}`);
        break;
      }

      default:
        await this.handleUnknownMessage(msg);
    }
  }

  /**
   * 处理行动请求 —— 核心业务逻辑。
   *
   * 1. 读取权限内的世界状态
   * 2. 构造 Prompt（身份 + 处境 + 世界信息）
   * 3. 调用 LLM 生成行动
   * 4. 通过消息总线返回行动
   */
  private async handleRequest(msg: AgentMessage): Promise<void> {
    const payload = msg.payload as {
      situation?: string;
      eventContext?: string;
    };

    const situation = payload.situation ?? '';
    const eventContext = payload.eventContext ?? '';

    // 1. 读取授权范围内的世界状态
    const worldContext = this.kvStore.getAccessibleState();
    const worldContextStr = Object.entries(worldContext)
      .map(([k, v]) => `  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('\n');

    // 2. 构造 Prompt
    const userPrompt = ENTITY_ACTION_PROMPT
      .replace('{entityName}', this.entityName)
      .replace('{background}', this.background)
      .replace('{values}', this.values)
      .replace('{situation}', situation)
      .replace('{eventContext}', eventContext)
      .replace('{worldContext}', worldContextStr || '(无可读取的世界信息)');

    // 3. 调用 LLM
    const systemPrompt = `你是 ${this.entityName}，一个具有自主意识的实体。` +
      `你的行动必须符合你的背景和价值观。` +
      `请始终以 JSON 格式输出你的行动。`;

    this.logger.info(`生成 "${this.entityName}" 的行动决策 (LLM)...`);
    try {
      // callLLMJSON 自带 markdown 代码块围栏容错
      const action = await this.callLLMJSON<Record<string, unknown>>(systemPrompt, userPrompt);

      this.logger.info(
        `"${this.entityName}" 决策: ${action.action ?? '(无)'}, ` +
        `目标: ${action.target ?? '无'}, ` +
        `强度: ${action.intensity ?? '未知'}, ` +
        `理由: ${(action.reasoning as string)?.slice(0, 60) ?? '无'}`,
      );

      // 4. 返回行动
      const reply = createReply(msg, 'entity.action', {
        entityId: this.id,
        entityName: this.entityName,
        ...action,
      });

      await this.messageBus.send(reply);
      this.addToContext('assistant', `[行动] ${action.action}`);
      this.saveContext();

    } catch (err) {
      this.logger.error('生成行动失败:', err);

      // 失败时返回一个兜底行动
      const fallbackAction = `${this.entityName} 静观其变，等待事态发展。`;
      const reply = createReply(msg, 'entity.action', {
        entityId: this.id,
        entityName: this.entityName,
        action: fallbackAction,
        reasoning: '无法做出决定',
        target: null,
        intensity: 'subtle',
        expectedOutcome: '保持现状',
      });

      await this.messageBus.send(reply);
      // 兜底行动同样计入自身历史（否则上下文与实际输出不一致）
      this.addToContext('assistant', `[行动] ${fallbackAction}`);
      this.saveContext();
    }
  }
}
