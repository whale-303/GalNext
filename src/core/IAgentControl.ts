import type { SimulationConfig } from './types.js';

/**
 * 推演控制接口。
 *
 * GalNextEngine（组合根）通过此接口驱动 Iterator Agent 的推演生命周期，
 * 避免强转到具体类（遵循"所有类之间的调用必须使用抽象化解耦"）。
 * 常规 Agent 间通信仍必须通过 MessageBus —— 此接口仅供引擎启动器使用。
 */
export interface IIteratorControl {
  /** 启动世界推演主循环（阻塞直到推演结束或被中断） */
  startSimulation(config: SimulationConfig): Promise<void>;

  /** 中断推演。非阻塞，安全可重入。 */
  abort(): void;
}

/**
 * 上下文压缩监控控制接口。
 *
 * GalNextEngine 通过此接口启动/停止 Compactor 的定时监控。
 */
export interface ICompactorControl {
  /** 启动定时压缩检查（Agent 列表经 IAgentFactory 自动发现） */
  startMonitoring(): void;

  /** 停止监控 */
  stopMonitoring(): void;
}
