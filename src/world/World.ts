import type { IWorldKVStore } from '../core/IWorldKVStore.js';
import type { SerializedWorld, SerializedAgent } from '../core/types.js';
import { Logger } from '../utils/logger.js';

/**
 * World 类 —— 完整的推演上下文容器。
 *
 * 实现了 IWorldKVStore 接口，内部用 Map 存储所有世界状态。
 * 提供完整序列化/反序列化能力（当前仅持久化 KV 状态，
 * agents/messageLog 为预留字段，见 framework-design.md §7）。
 */
export class World implements IWorldKVStore {
  private store: Map<string, unknown> = new Map();
  private logger = new Logger('World');

  // ========== KV 基础操作 ==========

  get<T = unknown>(key: string): T | undefined {
    return this.store.get(key) as T | undefined;
  }

  set(key: string, value: unknown): void {
    this.logger.debug(`SET ${key}`);
    this.store.set(key, value);
  }

  delete(key: string): boolean {
    this.logger.debug(`DELETE ${key}`);
    return this.store.delete(key);
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  keys(): IterableIterator<string> {
    return this.store.keys();
  }

  entries(): IterableIterator<[string, unknown]> {
    return this.store.entries();
  }

  clear(): void {
    this.store.clear();
  }

  // ========== 序列化 / 反序列化 ==========

  serialize(): SerializedWorld {
    const kvState: Record<string, unknown> = {};
    for (const [k, v] of this.store) {
      kvState[k] = v;
    }

    return {
      version: 1,
      timestamp: Date.now(),
      kvState,
      agents: [],       // 由 World 的外部调用者填充
      messageLog: [],   // 来自 MessageBus
    };
  }

  deserialize(data: SerializedWorld): void {
    this.store = new Map(Object.entries(data.kvState));
    this.logger.info(
      `反序列化完成: ${this.store.size} 个 KV, ` +
      `${data.agents.length} 个 Agent`,
    );
  }

  // ========== 批量操作 ==========

  /** 批量写入（用于 Iterator 扩充世界状态） */
  setBatch(entries: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(entries)) {
      this.set(key, value);
    }
  }

  /** 按前缀获取所有匹配的 KV */
  getByPrefix(prefix: string): Map<string, unknown> {
    const result = new Map<string, unknown>();
    for (const [key, value] of this.store) {
      if (key.startsWith(prefix)) {
        result.set(key, value);
      }
    }
    return result;
  }

  /** 获取当前世界状态摘要（供 Iterator 判稳） */
  getSummary(): string {
    const parts: string[] = [];
    for (const [key, value] of this.store) {
      const valStr = typeof value === 'string'
        ? value.length > 200 ? value.slice(0, 200) + '...' : value
        : JSON.stringify(value);
      parts.push(`  ${key}: ${valStr}`);
    }
    return parts.slice(0, 50).join('\n');  // 最多 50 条
  }

  /** 获取 Store 的大小 */
  get size(): number {
    return this.store.size;
  }
}
