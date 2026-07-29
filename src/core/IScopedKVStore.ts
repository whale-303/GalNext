/**
 * 权限受限的 KV 视图。
 * Agent 不直接持有 IWorldKVStore，而是持有此接口的代理对象。
 * 此代理基于 authorizedKeys 过滤读写权限。
 */
export interface IScopedKVStore {
  /**
   * 读取单个 key。若 key 不在 authorizedKeys 范围内，抛出 AccessDeniedError。
   */
  get<T = unknown>(key: string): T | undefined;

  /**
   * 读取授权范围内的所有 KV 数据。
   * 用于 Agent 构造 Prompt 时注入世界上下文。
   */
  getAccessibleState(): Record<string, unknown>;

  /**
   * 写入操作。Iterator / Subject / Compactor 拥有 authorizedKeys 全范围写权限；
   * Entity Agent 的实例 writable = true 但 writableKeys 仅限自身上下文键
   * （entity.<id>.context），其余授权范围只读。
   * 若 key 不在写权限范围内，抛出 AccessDeniedError。
   */
  set?(key: string, value: unknown): void;

  /** 删除操作，权限同 set。若 key 不在授权范围内抛出 AccessDeniedError。 */
  delete?(key: string): boolean;

  /**
   * 尝试写入，不抛异常。
   * 若 key 不在 authorizedKeys 范围内或实例不可写，返回 false 并静默跳过。
   * 用于 Agent 写入 LLM 生成的 KV 条目时容错。
   */
  trySet?(key: string, value: unknown): boolean;

  /**
   * 尝试删除，不抛异常。
   * 若 key 不在 authorizedKeys 范围内或实例不可写，返回 false 并静默跳过。
   */
  tryDelete?(key: string): boolean;

  /** 是否有写权限 */
  readonly writable: boolean;

  /** 授权的 key 模式列表 */
  readonly authorizedKeys: string[];

  /**
   * 写权限专用 key 模式列表（可选）。
   * 若提供，写操作（set/delete/trySet/tryDelete）仅在匹配 writableKeys 时允许，
   * 读操作仍按 authorizedKeys 校验。若未提供，写操作按 authorizedKeys 校验。
   * 用于"读宽写窄"场景（如 Entity 可读全授权范围，但只能写自身上下文键）。
   */
  readonly writableKeys?: string[];
}

/** 访问被拒绝错误 */
export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessDeniedError';
  }
}

/**
 * 通配符匹配工具。
 * 支持两种通配符：
 *   `*`   — 匹配单层（不含 '.' 的任意字符串）
 *   `**`  — 匹配任意层（含 '.' 的多层路径）
 *
 * 示例：
 *   matchPattern('entity.A.name', 'entity.*.name')      → true
 *   matchPattern('entity.A.name', 'entity.**')          → true
 *   matchPattern('worldview.magic', 'entity.**')        → false
 */
export function matchPattern(key: string, pattern: string): boolean {
  // 将 pattern 转为正则
  const regexStr = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')  // 转义特殊字符
    .replace(/\*\*/g, '<<<ANY_DEPTH>>>')   // 先处理 **
    .replace(/\*/g, '[^.]*')               // * 匹配不含点的任意字符
    .replace(/<<<ANY_DEPTH>>>/g, '.*');    // ** 匹配任意字符（含点）

  return new RegExp(`^${regexStr}$`).test(key);
}
