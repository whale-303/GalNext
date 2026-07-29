import type { IWorldKVStore } from '../core/IWorldKVStore.js';
import type { IScopedKVStore } from '../core/IScopedKVStore.js';
import { AccessDeniedError, matchPattern } from '../core/IScopedKVStore.js';

/**
 * 权限受限的 KV Store 代理。
 *
 * 不复制数据 —— 所有操作代理到底层 IWorldKVStore，
 * 并在每次访问时校验 key 是否在 authorizedKeys 范围内。
 *
 * 使用 Proxy 模式：对于拥有写权限的 Agent（Iterator/Subject），
 * set/delete 直接透传；可选的 writableKeys 支持"读宽写窄"
 * （如 Entity 可读全授权范围，但只能写 entity.<id>.context）。
 */
export class ScopedKVStore implements IScopedKVStore {
  public readonly writable: boolean;
  public readonly writableKeys?: string[];

  constructor(
    private readonly worldStore: IWorldKVStore,
    public readonly authorizedKeys: string[],
    writable: boolean = false,
    writableKeys?: string[],
  ) {
    this.writable = writable;
    this.writableKeys = writableKeys;
  }

  get<T = unknown>(key: string): T | undefined {
    if (!this.isAuthorized(key)) {
      throw new AccessDeniedError(
        `Key "${key}" 不在 Agent 授权范围内。` +
        `授权模式: [${this.authorizedKeys.join(', ')}]`,
      );
    }
    return this.worldStore.get<T>(key);
  }

  getAccessibleState(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();

    for (const pattern of this.authorizedKeys) {
      for (const key of this.worldStore.keys()) {
        if (seen.has(key)) continue;
        if (matchPattern(key, pattern)) {
          result[key] = this.worldStore.get(key);
          seen.add(key);
        }
      }
    }
    return result;
  }

  set(key: string, value: unknown): void {
    if (!this.writable) {
      throw new AccessDeniedError('该 Agent 没有 KV 写入权限（只读）');
    }
    // Iterator 拥有 '*' 通配符，可以直接写；
    // Subject 写入时需要校验 key 在其 authorizedKeys 范围内；
    // 提供了 writableKeys 时按 writableKeys 校验（读宽写窄）
    if (!this.isWriteAuthorized(key)) {
      throw new AccessDeniedError(
        `不允许写入 key "${key}"，不在写权限范围内`,
      );
    }
    this.worldStore.set(key, value);
  }

  delete(key: string): boolean {
    if (!this.writable) {
      throw new AccessDeniedError('该 Agent 没有 KV 删除权限');
    }
    if (!this.isWriteAuthorized(key)) {
      throw new AccessDeniedError(
        `不允许删除 key "${key}"，不在写权限范围内`,
      );
    }
    return this.worldStore.delete(key);
  }

  /**
   * 尝试写入，不抛异常。
   * 若实例不可写或 key 不在写权限范围内，返回 false 并静默跳过。
   * 用于 Agent 写入 LLM 生成的 KV 条目时容错 —— LLM 可能生成任意 key。
   */
  trySet(key: string, value: unknown): boolean {
    if (!this.writable || !this.isWriteAuthorized(key)) {
      return false;
    }
    this.worldStore.set(key, value);
    return true;
  }

  /**
   * 尝试删除，不抛异常。
   * 若实例不可写或 key 不在写权限范围内，返回 false 并静默跳过。
   */
  tryDelete(key: string): boolean {
    if (!this.writable || !this.isWriteAuthorized(key)) {
      return false;
    }
    return this.worldStore.delete(key);
  }

  private isAuthorized(key: string): boolean {
    // '*' 表示全局授权（Iterator）
    if (this.authorizedKeys.includes('*')) return true;
    return this.authorizedKeys.some(pattern => matchPattern(key, pattern));
  }

  /**
   * 写权限校验：有 writableKeys 时按其匹配，否则回退到 authorizedKeys。
   */
  private isWriteAuthorized(key: string): boolean {
    if (this.writableKeys) {
      return this.writableKeys.some(pattern => matchPattern(key, pattern));
    }
    return this.isAuthorized(key);
  }
}
