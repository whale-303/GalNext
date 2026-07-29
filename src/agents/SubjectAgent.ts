import { BaseAgent } from './BaseAgent.js';
import type { AgentDependencies } from '../core/IAgent.js';
import type { AgentMessage } from '../core/messages.js';
import { createMessage } from '../core/messages.js';
import type { AgentType, ChatMessage } from '../core/types.js';
import type { SubjectConfig } from '../core/IAgentFactory.js';
import type { IWorldKVStore } from '../core/IWorldKVStore.js';
import { SUBJECT_ANALYZE_PROMPT, SUBJECT_SIMULATE_PROMPT, SUBJECT_SYSTEM_PROMPT } from './prompts.js';
import { normalizeEntityId } from '../utils/entity.js';
import { AccessDeniedError } from '../core/IScopedKVStore.js';

/**
 * Subject Agent —— 事件模拟器。
 *
 * 聚焦于一个事件，逐回合调用 Entity Agent 进行推演。
 * I/O 特征：
 *   - KV: 读写 authorizedKeys 范围内的 key
 *   - 消息: 接收 Iterator 的 'event.dispatch'，发送 'event.report'/'event.completed'
 *          发送 'entity.request' 给 Entity，接收 'entity.action'
 *   - 子 Agent: 通过 factory.createEntity() 创建 Entity
 */
export class SubjectAgent extends BaseAgent {
  private readonly worldStore: IWorldKVStore;
  private readonly eventId: string;
  private readonly eventDescription: string;
  private readonly parentIteratorId: string;
  private readonly maxTurns: number;
  private turnCount = 0;
  private eventProgress = '';
  private involvedEntities: string[] = [];
  /** 本事件中已死亡/永久退场的实体（裸 ID），事件结束时经 event.completed 上报 Iterator */
  private deadEntities = new Set<string>();

  constructor(deps: AgentDependencies, config: SubjectConfig) {
    super(deps);
    this.worldStore = config.worldStore;
    this.eventId = config.eventId;
    this.eventDescription = config.eventDescription;
    this.parentIteratorId = config.parentIteratorId;
    this.maxTurns = config.maxTurns ?? 20;
  }

  protected getAgentType(): AgentType {
    return 'subject';
  }

  async handleMessage(msg: AgentMessage): Promise<void> {
    switch (msg.type) {
      case 'event.dispatch': {
        this.logger.info(`接收事件: ${this.eventId}`);
        this.addToContext('user', `[事件派发] ${this.eventDescription}`);
        await this.runEventLoop();
        break;
      }

      case 'event.intel': {
        // Iterator 推送的最新动向
        const update = (msg.payload as { update?: string })?.update ?? '';
        this.eventProgress += `\n[最新动向] ${update}`;
        this.logger.debug('收到动向更新');
        break;
      }

      case 'entity.action': {
        // 设计稿 I/O 要求：Subject Agent "实时输入Entity Agents并读取输出"
        // entity.action 是 Entity 对 entity.request 的响应，包含实体的行动决策。
        // callEntity() 通过 request() 已获取返回值用于模拟推演，
        // 此处作为二次确认：记录实体行动到上下文，保持完整的消息审计轨迹。
        const actionPayload = msg.payload as {
          entityId?: string;
          entityName?: string;
          action?: string;
          reasoning?: string;
          target?: string;
          intensity?: string;
          expectedOutcome?: string;
        };
        const actorName = actionPayload.entityName ?? actionPayload.entityId ?? msg.from;
        const action = actionPayload.action ?? '(无行动)';
        this.logger.info(`[${actorName}] → ${action}`);
        this.addToContext('assistant', `[${actorName}] ${action}`);
        break;
      }

      case 'system.error': {
        const payload = msg.payload as {
          reason?: string;
          messageType?: string;
          detail?: string;
          error?: string;
          eventId?: string;
        };
        this.logger.error(
          `收到错误通知 (来自 ${msg.from}): ${payload.detail ?? payload.error ?? JSON.stringify(payload)}`,
        );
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

  /**
   * 事件推演主循环。
   *
   * 每回合：
   * 1. 分析事件状态 → 确定下一个行动的 Entity
   * 2. 调用 Entity Agent → 获取行动
   * 3. 模拟推演 → 更新事件进展 + KV
   * 4. 判断是否结束
   */
  private async runEventLoop(): Promise<void> {
    this.setStatus('running');
    this.logger.info(`开始推演事件: ${this.eventId}, 最大回合数=${this.maxTurns}`);

    try {
      while (this.turnCount < this.maxTurns) {
        this.turnCount++;
        this.logger.info(`--- 第 ${this.turnCount}/${this.maxTurns} 回合 ---`);

        // 1. 分析：谁应该行动？事件是否已结束？
        const analysis = await this.analyzeEvent();
        // LLM 返回的 nextActor 可能带有 'entity.' 前缀，需要归一化
        const nextActor = analysis.nextActor ? normalizeEntityId(analysis.nextActor) : null;
        this.addToContext('user', `[分析] 下一位行动者: ${nextActor ?? '无'}`);

        if (analysis.isEventComplete) {
          await this.reportCompletion(analysis);
          return;
        }

        if (!nextActor) {
          this.logger.warn('分析结果为无行动者，判定事件结束');
          await this.reportCompletion({
            ...analysis,
            isEventComplete: true,
            completeReason: '无可用行动者',
          });
          return;
        }

        // 更新涉及实体列表
        if (!this.involvedEntities.includes(nextActor)) {
          this.involvedEntities.push(nextActor);
        }

        // 应用 KV 变更（容错：LLM 可能生成超出授权范围的 key）
        if (analysis.affectedKV) {
          for (const [key, value] of Object.entries(analysis.affectedKV)) {
            try {
              if (this.kvStore.trySet) {
                const ok = this.kvStore.trySet(key, value);
                if (!ok) {
                  this.logger.warn(
                    `跳过未授权的 analysis KV key: "${key}"，` +
                    `授权模式: [${this.kvStore.authorizedKeys.join(', ')}]`,
                  );
                }
              } else if (this.kvStore.set) {
                this.kvStore.set(key, value);
              }
            } catch (err) {
              if (err instanceof AccessDeniedError) {
                this.logger.warn(`跳过未授权的 analysis KV key: "${key}" — ${err.message}`);
              } else {
                throw err;
              }
            }
          }
        }

        // 2. 调用 Entity Agent
        const entityAction = await this.callEntity(
          nextActor,
          analysis.situation ?? '',
          this.eventDescription,
        );

        if (!entityAction) {
          this.logger.warn('Entity 未返回行动，跳过本回合');
          continue;
        }

        // 注：实体行动已由 entity.action handler（双路投递）记录到上下文，此处不再重复添加

        // 3. 模拟推演
        const simulation = await this.simulateOutcome(
          nextActor,
          (entityAction as Record<string, unknown>).action as string ?? '',
        );

        this.eventProgress += `\n回合${this.turnCount}: ` +
          `${nextActor} ${(entityAction as Record<string, unknown>).action}` +
          ` → ${(simulation as Record<string, unknown>).outcome ?? ''}`;

        this.logger.info(
          `回合${this.turnCount} 完成: ${nextActor} → ` +
          `${(entityAction as Record<string, unknown>).action} → ` +
          `${((simulation as Record<string, unknown>).outcome as string)?.slice(0, 80)}`,
        );

        // 应用推演后的 KV 变更（容错：LLM 可能生成超出授权范围的 key）
        const simAffectedKV = (simulation as Record<string, unknown>).affectedKV as Record<string, unknown> | undefined;
        if (simAffectedKV) {
          for (const [key, value] of Object.entries(simAffectedKV)) {
            try {
              if (this.kvStore.trySet) {
                const ok = this.kvStore.trySet(key, value);
                if (!ok) {
                  this.logger.warn(
                    `跳过未授权的 simulation KV key: "${key}"，` +
                    `授权模式: [${this.kvStore.authorizedKeys.join(', ')}]`,
                  );
                }
              } else if (this.kvStore.set) {
                this.kvStore.set(key, value);
              }
            } catch (err) {
              if (err instanceof AccessDeniedError) {
                this.logger.warn(`跳过未授权的 simulation KV key: "${key}" — ${err.message}`);
              } else {
                throw err;
              }
            }
          }
        }

        // 记录本回合死亡的实体（LLM 定性判断，见 SUBJECT_SIMULATE_PROMPT.deadEntities）
        this.recordDeadEntities(simulation);

        // 设计稿 I/O 要求：Subject "实时输入Entity Agents"——
        // 向受影响的已注册实体推送 entity.intel，告知推演结果
        await this.pushIntelToAffectedEntities(simulation, nextActor);

        // 4. 向 Iterator 实时上报
        await this.reportProgress();

        // 推演结果中可能包含终局判定
        const outcome = (simulation as Record<string, unknown>).outcome as string ?? '';
        if (outcome.includes('[事件结束]') || this.shouldAutoComplete()) {
          await this.reportCompletion({
            isEventComplete: true,
            completeReason: '推演自然结束',
            eventOutcome: outcome,
            affectedKV: simAffectedKV,
            nextActor: null,
            situation: null,
          });
          return;
        }
      }

      // 达到最大回合数，强制结束
      this.logger.info(`达到最大回合数 ${this.maxTurns}，强制结束事件`);
      await this.reportCompletion({
        isEventComplete: true,
        completeReason: `达到最大回合数 (${this.maxTurns})`,
        eventOutcome: this.eventProgress,
        nextActor: null,
        situation: null,
      });

    } catch (err) {
      this.logger.error('事件推演出错:', err);
      this.setStatus('error');
      // 向 Iterator 报告错误
      await this.messageBus.send(createMessage(
        this.id, this.parentIteratorId, 'system.error',
        { eventId: this.eventId, error: String(err) },
      ));
    }
  }

  // ========== 私有方法 ==========

  /** 分析事件状态 */
  private async analyzeEvent(): Promise<{
    nextActor: string | null;
    situation: string | null;
    isEventComplete: boolean;
    completeReason?: string;
    eventOutcome?: string;
    affectedKV?: Record<string, unknown>;
  }> {
    const kvState = this.kvStore.getAccessibleState();

    const kvStateStr = Object.entries(kvState)
      .map(([k, v]) => `  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('\n');

    const availableEntities = this.involvedEntities.length > 0
      ? this.involvedEntities.join(', ')
      : '(从 KV 中推断可用实体)';

    const authorizedKeysHint = this.kvStore.authorizedKeys
      .map(k => `"${k}"`)
      .join(', ');

    const userPrompt = SUBJECT_ANALYZE_PROMPT
      .replace('{eventDescription}', this.eventDescription)
      .replace('{eventProgress}', this.eventProgress || '事件刚开始')
      .replace('{availableEntities}', availableEntities)
      .replace('{authorizedKeys}', authorizedKeysHint)
      .replace('{kvState}', kvStateStr);

    this.logger.info(`分析事件状态 (LLM)...`);
    try {
      const analysisResult = await this.callLLMJSON(SUBJECT_SYSTEM_PROMPT, userPrompt);
      const analysisRecord = analysisResult as Record<string, unknown>;
      this.logger.info(
        `事件分析结果: nextActor=${analysisRecord.nextActor ?? '无'}, ` +
        `isComplete=${analysisRecord.isEventComplete}, ` +
        `${analysisRecord.isEventComplete ? '结束原因: ' + (analysisRecord.completeReason ?? '未知') : ''}`,
      );
      return analysisResult as {
        nextActor: string | null;
        situation: string | null;
        isEventComplete: boolean;
        completeReason?: string;
        eventOutcome?: string;
        affectedKV?: Record<string, unknown>;
      };
    } catch {
      // 兜底：判定结束
      return {
        nextActor: null,
        situation: null,
        isEventComplete: true,
        completeReason: '分析失败，安全终止',
      };
    }
  }

  /**
   * 记录推演结果中的死亡实体。
   *
   * LLM 在 simulateOutcome 中定性判断哪些实体死亡/永久退场（deadEntities 字段），
   * 此处累积到 this.deadEntities 并追加 [死亡] 标记到 eventProgress
   * （analyzeEvent 的 LLM 可见，配合 SUBJECT_ANALYZE_PROMPT 的死亡约束
   * 防止死者被选为 nextActor）。全局移除由 Iterator 在 event.completed 后执行。
   */
  private recordDeadEntities(simulation: unknown): void {
    const simRecord = simulation as Record<string, unknown>;
    const dead = simRecord.deadEntities;
    if (!Array.isArray(dead) || dead.length === 0) return;

    for (const rawId of dead) {
      const deadId = normalizeEntityId(String(rawId));
      if (this.deadEntities.has(deadId)) continue;
      this.deadEntities.add(deadId);
      this.eventProgress += `\n[死亡] ${deadId} 已死亡/永久退场`;
      this.addToContext('user', `[死亡] ${deadId} 已死亡/永久退场`);
      this.logger.info(`[死亡] 实体 "${deadId}" 在本事件中死亡/退场`);
    }
  }

  /** 调用 Entity Agent 并等待行动 */
  private async callEntity(
    entityId: string,
    situation: string,
    eventContext: string,
  ): Promise<unknown | null> {
    // LLM 返回的 entityId 可能带有 'entity.' 前缀，需要归一化
    const normalizedId = normalizeEntityId(entityId);

    try {
      // 代码守卫：死者不能再行动（LLM 约束的定量兜底）
      // 注：KV 读取需在 try 内——越权实体的 status 读取会抛 AccessDeniedError
      if (
        this.deadEntities.has(normalizedId) ||
        this.kvStore.get<string>(`entity.${normalizedId}.status`) === 'dead'
      ) {
        this.logger.warn(`实体 "${normalizedId}" 已死亡，拒绝调用其行动`);
        return null;
      }

      // 检查 Entity 是否已注册，未注册则通过工厂创建
      const registeredIds = this.messageBus.getRegisteredIds();
      if (!registeredIds.includes(normalizedId)) {
        this.logger.debug(`Entity "${normalizedId}" 未注册，通过工厂创建`);
        // 从 KV 读取该实体的信息
        const entityName = this.kvStore.get<string>(`entity.${normalizedId}.name`) ?? normalizedId;
        const background = this.kvStore.get<string>(`entity.${normalizedId}.background`) ?? '';
        const values = this.kvStore.get<string>(`entity.${normalizedId}.values`) ?? '';

        await this.factory.createEntity({
          entityId: normalizedId,
          entityName,
          background,
          values,
          authorizedKeys: [`entity.${normalizedId}.**`, 'worldview.**', `event.${this.eventId}.**`],
          parentSubjectId: this.id,
          llmProvider: this.llmProvider,
          messageBus: this.messageBus,
          worldStore: this.worldStore,
          writable: true,
          // 读宽写窄：可读全授权范围，但仅允许写自身上下文持久化键
          writableKeys: [`entity.${normalizedId}.context`],
        });
      }

      this.logger.info(`调用实体 "${normalizedId}" → 等待行动决策...`);

      // 发送请求并等待回复
      const reply = await this.messageBus.request(
        createMessage(
          this.id,
          normalizedId,
          'entity.request',
          { situation, eventContext },
        ),
        60000, // 60 秒超时
      );

      const actionPayload = reply.payload as Record<string, unknown>;
      this.logger.info(
        `实体 "${normalizedId}" 行动: ${actionPayload.action ?? '(无)'}, ` +
        `目标: ${actionPayload.target ?? '无'}, 强度: ${actionPayload.intensity ?? '未知'}`,
      );
      return reply.payload;

    } catch (err) {
      this.logger.error(`调用 Entity "${normalizedId}" 失败:`, err);
      return null;
    }
  }

  /** 模拟推演实体行动的结果 */
  private async simulateOutcome(
    entityId: string,
    action: string,
  ): Promise<unknown> {
    // LLM 返回的 entityId 可能带有 'entity.' 前缀，需要归一化
    const normalizedId = normalizeEntityId(entityId);
    const entityName = this.kvStore.get<string>(`entity.${normalizedId}.name`) ?? normalizedId;
    const kvState = this.kvStore.getAccessibleState();
    const kvStateStr = Object.entries(kvState)
      .map(([k, v]) => `  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('\n');

    const authorizedKeysHint = this.kvStore.authorizedKeys
      .map(k => `"${k}"`)
      .join(', ');

    const userPrompt = SUBJECT_SIMULATE_PROMPT
      .replace('{eventDescription}', this.eventDescription)
      .replace('{eventProgress}', this.eventProgress)
      .replace('{entityName}', entityName)
      .replace('{entityAction}', action)
      .replace('{authorizedKeys}', authorizedKeysHint)
      .replace('{kvState}', kvStateStr);

    this.logger.info(`模拟推演 "${entityName}" 的行动结果 (LLM)...`);
    try {
      const simResult = await this.callLLMJSON(SUBJECT_SYSTEM_PROMPT, userPrompt);
      const simRecord = simResult as Record<string, unknown>;
      this.logger.info(
        `推演结果: ${(simRecord.outcome as string)?.slice(0, 120) ?? '(无)'}, ` +
        `影响实体: ${JSON.stringify(simRecord.affectedEntities ?? [])}`,
      );
      return simResult;
    } catch {
      return {
        outcome: `${entityName} 的行动没有造成显著影响。`,
        affectedKV: {},
        affectedEntities: [],
        newRelations: {},
        publicReaction: '',
      };
    }
  }

  /**
   * 向受影响的已注册实体推送情报（entity.intel）。
   *
   * 设计稿要求 Subject "实时输入Entity Agents"——推演结果作为情报
   * 推送给受影响实体，使其在下次行动时知晓事态变化。
   * 仅推送给已在消息总线注册的实体（未注册实体会在被调用时创建，
   * 届时通过 KV 和 situation 获得最新状态）。
   */
  private async pushIntelToAffectedEntities(
    simulation: unknown,
    actorId: string,
  ): Promise<void> {
    const simRecord = simulation as Record<string, unknown>;
    const outcome = simRecord.outcome as string | undefined;
    const affectedEntities = simRecord.affectedEntities as string[] | undefined;
    if (!outcome || !Array.isArray(affectedEntities) || affectedEntities.length === 0) {
      return;
    }

    const registeredIds = this.messageBus.getRegisteredIds();
    for (const rawId of affectedEntities) {
      const targetId = normalizeEntityId(String(rawId));
      if (!registeredIds.includes(targetId)) continue;
      if (this.deadEntities.has(targetId)) continue; // 死者不再接收情报
      await this.messageBus.send(createMessage(
        this.id, targetId, 'entity.intel',
        { situation: `[${actorId} 的行动结果] ${outcome.slice(0, 300)}` },
      ));
      this.logger.info(`推送情报给实体 "${targetId}"`);
    }
  }

  /** 向 Iterator 实时上报进展 */
  private async reportProgress(): Promise<void> {
    await this.messageBus.send(createMessage(
      this.id,
      this.parentIteratorId,
      'event.report',
      {
        eventId: this.eventId,
        turn: this.turnCount,
        progress: this.eventProgress.slice(-500), // 只发最近 500 字
      },
    ));
  }

  /** 上报事件完成 */
  private async reportCompletion(result: {
    isEventComplete: boolean;
    completeReason?: string;
    eventOutcome?: string;
    affectedKV?: Record<string, unknown>;
    nextActor: string | null;
    situation: string | null;
  }): Promise<void> {
    this.setStatus('completed');

    await this.messageBus.send(createMessage(
      this.id,
      this.parentIteratorId,
      'event.completed',
      {
        eventId: this.eventId,
        summary: result.eventOutcome ?? result.completeReason ?? '事件结束',
        affectedKV: result.affectedKV ?? {},
        totalTurns: this.turnCount,
        // 本事件中死亡/永久退场的实体，由 Iterator 统一执行移除（见 framework-design §5.17）
        deadEntities: [...this.deadEntities],
      },
    ));

    this.logger.info(
      `事件完成: ${this.eventId}, 总计 ${this.turnCount} 回合` +
      (this.deadEntities.size > 0 ? `, 死亡实体: [${[...this.deadEntities].join(', ')}]` : ''),
    );
  }

  /** 自动终局判定辅助 */
  private shouldAutoComplete(): boolean {
    // 如果连续 3 回合没有实质进展，自动结束
    // 简化实现：检查进度长度
    const lines = this.eventProgress.split('\n').filter(Boolean);
    if (lines.length >= 3) {
      const lastThree = lines.slice(-3);
      if (lastThree.every(l => l.includes('没有造成显著影响'))) {
        return true;
      }
    }
    return false;
  }
}
