/**
 * PlayerAgent —— 玩家实体的消息处理器。
 *
 * 与标准 EntityAgent 不同，PlayerAgent 不通过 LLM 自动生成行动。
 * 当收到 entity.request 消息时，它通过 LLM 生成选项，在 CLI 展示给玩家，
 * 等待玩家输入，然后将选中的行动通过 entity.action 消息上报。
 *
 * PlayerAgent 仅实现 IMessageHandler 接口，注册到 MessageBus 上
 * 以替代 EntityAgent 接收 entity.player 的消息。
 */

import type { IMessageHandler } from '../../src/core/IAgent.js';
import type { AgentMessage } from '../../src/core/messages.js';
import { createReply } from '../../src/core/messages.js';
import type { ILLMProvider } from '../../src/core/ILLMProvider.js';
import type { IAgentMessageBus } from '../../src/core/IAgentMessageBus.js';
import type { IScopedKVStore } from '../../src/core/IScopedKVStore.js';
import { PLAYER_OPTIONS_PROMPT } from '../../src/agents/prompts.js';

/** 玩家选项 */
export interface PlayerOption {
  id: string;
  text: string;
  action: string;
  expectedImpact: string;
  intensity: string;
}

/** 玩家输入处理函数：展示 prompt 并返回用户输入的字符串 */
export type PlayerInputHandler = (prompt: string) => Promise<string>;

/**
 * PlayerAgent —— 玩家实体。
 *
 * 复刻 EntityAgent 的 I/O 行为：
 *   - 注册到 MessageBus，接收 entity.request
 *   - 回复 entity.action（行动来源于 CLI 输入而非 LLM）
 */
export class PlayerAgent implements IMessageHandler {
  public readonly id = 'entity.player';

  private readonly llmProvider: ILLMProvider;
  private readonly messageBus: IAgentMessageBus;
  private readonly kvStore: IScopedKVStore;
  private readonly askPlayer: PlayerInputHandler;

  constructor(deps: {
    llmProvider: ILLMProvider;
    messageBus: IAgentMessageBus;
    kvStore: IScopedKVStore;
    askPlayer: PlayerInputHandler;
  }) {
    this.llmProvider = deps.llmProvider;
    this.messageBus = deps.messageBus;
    this.kvStore = deps.kvStore;
    this.askPlayer = deps.askPlayer;
  }

  async handleMessage(msg: AgentMessage): Promise<void> {
    switch (msg.type) {
      case 'entity.request':
        await this.handlePlayerRequest(msg);
        break;

      case 'entity.intel': {
        const payload = msg.payload as { situation?: string };
        const intel = payload.situation ?? '';
        console.log(`\n  [情报] ${intel}`);
        break;
      }

      default:
        // 忽略其他消息类型
        break;
    }
  }

  // ========== 核心处理 ==========

  /**
   * 处理 entity.request —— 生成选项 → 展示 → 等待输入 → 上报行动
   */
  private async handlePlayerRequest(msg: AgentMessage): Promise<void> {
    const payload = msg.payload as {
      situation?: string;
      eventContext?: string;
    };

    const situation = payload.situation ?? '';
    const eventContext = payload.eventContext ?? '';

    console.log('\n' + '='.repeat(60));
    console.log('  [等待玩家行动]');
    console.log('='.repeat(60));

    if (situation) {
      console.log(`\n  当前处境: ${situation}`);
    }

    // 1. 生成选项
    const options = await this.generateOptions(situation, eventContext);

    // 2. 展示选项
    this.displayOptions(options);

    // 3. 等待玩家选择
    const selected = await this.waitForSelection(options);

    // 4. 构造并发送行动回复
    const reply = createReply(msg, 'entity.action', {
      entityId: this.id,
      entityName: this.getPlayerName(),
      action: selected.action,
      reasoning: '玩家选择',
      target: null,
      intensity: selected.intensity,
      expectedOutcome: selected.expectedImpact,
    });

    await this.messageBus.send(reply);
    console.log(`\n  >> 你选择了: ${selected.text}`);
    console.log('='.repeat(60) + '\n');
  }

  // ========== 选项生成 ==========

  /**
   * 通过 LLM 生成 3-4 个玩家行动选项。
   */
  private async generateOptions(
    situation: string,
    eventContext: string,
  ): Promise<PlayerOption[]> {
    const playerName = this.getPlayerName();
    const playerBackground = this.safeGetKV('entity.player.background', '');
    const playerValues = this.safeGetKV('entity.player.values', '');
    const playerEntity = [
      `名称：${playerName}`,
      `背景：${playerBackground}`,
      `价值观：${playerValues}`,
    ].join('\n');

    // 读取当前事件进展
    let eventProgress = '';
    try {
      const state = this.kvStore.getAccessibleState();
      const eventEntries = Object.entries(state).filter(([k]) =>
        k.startsWith('event.'),
      );
      eventProgress = eventEntries
        .map(
          ([k, v]) =>
            `  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`,
        )
        .join('\n');
    } catch {
      eventProgress = '事件刚开始';
    }

    const userPrompt = PLAYER_OPTIONS_PROMPT
      .replace('{eventContext}', eventContext || '未知事件')
      .replace('{eventProgress}', eventProgress || '事件刚开始')
      .replace('{playerEntity}', playerEntity)
      .replace('{count}', '3');

    try {
      const response = await this.llmProvider.chat({
        systemPrompt:
          '你是一个 GalGame 剧情选项生成器。请严格按照 JSON 格式输出。',
        messages: [{ role: 'user', content: userPrompt }],
        responseFormat: 'json',
      });

      const parsed = JSON.parse(response.content);
      const rawOptions = (parsed.options as PlayerOption[]) ?? [];

      // 确保至少返回 3 个选项
      if (rawOptions.length > 0) {
        return rawOptions;
      }
      throw new Error('LLM 未返回有效选项');
    } catch {
      // 兜底选项
      return this.fallbackOptions();
    }
  }

  /** LLM 失败时的兜底选项 */
  private fallbackOptions(): PlayerOption[] {
    return [
      {
        id: 'opt_1',
        text: '勇敢地前进',
        action: '勇敢地向前迈进，面对眼前的挑战，不畏惧任何困难',
        expectedImpact: 'positive',
        intensity: 'drastic',
      },
      {
        id: 'opt_2',
        text: '谨慎观察局势',
        action: '保持谨慎，仔细观察周围环境和每个人的反应，收集更多信息再做决定',
        expectedImpact: 'neutral',
        intensity: 'subtle',
      },
      {
        id: 'opt_3',
        text: '尝试对话沟通',
        action: '主动与在场的人进行对话，试图通过沟通来了解情况并化解矛盾',
        expectedImpact: 'positive',
        intensity: 'moderate',
      },
      {
        id: 'opt_4',
        text: '暂时按兵不动',
        action: '暂时不采取任何行动，静待事态发展，寻找最佳时机',
        expectedImpact: 'neutral',
        intensity: 'subtle',
      },
    ];
  }

  // ========== 选项展示与选择 ==========

  private displayOptions(options: PlayerOption[]): void {
    console.log('\n  请选择你的行动:\n');
    const icons: Record<string, string> = {
      positive: '[+]',
      negative: '[-]',
      neutral: '[~]',
    };

    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!;
      const icon = icons[opt.expectedImpact] ?? '[?]';
      console.log(`    [${i + 1}] ${icon} ${opt.text}`);
    }
    console.log('\n    [/save <path>] 保存存档  [/menu] 返回菜单  [/quit] 退出');
  }

  /**
   * 循环等待玩家输入有效选项编号。
   * 命令（/save, /menu, /quit）由 PlayerMode 的 readline 管理器拦截处理，
   * 此处仅保留兜底识别。
   */
  private async waitForSelection(options: PlayerOption[]): Promise<PlayerOption> {
    while (true) {
      const answer = await this.askPlayer('\n  输入选项编号: ');

      const trimmed = answer.trim();

      // 检查是否是命令 —— 通常已被 PlayerMode 拦截，此处作为兜底
      if (trimmed.startsWith('/')) {
        if (trimmed === '/quit' || trimmed === '/menu') {
          // 直接返回第一个选项让引擎流程继续，abort 会由上层处理
          return options[0]!;
        }
        // /save 由上层处理，继续等待输入
        continue;
      }

      const num = parseInt(trimmed, 10);
      if (isNaN(num) || num < 1 || num > options.length) {
        console.log(`  无效选择，请输入 1-${options.length} 之间的数字。`);
        continue;
      }

      return options[num - 1]!;
    }
  }

  // ========== 辅助方法 ==========

  private getPlayerName(): string {
    return this.safeGetKV('entity.player.name', '冒险者');
  }

  /** 安全读取 KV（不因权限不足抛异常） */
  private safeGetKV(key: string, defaultValue: string): string {
    try {
      const val = this.kvStore.get<string>(key);
      return val ?? defaultValue;
    } catch {
      return defaultValue;
    }
  }
}
