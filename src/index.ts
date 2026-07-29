/**
 * GalNext 引擎入口。
 *
 * 使用示例：
 *   const engine = new GalNextEngine(config);
 *   await engine.start(initialWorldState);
 */

// Core
export * from './core/index.js';

// World
export { World, ScopedKVStore } from './world/index.js';

// LLM
export { DeepseekProvider, OpenAIProvider, LLMProviderFactory } from './llm/index.js';

// Agents
export {
  BaseAgent,
  AgentMessageBus,
  AgentFactory,
  IteratorAgent,
  SubjectAgent,
  EntityAgent,
  CompactorAgent,
} from './agents/index.js';

// Utils
export { loadConfig, Logger } from './utils/index.js';
export type { AppConfig } from './utils/index.js';

// ============================================================
// GalNext 引擎启动器
// ============================================================

import { World } from './world/World.js';
import { AgentMessageBus } from './agents/AgentMessageBus.js';
import { AgentFactory } from './agents/AgentFactory.js';
import { LLMProviderFactory } from './llm/LLMProviderFactory.js';
import { loadConfig } from './utils/config.js';
import type { AppConfig } from './utils/config.js';
import type { SimulationConfig } from './core/types.js';
import type { ILLMProvider } from './core/ILLMProvider.js';
import type { IAgent, IMessageHandler } from './core/IAgent.js';
import type {
  IAgentFactory,
  AgentConstructor,
  CustomAgentConfig,
} from './core/IAgentFactory.js';
import type { IIteratorControl, ICompactorControl } from './core/IAgentControl.js';
import { Logger } from './utils/logger.js';

/** 引擎级自定义 Agent 配置（llmProvider/messageBus/worldStore 由引擎自动注入） */
export type EngineAgentConfig = Omit<
  CustomAgentConfig,
  'llmProvider' | 'messageBus' | 'worldStore'
>;

export class GalNextEngine {
  private world: World;
  private messageBus: AgentMessageBus;
  private factory: AgentFactory;
  private llmProvider: ILLMProvider;
  private appConfig: AppConfig;
  private iteratorControl: IIteratorControl | null = null;
  private logger = new Logger('GalNextEngine');

  constructor(config?: Partial<AppConfig>) {
    this.appConfig = {
      ...loadConfig(),
      ...config,
    };

    this.world = new World();
    this.messageBus = new AgentMessageBus();
    this.factory = new AgentFactory();
    this.llmProvider = LLMProviderFactory.createFromAppConfig(this.appConfig);
  }

  async start(initialWorldState?: Record<string, unknown>, worldRules?: string): Promise<void> {
    const logger = this.logger;

    // 配置流转：.env / 构造参数 → SimulationConfig → 各 Agent
    const simConfig: SimulationConfig = {
      maxIteratorLoops: this.appConfig.maxIteratorLoops,
      maxSubjectTurns: this.appConfig.maxSubjectTurns,
      contextThresholdTokens: this.appConfig.contextThresholdTokens,
      initialWorldState,
      worldRules,
    };

    logger.info('启动 GalNext 引擎...');

    // 创建 Iterator（顶层调度者）
    const iterator = await this.factory.createIterator({
      llmProvider: this.llmProvider,
      messageBus: this.messageBus,
      worldStore: this.world,
      maxLoops: simConfig.maxIteratorLoops,
      maxSubjectTurns: simConfig.maxSubjectTurns,
    });

    await iterator.initialize();

    // 通过控制接口驱动（不强转具体类），保存引用用于 abort()
    this.iteratorControl = iterator as unknown as IIteratorControl;

    // 创建 Compactor（上下文管理）
    const compactor = await this.factory.createCompactor({
      llmProvider: this.llmProvider,
      messageBus: this.messageBus,
      worldStore: this.world,
      contextThresholdTokens: simConfig.contextThresholdTokens,
    });

    await compactor.initialize();

    // Compactor 启动监控（自动通过 factory.getCreatedAgents() 发现新 Agent）
    (compactor as unknown as ICompactorControl).startMonitoring();

    // 开始推演
    await this.iteratorControl.startSimulation(simConfig);

    logger.info('推演结束');

    // 广播优雅关闭：各 Agent（含 Compactor）在 system.shutdown handler 中自行清理
    await this.messageBus.broadcast({
      from: 'engine',
      type: 'system.shutdown',
      payload: { reason: 'simulation_ended' },
      timestamp: Date.now(),
    });
  }

  getWorld(): World {
    return this.world;
  }

  getMessageBus(): AgentMessageBus {
    return this.messageBus;
  }

  /** 暴露 Agent 工厂（接口类型）：运行时注册 Agent 类 / 查询已创建 Agent */
  getFactory(): IAgentFactory {
    return this.factory;
  }

  // ========== 运行时 Agent 注册 / 挂载 ==========

  /** 运行时注册自定义 Agent 类（委托 factory） */
  registerAgentClass(type: string, ctor: AgentConstructor): void {
    this.factory.registerAgentClass(type, ctor);
  }

  /** 创建已注册类型的 Agent 实例（引擎自动注入 llmProvider/messageBus/worldStore） */
  async createAgent(type: string, config: EngineAgentConfig): Promise<IAgent> {
    return this.factory.createAgent(type, {
      ...config,
      llmProvider: this.llmProvider,
      messageBus: this.messageBus,
      worldStore: this.world,
    });
  }

  /**
   * 挂载外部构造的 Agent 实例：
   * 登记到工厂（Compactor 可发现）+ 注册到消息总线 + 默认 initialize()。
   * 挂载已初始化的实例时传 { initialize: false }。
   */
  async registerAgent(agent: IAgent, opts?: { initialize?: boolean }): Promise<void> {
    this.factory.registerAgentInstance(agent);
    this.messageBus.register(agent.id, agent);
    if (opts?.initialize !== false) {
      await agent.initialize();
    }
  }

  /**
   * 轻量挂载消息处理器：仅注册到消息总线，
   * 不进工厂、不参与 Compactor 监控（适用于只实现 IMessageHandler 的对象，如 CLI PlayerAgent）。
   */
  registerHandler(id: string, handler: IMessageHandler): void {
    this.messageBus.register(id, handler);
  }

  /**
   * 卸载 Agent / handler（与 registerAgent/registerHandler 对称）：
   * 默认 shutdown()（工厂中存在时）+ 总线注销（拒绝 pending 请求）+ 工厂登记移除。
   * 对 registerHandler 挂载的轻量 handler 同样有效（工厂查不到则跳过 shutdown）。
   * @returns 该 ID 此前是否在工厂登记表中
   */
  async unregisterAgent(id: string, opts?: { shutdown?: boolean }): Promise<boolean> {
    const agent = this.factory.getAgent(id);
    if (agent && opts?.shutdown !== false) {
      try {
        await agent.shutdown();
      } catch (err) {
        this.logger.warn(`Agent "${id}" shutdown 失败（继续卸载）:`, err);
      }
    }
    this.messageBus.unregister(id);
    return this.factory.removeAgent(id);
  }

  /** 中断正在进行的推演。非阻塞，安全可重入。 */
  abort(): void {
    this.iteratorControl?.abort();
  }
}

export default GalNextEngine;
