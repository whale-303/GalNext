/** Agent 间消息结构 */
export interface AgentMessage {
  readonly from: string;
  readonly to: string;           // 目标 agentId，'*' 为广播
  readonly type: import('./types.js').MessageType;
  readonly payload: unknown;
  readonly timestamp: number;
  readonly correlationId?: string; // 请求-响应配对
}

/** 创建消息的工厂函数 */
export function createMessage(
  from: string,
  to: string,
  type: AgentMessage['type'],
  payload: unknown,
  correlationId?: string,
): AgentMessage {
  return {
    from,
    to,
    type,
    payload,
    timestamp: Date.now(),
    correlationId,
  };
}

/** 创建回复消息（自动设置 correlationId） */
export function createReply(
  original: AgentMessage,
  type: AgentMessage['type'],
  payload: unknown,
): AgentMessage {
  return {
    from: original.to,
    to: original.from,
    type,
    payload,
    timestamp: Date.now(),
    correlationId: original.correlationId,
  };
}
