/**
 * 归一化 entity ID：移除可能的 'entity.' 前缀。
 *
 * LLM（Iterator 调用 expandWorld 时）返回的 involvedEntities 中，
 * 实体 ID 可能已经带有 'entity.' 前缀（如 'entity.player'），
 * 但后续代码构造 KV key 时会再次添加前缀，导致双前缀问题。
 *
 * 此函数统一去除前缀，确保所有地方使用一致的裸 ID。
 */
export function normalizeEntityId(id: string): string {
  return id.startsWith('entity.') ? id.slice(7) : id;
}
