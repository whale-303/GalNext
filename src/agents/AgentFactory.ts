import type { IAgent } from '../core/IAgent.js';
import type { IAgentFactory } from '../core/IAgentFactory.js';
import type {
  IteratorConfig,
  SubjectConfig,
  EntityConfig,
  CompactorConfig,
  AgentConstructor,
  CustomAgentConfig,
} from '../core/IAgentFactory.js';
import { ScopedKVStore } from '../world/ScopedKVStore.js';
import { IteratorAgent } from './IteratorAgent.js';
import { SubjectAgent } from './SubjectAgent.js';
import { EntityAgent } from './EntityAgent.js';
import { CompactorAgent } from './CompactorAgent.js';
import { Logger } from '../utils/logger.js';
import { v4 as uuidv4 } from 'uuid';

/**
 * Agent 抽象工厂实现。
 *
 * 负责：
 * 1. 基于 authorizedKeys 构造 ScopedKVStore 代理
 * 2. 注入 LLMProvider / MessageBus 等共享依赖
 * 3. 生成唯一 agentId
 *
 * Agent 之间不通过 new 创建对方，
 * 而是通过此工厂 + MessageBus 的 agentId 路由进行通信。
 */
export class AgentFactory implements IAgentFactory {
  private logger = new Logger('AgentFactory');
  private createdAgents = new Map<string, IAgent>();
  /** 运行时注册的自定义 Agent 类（type → 构造函数） */
  private agentClasses = new Map<string, AgentConstructor>();

  /** 内建 Agent 类型（自定义类注册同名时提示） */
  private static readonly BUILTIN_TYPES = ['iterator', 'subject', 'entity', 'compactor'];

  async createIterator(config: IteratorConfig): Promise<IAgent> {
    const id = `iterator_${uuidv4().slice(0, 8)}`;
    const kvStore = new ScopedKVStore(config.worldStore, ['*'], true);

    const agent = new IteratorAgent(
      {
        id,
        kvStore,
        llmProvider: config.llmProvider,
        messageBus: config.messageBus,
        factory: this,
        parentId: undefined,
      },
      config,
    );

    this.createdAgents.set(id, agent);
    config.messageBus.register(id, agent);
    this.logger.info(`创建 Iterator: ${id}`);
    return agent;
  }

  async createSubject(config: SubjectConfig): Promise<IAgent> {
    const id = `subject_${config.eventId}_${uuidv4().slice(0, 6)}`;
    const kvStore = new ScopedKVStore(config.worldStore, config.authorizedKeys, true);

    const agent = new SubjectAgent(
      {
        id,
        kvStore,
        llmProvider: config.llmProvider,
        messageBus: config.messageBus,
        factory: this,
        parentId: config.parentIteratorId,
      },
      config,
    );

    this.createdAgents.set(id, agent);
    config.messageBus.register(id, agent);
    this.logger.info(`创建 Subject: ${id}`);
    return agent;
  }

  async createEntity(config: EntityConfig): Promise<IAgent> {
    const id = config.entityId; // Entity 使用配置中的 entityId
    const writable = config.writable ?? false;
    const kvStore = new ScopedKVStore(
      config.worldStore, config.authorizedKeys, writable, config.writableKeys,
    );

    // 如果已注册，先注销旧的
    const registeredIds = config.messageBus.getRegisteredIds();
    if (registeredIds.includes(id)) {
      config.messageBus.unregister(id);
    }

    const agent = new EntityAgent(
      {
        id,
        kvStore,
        llmProvider: config.llmProvider,
        messageBus: config.messageBus,
        factory: this,
        parentId: config.parentSubjectId,
      },
      config,
    );

    this.createdAgents.set(id, agent);
    config.messageBus.register(id, agent);
    await agent.initialize();
    this.logger.info(`创建 Entity: ${id} (${config.entityName})`);
    return agent;
  }

  async createCompactor(config: CompactorConfig): Promise<IAgent> {
    const id = `compactor_${uuidv4().slice(0, 8)}`;
    const kvStore = new ScopedKVStore(config.worldStore, ['*'], true);

    const agent = new CompactorAgent(
      {
        id,
        kvStore,
        llmProvider: config.llmProvider,
        messageBus: config.messageBus,
        factory: this,
        parentId: undefined,
      },
      config,
    );

    this.createdAgents.set(id, agent);
    config.messageBus.register(id, agent);
    this.logger.info(`创建 Compactor: ${id}`);
    return agent;
  }

  // ========== 运行时注册（自定义 Agent 类 / 外部实例） ==========

  /** 运行时注册自定义 Agent 类 */
  registerAgentClass(type: string, ctor: AgentConstructor): void {
    if (AgentFactory.BUILTIN_TYPES.includes(type)) {
      this.logger.warn(
        `注册的 Agent 类型 "${type}" 与内建类型同名（内建 create* 方法不受影响，仅 createAgent 使用该注册类）`,
      );
    } else if (this.agentClasses.has(type)) {
      this.logger.warn(`Agent 类型 "${type}" 已注册，将被覆盖`);
    }
    this.agentClasses.set(type, ctor);
    this.logger.info(`注册 Agent 类: ${type}`);
  }

  /** 实例化已注册的自定义 Agent 类 */
  async createAgent(type: string, config: CustomAgentConfig): Promise<IAgent> {
    const ctor = this.agentClasses.get(type);
    if (!ctor) {
      throw new Error(`未注册的 Agent 类型: "${type}"（请先调用 registerAgentClass）`);
    }

    const id = config.id ?? `${type}_${uuidv4().slice(0, 8)}`;
    const kvStore = new ScopedKVStore(
      config.worldStore, config.authorizedKeys, config.writable ?? true, config.writableKeys,
    );

    // 如果已注册，先注销旧的（同 createEntity）
    const registeredIds = config.messageBus.getRegisteredIds();
    if (registeredIds.includes(id)) {
      config.messageBus.unregister(id);
    }

    const agent = new ctor(
      {
        id,
        kvStore,
        llmProvider: config.llmProvider,
        messageBus: config.messageBus,
        factory: this,
        parentId: config.parentId,
      },
      config,
    );

    this.createdAgents.set(id, agent);
    config.messageBus.register(id, agent);
    await agent.initialize();
    this.logger.info(`创建自定义 Agent: ${id} (type=${type})`);
    return agent;
  }

  /**
   * 登记外部构造的 Agent 实例。
   * 仅登记到 createdAgents（Compactor 可发现、getAgent 可查询）；
   * 总线注册与 initialize() 由组合根（引擎）编排。
   */
  registerAgentInstance(agent: IAgent): void {
    if (this.createdAgents.has(agent.id)) {
      this.logger.warn(`Agent 实例 "${agent.id}" 已登记，将被覆盖`);
    }
    this.createdAgents.set(agent.id, agent);
    this.logger.info(`登记外部 Agent 实例: ${agent.id} (type=${agent.type})`);
  }

  /**
   * 从工厂登记表移除 Agent。
   * 只做登记表操作（与 registerAgentInstance 对称）；
   * 总线注销 / shutdown 由调用方编排。
   */
  removeAgent(id: string): boolean {
    const existed = this.createdAgents.delete(id);
    if (existed) {
      this.logger.info(`移除 Agent 登记: ${id}`);
    }
    return existed;
  }

  /** 获取所有创建的 Agent */
  getCreatedAgents(): IAgent[] {
    return Array.from(this.createdAgents.values());
  }

  /** 根据 ID 获取 Agent */
  getAgent(id: string): IAgent | undefined {
    return this.createdAgents.get(id);
  }
}
