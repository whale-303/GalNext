import { BaseAgent } from './BaseAgent.js';
import type { AgentDependencies } from '../core/IAgent.js';
import type { AgentMessage } from '../core/messages.js';
import { createMessage } from '../core/messages.js';
import type { AgentType, ChatMessage, SimulationConfig } from '../core/types.js';
import type { IteratorConfig } from '../core/IAgentFactory.js';
import type { IWorldKVStore } from '../core/IWorldKVStore.js';
import type { IIteratorControl } from '../core/IAgentControl.js';
import { ITERATOR_EVALUATE_PROMPT, ITERATOR_EXPAND_PROMPT, ITERATOR_BUILD_WORLD_PROMPT, ITERATOR_SYSTEM_PROMPT } from './prompts.js';
import { normalizeEntityId } from '../utils/entity.js';
import { AccessDeniedError } from '../core/IScopedKVStore.js';

/** evaluateWorld() 的返回结构 */
interface EvaluationResult {
  shouldCreateEvent: boolean;
  triggerType: 'causal' | 'threshold' | 'temporal' | 'stochastic' | 'none';
  reasoning: string;
  suggestedEventDirection?: string;
}

/**
 * Iterator Agent —— 世界推演调度者。
 *
 * 三层架构的顶层。负责：
 * 1. buildInitialWorld(rules) → LLM 根据规则生成随机初始世界
 * 2. evaluateWorld() → 四驱动机制检查（因果链/阈值/时间/随机）
 *         → shouldCreateEvent? → expandWorld() → dispatchEvent()
 *         → !shouldCreateEvent? → 休眠等待
 * 3. 接收 Subject 的回报，更新世界状态
 * 4. 循环直到达到最大推演轮次
 *
 * 状态机: BUILD → EVALUATE → EXPAND → WAITING → (循环)
 *
 * I/O 特征：
 *   - KV: 全局读写（authorizedKeys = ['*']）
 *   - 消息: 发送 'event.dispatch'/'event.intel' 给 Subject
 *          接收 'event.report'/'event.completed'
 *   - 子 Agent: 通过 factory.createSubject() 创建 Subject
 */
export class IteratorAgent extends BaseAgent implements IIteratorControl {
  private readonly worldStore: IWorldKVStore;
  private readonly maxLoops: number;
  private readonly maxSubjectTurns: number;
  private loopCount = 0;
  private activeSubjects = new Set<string>();
  private eventCounter = 0;
  private aborted = false;
  private worldRules: string | null = null;
  private consecutiveStableTicks = 0;

  constructor(deps: AgentDependencies, config: IteratorConfig) {
    super(deps);
    this.worldStore = config.worldStore;
    this.maxLoops = config.maxLoops ?? 100;
    this.maxSubjectTurns = config.maxSubjectTurns ?? 20;
  }

  protected getAgentType(): AgentType {
    return 'iterator';
  }

  async handleMessage(msg: AgentMessage): Promise<void> {
    switch (msg.type) {
      case 'event.report': {
        const payload = msg.payload as {
          eventId?: string;
          progress?: string;
          turn?: number;
        };
        // 设计稿要求 Iterator "实时读取回报"：日志 + 上下文均需留痕（Rule 3）
        this.logger.info(
          `Subject 回报: ${payload.eventId}, 回合 ${payload.turn}`,
        );
        this.addToContext('user',
          `[事件进展] ${payload.eventId} 回合${payload.turn}: ` +
          `${payload.progress?.slice(0, 200) ?? '(无进展描述)'}`);
        break;
      }

      case 'event.completed': {
        const payload = msg.payload as {
          eventId?: string;
          summary?: string;
          affectedKV?: Record<string, unknown>;
          totalTurns?: number;
          deadEntities?: string[];
        };
        this.logger.info(
          `Subject 完成: ${payload.eventId}, ` +
          `${payload.totalTurns} 回合, 摘要: ${payload.summary?.slice(0, 50)}`,
        );

        // 应用 Subject 的 KV 变更（容错：Subject 可能上报了超出其授权范围的 key）
        if (payload.affectedKV) {
          for (const [key, value] of Object.entries(payload.affectedKV)) {
            try {
              this.kvStore.set?.(key, value);
            } catch (err) {
              if (err instanceof AccessDeniedError) {
                this.logger.warn(
                  `跳过 Subject 上报的未授权 KV key: "${key}" — ${err.message}`,
                );
              } else {
                throw err;
              }
            }
          }
        }

        // 记录事件到 KV
        this.kvStore.set?.(
          `event.${payload.eventId}.status`,
          'completed',
        );
        this.kvStore.set?.(
          `event.${payload.eventId}.summary`,
          payload.summary ?? '',
        );

        this.activeSubjects.delete(msg.from);
        this.addToContext('assistant',
          `[${payload.eventId} 完成] ${payload.summary?.slice(0, 200)}`);

        // 死亡移除：Subject 上报的死亡实体由 Iterator 统一执行世界级清理
        // （KV 标记 + shutdown + 总线注销 + 工厂移除，见 framework-design §5.17）
        if (Array.isArray(payload.deadEntities)) {
          for (const rawId of payload.deadEntities) {
            await this.removeDeadEntity(
              normalizeEntityId(String(rawId)),
              payload.eventId ?? 'unknown',
            );
          }
        }

        // 设计稿 I/O 要求：Iterator "提供最新动向"——
        // 向其余活跃 Subject 推送 event.intel，告知世界最新变化
        for (const subjectId of this.activeSubjects) {
          await this.messageBus.send(createMessage(
            this.id, subjectId, 'event.intel',
            { update: `事件 ${payload.eventId} 已完成: ${payload.summary?.slice(0, 200) ?? '(无摘要)'}` },
          ));
          this.logger.info(`推送最新动向给 Subject "${subjectId}"`);
        }
        break;
      }

      case 'system.error': {
        const payload = msg.payload as { eventId?: string; error?: string };
        this.logger.error(`Subject 错误: ${payload.eventId}`, payload.error);
        this.activeSubjects.delete(msg.from);
        break;
      }

      case 'system.shutdown': {
        this.logger.info('收到关闭通知，执行优雅退出');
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

  // ========== 推演主循环 ==========

  /**
   * 启动世界推演。
   * 由外部（World 或 Demo）调用来开始推演。
   */
  async startSimulation(config: SimulationConfig): Promise<void> {
    this.setStatus('running');
    this.logger.info('=== 世界推演开始 ===');

    // Phase 1: 世界构建阶段 —— 根据 rules 通过 LLM 生成初始世界
    if (config.worldRules) {
      this.worldRules = config.worldRules;
      this.logger.info('检测到世界构建规则，启动 LLM 世界生成...');
      await this.buildInitialWorld();
      // 将规则持久化到 KV，确保后续 expandWorld() 和存档恢复后仍可读取
      this.kvStore.set?.('worldview.rules.content', config.worldRules);
      this.logger.info('世界构建阶段完成，规则已持久化到 worldview.rules.content');
    }

    // 写入初始世界状态（向后兼容：硬编码预设或手动传入的固定 KV 数据）
    this.logger.info('进入主推演循环...');
    if (config.initialWorldState) {
      for (const [key, value] of Object.entries(config.initialWorldState)) {
        this.kvStore.set?.(key, value);
      }
    }

    try {
      while (this.loopCount < this.maxLoops && !this.aborted) {
        this.loopCount++;
        this.logger.info(`=== 第 ${this.loopCount}/${this.maxLoops} 轮 ===`);

        // 递增全局 tick
        const currentTick = this.loopCount;
        this.kvStore.set?.('global.tick', currentTick);

        // 1. 评估世界状态（四驱动机制）
        const evaluation = await this.evaluateWorld();

        if (evaluation.shouldCreateEvent) {
          // 2. 触发事件 → 扩充世界状态 + 派发事件
          this.consecutiveStableTicks = 0;
          this.kvStore.set?.('global.consecutiveStableTicks', 0);
          this.logger.info(
            `触发事件创建 | 类型: ${evaluation.triggerType} | ${evaluation.reasoning.slice(0, 80)}`,
          );
          await this.expandWorld(evaluation.suggestedEventDirection);
        } else {
          // 无事件触发 → 记录稳定 Tick
          this.consecutiveStableTicks++;
          this.kvStore.set?.('global.consecutiveStableTicks', this.consecutiveStableTicks);
          this.logger.info(
            `世界处于稳态，无事件触发 | ` +
            `触发检查: ${evaluation.reasoning.slice(0, 60)} | ` +
            `连续稳态: ${this.consecutiveStableTicks} Tick`,
          );
        }

        // 检查是否有活跃的 Subject，给它们时间完成
        if (this.activeSubjects.size > 0) {
          this.logger.info(`活跃 Subject: [${[...this.activeSubjects].join(', ')}]`);
          // 等待 Subject 完成事件推演，避免 CPU 空转
          await new Promise(resolve => setTimeout(resolve, 2000));
        } else if (!evaluation.shouldCreateEvent) {
          // 世界真正稳态且无活跃 Subject → 延长休眠，避免高频空转
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
      }

      this.logger.info(
        `=== 世界推演结束: ${this.loopCount} 轮 ===`,
      );

      if (this.aborted) {
        this.logger.info('=== 世界推演被中断 ===');
      }

    } catch (err) {
      this.logger.error('推演出错:', err);
      this.setStatus('error');
    }

    // 仅在未出错时标记完成，避免 error 状态被覆盖
    if (this.status !== 'error') {
      this.setStatus('completed');
    }
  }

  /**
   * 中断推演。
   * 设置中止标志，使 startSimulation 主循环在下次检查时退出。
   */
  abort(): void {
    this.aborted = true;
    this.logger.info('收到中断请求');
  }

  // ========== 世界构建（Phase 1） ==========

  /**
   * 根据 worldRules 通过 LLM 生成初始世界状态。
   * 仅在 startSimulation 阶段调用一次。
   */
  private async buildInitialWorld(): Promise<void> {
    if (!this.worldRules) {
      this.logger.warn('buildInitialWorld 调用但 worldRules 为空，跳过');
      return;
    }

    const userPrompt = ITERATOR_BUILD_WORLD_PROMPT
      .replace('{worldRules}', this.worldRules);

    try {
      const result = await this.callLLMJSON<{
        newEntries: Record<string, string>;
        reasoning: string;
      }>(ITERATOR_SYSTEM_PROMPT, userPrompt);

      // 写入生成的 KV 条目（容错：LLM 可能生成非法 key 前缀）
      if (result.newEntries) {
        let skippedCount = 0;
        let writtenCount = 0;
        for (const [key, value] of Object.entries(result.newEntries)) {
          try {
            if (this.kvStore.trySet) {
              const ok = this.kvStore.trySet(key, value);
              if (ok) {
                writtenCount++;
              } else {
                skippedCount++;
                this.logger.warn(
                  `跳过未授权的 buildInitialWorld KV key: "${key}"`,
                );
              }
            } else if (this.kvStore.set) {
              this.kvStore.set(key, value);
              writtenCount++;
            }
          } catch (err) {
            if (err instanceof AccessDeniedError) {
              skippedCount++;
              this.logger.warn(
                `跳过未授权的 buildInitialWorld KV key: "${key}" — ${err.message}`,
              );
            } else {
              throw err;
            }
          }
        }
        this.logger.info(
          `[世界构建] 初始世界生成完成: ${writtenCount} 条写入` +
          `${skippedCount > 0 ? `, ${skippedCount} 条跳过` : ''}`,
        );
      }

      this.addToContext('user',
        `[世界构建] ${result.reasoning?.slice(0, 200)}`);

      // 初始化推演追踪键（在 LLM 生成的 KV 写入之后，确保覆盖可能的 LLM 输出）
      this.kvStore.set?.('global.lastEvaluationTick', 0);
      this.kvStore.set?.('global.consecutiveStableTicks', 0);
      this.kvStore.set?.('global.tick', 0);
      this.consecutiveStableTicks = 0;
      this.logger.info('[世界构建] 推演追踪键已初始化 (tick=0, stableTicks=0)');

    } catch (err) {
      this.logger.error('LLM 世界构建失败:', err);
      // 兜底：如果 LLM 构建失败，推演仍可继续（从空世界开始或使用 initialWorldState）
      this.logger.warn('世界构建失败，推演将从当前状态继续');
    }
  }

  // ========== 世界评估 ==========

  /**
   * 评估当前世界状态，通过四驱动机制决定是否创建新事件。
   * 返回结构化评估结果，包含触发类型和推理。
   */
  private async evaluateWorld(): Promise<EvaluationResult> {
    // 如果有活跃的 Subject 正在工作，不创建新事件
    if (this.activeSubjects.size > 0) {
      this.logger.info(
        `世界评估: 跳过（${this.activeSubjects.size} 个活跃 Subject 正在工作中）`,
      );
      return {
        shouldCreateEvent: false,
        triggerType: 'none',
        reasoning: `${this.activeSubjects.size} 个活跃 Subject 正在工作中，等待完成`,
      };
    }

    // 读取当前 tick（startSimulation 主循环已写入）并同步稳定计数
    const currentTick = (this.kvStore.get?.('global.tick') as number) ?? this.loopCount;
    this.kvStore.set?.('global.consecutiveStableTicks', this.consecutiveStableTicks);

    const kvStateStr = this.buildKVStateString();

    const userPrompt = ITERATOR_EVALUATE_PROMPT
      .replace('{kvState}', kvStateStr || '(空世界)');

    this.logger.info('正在进行世界状态评估 (LLM, 四驱动机制)...');
    try {
      const result = await this.callLLMJSON<{
        shouldCreateEvent: boolean;
        triggerType: string;
        reasoning: string;
        suggestedEventDirection?: string;
      }>(ITERATOR_SYSTEM_PROMPT, userPrompt);

      // 规范化 triggerType
      const validTypes = ['causal', 'threshold', 'temporal', 'stochastic', 'none'];
      const triggerType = validTypes.includes(result.triggerType)
        ? result.triggerType as EvaluationResult['triggerType']
        : 'none';

      let evaluation: EvaluationResult = {
        shouldCreateEvent: result.shouldCreateEvent,
        triggerType,
        reasoning: result.reasoning,
        suggestedEventDirection: result.suggestedEventDirection,
      };

      // ==========================================
      // 代码层覆盖：首 Tick 强制触发 + 随机注入
      // LLM 负责定性分析（因果链/阈值/时间触发），代码负责定量决策。
      // ==========================================

      const lastEventTick = (this.kvStore.get?.('global.lastEventTick') as number) ?? 0;

      // 覆盖 1：首 Tick 强制创建事件（世界刚构建完，必须有事件激活剧情）
      if (!evaluation.shouldCreateEvent && currentTick === 1 && lastEventTick === 0) {
        evaluation = {
          shouldCreateEvent: true,
          triggerType: 'temporal',
          reasoning: '首 Tick 强制触发：新世界需要事件来激活实体和建立关系',
          suggestedEventDirection:
            evaluation.suggestedEventDirection ||
            '世界初启事件——引入冲突或机遇，激活各实体的行动',
        };
        this.logger.info('⚡ 代码层覆盖: 首 Tick 强制创建事件');
      }

      // 覆盖 2：代码驱动的随机注入（连续稳态 ≥5 Tick + 20% 概率）
      if (!evaluation.shouldCreateEvent && this.consecutiveStableTicks >= 5) {
        const roll = Math.random();
        if (roll < 0.2) {
          evaluation = {
            shouldCreateEvent: true,
            triggerType: 'stochastic',
            reasoning:
              `代码层随机注入触发 (roll=${roll.toFixed(2)} < 0.2, ` +
              `连续稳态=${this.consecutiveStableTicks} Tick)`,
            suggestedEventDirection:
              evaluation.suggestedEventDirection ||
              '随机扰动事件——远方传来的消息、意外的访客、或突发的自然现象',
          };
          this.logger.info(`🎲 代码层覆盖: 随机注入触发 (roll=${roll.toFixed(2)})`);
        } else {
          this.logger.debug(
            `随机注入未触发 (roll=${roll.toFixed(2)} >= 0.2, ` +
            `连续稳态=${this.consecutiveStableTicks} Tick)`,
          );
        }
      }

      this.addToContext('user',
        `[世界评估] ${evaluation.shouldCreateEvent ? '触发事件' : '稳态'} ` +
        `| 触发类型: ${evaluation.triggerType} | ${evaluation.reasoning}`);

      // 更新评估追踪键
      this.kvStore.set?.('global.lastEvaluationTick', currentTick);
      this.logger.info(
        `世界评估结果: shouldCreateEvent=${evaluation.shouldCreateEvent}, ` +
        `triggerType=${evaluation.triggerType}, reasoning=${evaluation.reasoning.slice(0, 80)}`,
      );

      return evaluation;
    } catch (err) {
      // 兜底：LLM 失败时默认创建事件（fail open），确保推演持续推进
      this.logger.warn('LLM 世界评估失败，默认创建事件（fail open）:', err);
      this.kvStore.set?.('global.lastEvaluationTick', currentTick);
      return {
        shouldCreateEvent: true,
        triggerType: 'stochastic',
        reasoning: 'LLM 评估失败，默认创建事件以保持推演推进',
      };
    }
  }

  // ========== 扩充世界 ==========

  /**
   * 扩充世界状态。
   * 通过 LLM 生成新的设定、实体或事件。
   *
   * @param suggestedDirection 来自 evaluateWorld() 的建议事件方向（可选），
   *   注入到 Prompt 中引导 LLM 生成符合触发机制的事件。
   */
  private async expandWorld(suggestedDirection?: string): Promise<void> {
    const kvStateStr = this.buildKVStateString();

    // 从 KV 读取世界构建规则（存档恢复后仍然可用）
    const rulesContent = this.worldStore.get('worldview.rules.content') as string | undefined;

    // 如果有建议方向，将其注入到 Prompt 的用户消息中
    let userPrompt = ITERATOR_EXPAND_PROMPT
      .replace('{kvState}', kvStateStr || '(初始世界，请开始创造)')
      .replace('{worldRules}', rulesContent || '（无特殊规则约束，自由创造）');

    if (suggestedDirection) {
      userPrompt = `## 事件方向建议（来自世界评估）\n${suggestedDirection}\n\n---\n\n` + userPrompt;
    }

    this.logger.info('正在扩充世界状态 (LLM)...');
    if (suggestedDirection) {
      this.logger.info(`事件方向建议: ${suggestedDirection.slice(0, 100)}`);
    }
    try {
      const result = await this.callLLMJSON<{
        newEntries: Record<string, string>;
        newEvent: {
          eventId: string;
          description: string;
          involvedEntities: string[];
          initialWorldview: string;
        };
        reasoning: string;
      }>(ITERATOR_SYSTEM_PROMPT, userPrompt);

      // 写入新增的 KV 条目（容错：LLM 可能生成非法 key 前缀）
      if (result.newEntries) {
        let skippedCount = 0;
        let writtenCount = 0;
        for (const [key, value] of Object.entries(result.newEntries)) {
          try {
            if (this.kvStore.trySet) {
              const ok = this.kvStore.trySet(key, value);
              if (ok) {
                writtenCount++;
              } else {
                skippedCount++;
                this.logger.warn(
                  `跳过未授权的 expandWorld KV key: "${key}"`,
                );
              }
            } else if (this.kvStore.set) {
              this.kvStore.set(key, value);
              writtenCount++;
            }
          } catch (err) {
            if (err instanceof AccessDeniedError) {
              skippedCount++;
              this.logger.warn(
                `跳过未授权的 expandWorld KV key: "${key}" — ${err.message}`,
              );
            } else {
              throw err;
            }
          }
        }
        this.logger.info(
          `扩充世界状态: ${writtenCount} 条写入, ` +
          `${skippedCount > 0 ? `${skippedCount} 条跳过` : '0 条跳过'}`,
        );
      }

      // 创建新事件
      if (result.newEvent && result.newEvent.description) {
        await this.dispatchEvent(result.newEvent);
      }

      // 事件创建成功后重置稳定追踪
      this.consecutiveStableTicks = 0;
      this.kvStore.set?.('global.consecutiveStableTicks', 0);
      this.kvStore.set?.('global.lastEventTick', this.loopCount);

      this.addToContext('user',
        `[扩充] ${result.reasoning?.slice(0, 200)}`);

    } catch (err) {
      this.logger.error('扩充世界失败:', err);
    }
  }

  // ========== 派发事件 ==========

  /**
   * 创建 Subject Agent 并派发事件。
   */
  private async dispatchEvent(event: {
    eventId: string;
    description: string;
    involvedEntities: string[];
    initialWorldview: string;
  }): Promise<void> {
    this.eventCounter++;
    const eventId = event.eventId || `evt_${String(this.eventCounter).padStart(3, '0')}`;

    // 确定该 Subject 可访问的 KV 范围
    const normalizedEntities = event.involvedEntities.map(eid => normalizeEntityId(eid));

    // 代码守卫：过滤已死亡实体（LLM 可能仍点名死者，Prompt 约束的定量兜底）
    const livingEntities = normalizedEntities.filter(eid => {
      const isDead = this.kvStore.get<string>(`entity.${eid}.status`) === 'dead';
      if (isDead) {
        this.logger.warn(`事件 ${eventId} 点名了已死亡实体 "${eid}"，已过滤`);
      }
      return !isDead;
    });

    if (normalizedEntities.length > 0 && livingEntities.length === 0) {
      this.logger.warn(`事件 ${eventId} 涉及的实体已全部死亡，跳过派发`);
      return;
    }

    const authorizedKeys = [
      'worldview.**',
      `event.${eventId}.**`,
      ...livingEntities.map(eid => `entity.${eid}.**`),
      ...livingEntities.flatMap(eid => [
        `relation.${eid}.*`,
        `relation.*.${eid}`,
      ]),
    ];

    // 写入事件初始信息到 KV
    this.kvStore.set?.(`event.${eventId}.description`, event.description);
    this.kvStore.set?.(`event.${eventId}.status`, 'active');
    this.kvStore.set?.(`event.${eventId}.involvedEntities`,
      livingEntities.join(','));

    // 通过工厂创建 Subject Agent
    const subject = await this.factory.createSubject({
      eventId,
      eventDescription: event.description,
      authorizedKeys,
      parentIteratorId: this.id,
      llmProvider: this.llmProvider,
      messageBus: this.messageBus,
      worldStore: this.worldStore,
      maxTurns: this.maxSubjectTurns,
    });

    await subject.initialize();
    this.activeSubjects.add(subject.id);

    this.logger.info(`派发事件: ${eventId}`);

    // 发送事件给 Subject
    await this.messageBus.send(createMessage(
      this.id,
      subject.id,
      'event.dispatch',
      {
        eventId,
        description: event.description,
        involvedEntities: livingEntities,
        initialWorldview: event.initialWorldview,
      },
    ));
  }

  /**
   * 移除已死亡的实体（世界级清理，见 framework-design §5.17）。
   *
   * KV 采用"标记保留档案"策略：写 entity.<id>.status = 'dead'，
   * 保留 name/background/relation 等作为世界史料；
   * Agent 实例则完整移除：shutdown → 总线注销 → 工厂登记移除
   * （Compactor 下轮同步时自动剔除监控）。
   */
  private async removeDeadEntity(entityId: string, eventId: string): Promise<void> {
    // 1. KV 标记（幂等）
    this.kvStore.set?.(`entity.${entityId}.status`, 'dead');

    // 2. Agent 实例清理
    const agent = this.factory.getAgent(entityId);
    if (agent) {
      try {
        await agent.shutdown();
      } catch (err) {
        this.logger.warn(`死亡实体 "${entityId}" shutdown 失败（继续移除）:`, err);
      }
    }
    this.messageBus.unregister(entityId);
    this.factory.removeAgent(entityId);

    // 3. 留痕（Rule 3 可观测性）
    this.logger.info(`[死亡移除] entity ${entityId}（事件 ${eventId}）`);
    this.addToContext('user',
      `[死亡移除] 实体 ${entityId} 在事件 ${eventId} 中死亡/退场，已从世界移除`);
  }

  // ========== 工具方法 ==========

  private buildKVStateString(): string {
    const parts: string[] = [];
    for (const key of this.worldStore.keys()) {
      const value = this.worldStore.get(key);
      const valStr = typeof value === 'string'
        ? value.length > 300 ? value.slice(0, 300) + '...' : value
        : JSON.stringify(value);
      parts.push(`  ${key}: ${valStr}`);
    }
    return parts.slice(0, 60).join('\n');
  }
}
