import { BaseAgent } from './BaseAgent.js';
import type { AgentDependencies, IAgent } from '../core/IAgent.js';
import type { AgentMessage } from '../core/messages.js';
import { createMessage } from '../core/messages.js';
import type { AgentType, ChatMessage } from '../core/types.js';
import type { CompactorConfig } from '../core/IAgentFactory.js';
import type { IWorldKVStore } from '../core/IWorldKVStore.js';
import type { ICompactorControl } from '../core/IAgentControl.js';
import { COMPACTOR_SUMMARIZE_PROMPT, COMPACTOR_SYSTEM_PROMPT } from './prompts.js';

/**
 * Compactor Agent —— 上下文压缩器。
 *
 * 横切关注点 Agent。监控所有 Agent 的上下文使用量，
 * 当超出阈值时自动压缩旧消息为结构化摘要。
 *
 * I/O 特征：
 *   - KV: 可以写入 Agent 上下文摘要（通过消息总线间接修改）
 *   - 消息: 发送 'compact.request' 给目标 Agent
 *   - 子 Agent: 无
 */
export class CompactorAgent extends BaseAgent implements ICompactorControl {
  private readonly worldStore: IWorldKVStore;
  private readonly thresholdTokens: number;
  private readonly checkIntervalMs = 10000; // 每 10 秒检查一次
  private registeredAgents: IAgent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: AgentDependencies, config: CompactorConfig) {
    super(deps);
    this.worldStore = config.worldStore;
    this.thresholdTokens = config.contextThresholdTokens ?? 8000;
  }

  protected getAgentType(): AgentType {
    return 'compactor';
  }

  async handleMessage(msg: AgentMessage): Promise<void> {
    // Compactor 通常不接收消息，它是主动式（定时触发）
    // 但可以通过消息触发手动压缩
    switch (msg.type) {
      case 'compact.request': {
        // 被请求压缩某个 Agent
        const targetId = (msg.payload as { targetId?: string })?.targetId;
        if (targetId) {
          await this.compactAgent(targetId);
        } else {
          this.logger.warn(
            `收到无 targetId 的 compact.request (来自 ${msg.from})，已忽略`,
          );
        }
        break;
      }

      case 'compact.completed': {
        // 目标 Agent 完成上下文替换后的确认回执
        const payload = msg.payload as { status?: string; receiverId?: string };
        this.logger.info(
          `压缩确认: ${payload.receiverId ?? msg.from} status=${payload.status ?? 'ok'}`,
        );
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
        this.logger.info('收到关闭通知，停止监控并退出');
        this.stopMonitoring();
        await this.shutdown();
        break;
      }

      default:
        await this.handleUnknownMessage(msg);
    }
  }

  override async initialize(): Promise<void> {
    await super.initialize();
    this.logger.info(
      `Compactor 启动, 阈值=${this.thresholdTokens} tokens, ` +
      `检查间隔=${this.checkIntervalMs}ms`,
    );
  }

  // ========== 主循环 ==========

  /**
   * 启动定时压缩检查。
   *
   * 传入初始 agent 列表，但之后的每次检查会通过 factory.getCreatedAgents()
   * 自动发现动态创建的新 agent（Subject、Entity 等）。
   *
   * @param agents 要监控的初始 Agent 列表（可选，可由 factory 自动发现）
   */
  startMonitoring(agents?: IAgent[]): void {
    if (agents) {
      for (const a of agents) {
        if (!this.registeredAgents.some(r => r.id === a.id)) {
          this.registeredAgents.push(a);
        }
      }
    }

    if (this.timer) return; // 避免重复启动

    this.timer = setInterval(() => {
      this.checkAndCompact().catch(err => {
        this.logger.error('压缩检查出错:', err);
      });
    }, this.checkIntervalMs);

    this.logger.info(`开始监控，已注册 ${this.registeredAgents.length} 个 Agent`);
  }

  /** 停止监控 */
  stopMonitoring(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.logger.info('停止监控');
  }

  override async shutdown(): Promise<void> {
    this.stopMonitoring();
    await super.shutdown();
  }

  // ========== 压缩逻辑 ==========

  private async checkAndCompact(): Promise<void> {
    // 通过工厂自动发现动态创建的 Agent（Subject、Entity 等）
    this.syncAgentsFromFactory();

    // 移除已完成的 agent 以释放引用（可选优化）
    this.registeredAgents = this.registeredAgents.filter(
      a => a.status !== 'completed' && a.status !== 'error',
    );

    for (const agent of this.registeredAgents) {
      if (agent.id === this.id) continue; // 不压缩自己
      if (agent.status === 'completed' || agent.status === 'error') continue;

      const context = agent.getContext();
      const usedPercent = this.llmProvider.contextWindow > 0
        ? context.estimatedTokens / this.llmProvider.contextWindow
        : 0;

      if (context.estimatedTokens >= this.thresholdTokens) {
        this.logger.info(
          `Agent "${agent.id}" 上下文超阈值: ` +
          `${context.estimatedTokens}/${this.thresholdTokens} tokens ` +
          `(${(usedPercent * 100).toFixed(0)}%)`,
        );
        await this.compactAgentById(agent);
      }
    }
  }

  /**
   * 从工厂双向同步 Agent 列表：
   * 发现并注册动态创建的新 Agent；剔除已从工厂移除的 Agent
   * （如死亡移除的 Entity，见 framework-design §5.17）。
   *
   * 注意：经 startMonitoring(agents) 参数补种、但不在工厂登记表中的
   * Agent 也会在此被剔除（引擎/demo 均不使用该参数）。
   */
  private syncAgentsFromFactory(): void {
    try {
      const factoryAgents = this.factory.getCreatedAgents();
      const factoryIds = new Set(factoryAgents.map(fa => fa.id));
      let newCount = 0;

      // 剔除：不再存在于工厂登记表中的 agent
      const before = this.registeredAgents.length;
      this.registeredAgents = this.registeredAgents.filter(r => factoryIds.has(r.id));
      const removedCount = before - this.registeredAgents.length;

      // 发现：工厂中新出现的 agent
      for (const fa of factoryAgents) {
        if (fa.id === this.id) continue; // 不算自己
        if (!this.registeredAgents.some(r => r.id === fa.id)) {
          this.registeredAgents.push(fa);
          newCount++;
        }
      }

      if (newCount > 0 || removedCount > 0) {
        this.logger.info(
          `同步 Agent 列表: +${newCount} / -${removedCount}，` +
          `当前监控总数: ${this.registeredAgents.length}`,
        );
      }
    } catch (err) {
      this.logger.debug('同步 Agent 列表失败:', err);
    }
  }

  /**
   * 通过 agentId 压缩（消息触发入口）
   */
  private async compactAgent(targetId: string): Promise<void> {
    const agent = this.registeredAgents.find(a => a.id === targetId);
    if (!agent) {
      this.logger.warn(`Agent "${targetId}" 未找到`);
      return;
    }
    await this.compactAgentById(agent);
  }

  /**
   * 压缩指定 Agent 的上下文。
   *
   * 所有操作通过 IAgent 接口进行：
   * 1. agent.getContext() → 获取当前上下文
   * 2. agent.getAuthorizedKeys() → 获取权限声明
   * 3. agent.getKVStore().getAccessibleState() → 读取相关 KV
   * 4. LLM → 生成压缩摘要
   * 5. 通过消息总线发送压缩结果
   */
  private async compactAgentById(agent: IAgent): Promise<void> {
    try {
      const context = agent.getContext();
      const authorizedKeys = agent.getAuthorizedKeys();
      const kvState = agent.getKVStore().getAccessibleState();

      // 保留最近 5 条消息不压缩
      const KEEP_RECENT = 5;
      const recentMessages = context.recentMessages.slice(-KEEP_RECENT);
      const messagesToCompress = context.recentMessages.slice(0, -KEEP_RECENT);

      if (messagesToCompress.length === 0) {
        this.logger.debug(`Agent "${agent.id}" 没有需要压缩的消息`);
        return;
      }

      // 格式化要压缩的消息
      const compressStr = messagesToCompress
        .map(m => `[${m.role}] ${m.content.slice(0, 300)}`)
        .join('\n');

      const recentStr = recentMessages
        .map(m => `[${m.role}] ${m.content.slice(0, 300)}`)
        .join('\n');

      const kvStateStr = Object.entries(kvState)
        .map(([k, v]) => `  ${k}: ${typeof v === 'string' ? v.slice(0, 200) : JSON.stringify(v)}`)
        .join('\n');

      // 构造压缩 Prompt
      const userPrompt = COMPACTOR_SUMMARIZE_PROMPT
        .replace('{recentMessages}', recentStr)
        .replace('{messagesToCompress}', compressStr)
        .replace('{kvState}', kvStateStr);

      // 调用 LLM 生成摘要
      const result = await this.callLLMJSON<{
        summary: string;
        keyFacts: string[];
        relationChanges: Record<string, string>;
        discardedInfo: string;
      }>(COMPACTOR_SYSTEM_PROMPT, userPrompt);

      // 通过消息总线发送压缩结果给目标 Agent
      await this.messageBus.send(createMessage(
        this.id,
        agent.id,
        'compact.request',
        {
          action: 'replace_context',
          newContext: {
            summary: result.summary,
            keyFacts: result.keyFacts,
            recentMessages: recentMessages.map(m => ({ role: m.role, content: m.content })),
          },
        },
      ));

      this.logger.info(
        `压缩完成: Agent "${agent.id}", ` +
        `${messagesToCompress.length} 条消息 → 摘要 (${result.summary.length} 字)`,
      );

    } catch (err) {
      this.logger.error(`压缩 Agent "${agent.id}" 失败:`, err);
    }
  }
}
