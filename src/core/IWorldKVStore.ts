import type { SerializedWorld } from './types.js';

/**
 * 世界状态 KV 存储 —— 底层接口。
 * 所有对世界状态的读写都通过此接口进行。
 */
export interface IWorldKVStore {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): boolean;
  has(key: string): boolean;
  keys(): IterableIterator<string>;
  entries(): IterableIterator<[string, unknown]>;

  /** 序列化为可存档的 JSON 结构 */
  serialize(): SerializedWorld;

  /** 从存档恢复 */
  deserialize(data: SerializedWorld): void;

  /** 清空所有数据 */
  clear(): void;
}
