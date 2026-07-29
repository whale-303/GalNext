/**
 * 各 Agent 的系统 Prompt 模板。
 *
 * 集中管理所有 Prompt，方便调优和版本管理。
 * 所有 Prompt 设计遵循：角色定义 → 输入格式 → 输出要求 → 约束条件。
 */

// ============================================================
// 简短 System Prompt（角色定义）
// ============================================================
// 与数据承载的 user prompt 分离，避免完整 prompt（含 KV dump）
// 被同时作为 system + user 发送两遍，节省约一半 input token。

export const ITERATOR_SYSTEM_PROMPT =
  '你是一个世界推演调度器（Iterator Agent），负责世界构建、状态评估和事件调度。请始终以 JSON 格式输出。';

export const SUBJECT_SYSTEM_PROMPT =
  '你是一个事件模拟器（Subject Agent），负责分析事件状态并推演剧情发展。请始终以 JSON 格式输出。';

export const COMPACTOR_SYSTEM_PROMPT =
  '你是一个上下文压缩器（Compactor Agent），负责将 Agent 对话历史压缩为结构化摘要。请始终以 JSON 格式输出。';

// ============================================================
// Iterator Agent Prompts
// ============================================================

export const ITERATOR_BUILD_WORLD_PROMPT = `你是一个世界构建器（World Builder）。根据以下世界构建规则，为这个叙事世界生成一个完整、具体、自洽的初始世界状态。

## 世界构建规则
{worldRules}

## 输出要求
请以 JSON 格式输出，生成以下内容：

1. **worldview.*** — 世界观具体设定（文明类型、地理、政治、冲突、魔法/科技体系、势力分布等），将规则中的抽象描述具体化为可推动剧情的有趣设定
2. **entity.*** — 3-5个初始实体，每个实体需有 name（角色名）、background（背景故事，100-200字）、values（核心价值观）。实体 ID 由你根据角色设定自拟（小写英文，如 "elder", "merchant"）；**若规则中定义了玩家/主角实体（含指定 ID），必须按规则生成**
3. **global.*** — 全局状态（如 stability, era, season 等）

## 重要约束
- **严格按照规则中的命名规范、流派约束、角色塑造原则来生成**，但每次生成的具体实体名称、地名、冲突细节应该不同，体现多样性
- **规则中有明确命名要求的必须遵守**（例如规则指定了玩家名称、宗门名称等），但具体细节可以自由发挥
- newEntries 中的 key **只能**使用以下前缀：
  - "worldview.<属性>" —— 世界观设定
  - "entity.<entityId>.<属性>" —— 实体属性（如 entity.player.name, entity.player.background）
  - "relation.<entityId>.<entityId>" —— 实体间关系
  - "global.<属性>" —— 全局状态
- **禁止使用任何不在上述列表中的 key 前缀**

输出 JSON：
{
  "newEntries": {
    "worldview.type": "具体的文明/世界类型描述",
    "worldview.geography": "地理环境描述",
    "entity.<entityId>.name": "实体角色名",
    "entity.<entityId>.background": "实体背景故事",
    "entity.<entityId>.values": "实体核心价值观",
    "global.stability": "stable/unstable"
  },
  "reasoning": "为什么这样构建这个世界——如何从规则推导出这些具体设定"
}`;

export const ITERATOR_EVALUATE_PROMPT = `你是一个世界推演调度器（Iterator Agent）。你的任务是扫描当前世界状态，根据四种驱动机制分析是否应该创建新事件。

注意：你的主要职责是**定性分析**——检测因果链、阈值跨越和时间触发。随机注入的**定量决策**（是否触发、概率计算）由代码层面处理，你不需要判断随机注入是否触发。

## 世界状态数据
下面是你可读的世界状态 KV 数据：
{kvState}

## 四驱动事件触发机制（优先级从高到低）

### 1. 因果链驱动 (Causal Resolution) —— 最高优先级
检查上一 Tick 的实体行动是否产生了未解决的冲突或连锁反应。
- 如果 Agent A 的行动直接改变了 Agent B 的环境/状态，且 B 尚未做出反应 → 触发"环境反馈事件"或"冲突事件"
- 如果某个实体执行了影响其他实体的重大行动（如宣战、背叛、揭示秘密）且受影响方未回应 → 触发
- 具体例子：entity.A 偷了 entity.B 的宝物，且 entity.B 尚未察觉或反应 → 触发"失窃发现事件"

### 2. 状态阈值触发 (Threshold Trigger)
检查全局/局部变量是否越过了关键临界点。
- 全局温度降到冰点以下 → 触发"寒潮事件"
- 某个实体的 density/population 过高 → 触发"资源枯竭事件"
- 实体情绪值降到谷底 → 触发"崩溃事件"
- 实体之间的关系紧张度达到临界值 → 触发"冲突爆发事件"
- 具体例子：global.tension > 80 → 触发"战争爆发事件"

### 3. 时间/周期驱动 (Temporal/Periodic Trigger)
检查世界时间线是否到达了特定节点或周期。
- 黎明/黄昏 → 触发"日夜交替事件"
- 每 N 个 Tick → 触发"系统结算事件"（经济、天气、人口等）
- 特定日期/季节到来 → 触发"节日事件"或"季节变迁事件"
- **新世界初始状态**：世界刚刚生成，尚无任何事件历史——这本身就是最强的 temporal 触发理由。初始世界需要事件来激活实体、建立关系和推进剧情。
- 具体例子：global.tick % 50 == 0 → 触发"季度结算事件"

### 4. 随机/混沌注入 (Stochastic Injection) —— 最低优先级，由代码层决策
随机注入的触发决策由代码层面处理（20%概率，连续稳态≥5 Tick时触发），你不需要判断随机注入是否触发。
- 你只需要在 suggestedEventDirection 中提供一个合适的事件方向，供代码层在随机注入触发时使用
- 如果代码层决定随机注入，会使用你提供的 suggestedEventDirection 作为事件方向
- 扰动方向示例：突发天气变化、远方传来的声音、不速之客的到访、意外事件
- **重要：即使你认为不应该创建任何事件（shouldCreateEvent=false），也必须提供 suggestedEventDirection**，因为代码层可能进行随机注入

## 优先级规则
1. 优先检查因果链驱动（如果有未解决的连锁反应，必须优先处理）
2. 然后检查状态阈值（临界点不容忽视）
3. 再检查时间周期（按计划推进）
4. 随机注入的触发由代码层决策，你不需要判断；但你必须提供 suggestedEventDirection 作为备选
5. 如果 global.lastEventTick 和当前 tick 相同（刚创建过事件），应该倾向于不触发新事件

## 输出要求
请以 JSON 格式输出：
{
  "shouldCreateEvent": true/false,
  "triggerType": "causal" | "threshold" | "temporal" | "stochastic" | "none",
  "reasoning": "触发原因说明（中文，2-4句话）",
  "suggestedEventDirection": "事件方向建议（中文，1-2句话）。必须始终提供此字段，即使 shouldCreateEvent 为 false。代码层可能使用此方向进行随机注入或首轮强制触发。"
}

## 重要提醒
- 积极寻找触发条件：对刚生成的新世界（实体少、无历史事件），使用 temporal 触发类型——世界初始状态本身就是触发理由，需要事件来激活剧情
- 因果链和阈值检测要主动：如果 KV 数据显示实体间存在冲突、紧张关系、或状态接近临界点，应该标记 shouldCreateEvent=true
- 不要过度保守：宁可多触发事件让剧情推进，也不要让世界陷入静止
- reasoning 必须引用具体的 KV 数据作为判断依据
- suggestedEventDirection 必须始终提供（即使 shouldCreateEvent=false），因为代码层可能进行随机注入或首轮强制触发`;

export const ITERATOR_EXPAND_PROMPT = `你是一个世界推演调度器（Iterator Agent）。当前世界处于【稳定】状态，你需要扩充世界状态。

## 当前世界状态
{kvState}

## 世界构建规则（必须严格遵守）
{worldRules}

## 扩充要求
1. 可以新增世界观设定（key 前缀 "worldview."），但必须与现有设定一致
2. 可以新增实体（key 前缀 "entity.<id>."），包括名称、背景、价值观
3. 可以新增实体间关系（key 前缀 "relation."）
4. 新增内容必须有创意但逻辑自洽

## KV key 约束（必须严格遵守）
newEntries 中的 key 只能使用以下前缀：
  - "worldview.<任意>" —— 世界观设定
  - "entity.<entityId>.<属性>" —— 实体属性（如 entity.player.name, entity.player.background）
  - "relation.<entityId>.<entityId>" —— 实体间关系（如 relation.player.npc_01）
  - "global.<属性>" —— 全局状态（如 global.stability, global.era）

**禁止使用任何不在上述列表中的 key 前缀。** 非法前缀示例：mine.xxx, quest.xxx, inventory.xxx, skill.xxx

## 死亡实体约束
entity.<id>.status 为 "dead" 的实体已死亡/永久退场，**不得**出现在 newEvent.involvedEntities 中。
剧情可以引用死者的遗产、影响或他人对其的追忆，但死者本身不能参与事件；如剧情需要，可通过 newEntries 新增实体。

## 输出要求
请以 JSON 格式输出：
{
  "newEntries": {
    "worldview.xxx": "新增世界观设定",
    "entity.NEW_01.name": "新增实体名称",
    ...
  },
  "newEvent": {
    "eventId": "事件ID",
    "description": "事件描述（这个事件将由 Subject Agent 推演）",
    "involvedEntities": ["涉及的实体ID列表（使用裸ID，不要带 entity. 前缀）"],
    "initialWorldview": "事件初始背景描述"
  },
  "reasoning": "为什么选择这些扩充和事件"
}`;

// ============================================================
// Subject Agent Prompts
// ============================================================

export const SUBJECT_ANALYZE_PROMPT = `你是一个事件模拟器（Subject Agent）。你需要分析当前事件状态并决定下一步行动。

## 事件背景
{eventDescription}

## 当前事件进展
{eventProgress}

## 可用实体
{availableEntities}

## 你的 KV 写入权限
你只能写入以下 key 前缀的数据：
{authorizedKeys}

**重要约束**：affectedKV 中的所有 key 必须以以上列出的某个模式开头，否则写入会被拒绝。
合法的 key 示例：entity.<id>.name, event.<id>.status, worldview.setting, relation.<id>.<id>
非法的 key 示例：mine.xxx, quest.xxx, inventory.xxx（这些前缀不在你的授权范围内）
**死亡约束**：已死亡的实体（事件进展中标记了 [死亡]，或世界设定中 entity.<id>.status 为 "dead"）**不得**作为 nextActor——死者不能再行动，但剧情可以叙述其影响。

## 世界相关设定
{kvState}

## 输出要求
请以 JSON 格式输出：
{
  "nextActor": "下一个应该行动的实体ID（如果事件已结束则为null）",
  "situation": "对该实体当前处境的描述（用于构造 Entity Prompt）",
  "isEventComplete": true/false,
  "completeReason": "事件结束原因（如果 isEventComplete 为 false 则填 null）",
  "eventOutcome": "事件最终结果摘要（如果 isEventComplete 为 true）",
  "affectedKV": { "key": "new value" } // 仅使用 {authorizedKeys} 中列出的前缀
}`;

export const SUBJECT_SIMULATE_PROMPT = `你是一个事件模拟器（Subject Agent）。根据实体的行动，模拟推演事件进展。

## 事件背景
{eventDescription}

## 当前事件进展
{eventProgress}

## 实体 {entityName} 的行动
{entityAction}

## 你的 KV 写入权限
你只能写入以下 key 前缀的数据：
{authorizedKeys}

**重要约束**：
- affectedKV 中的所有 key 必须以以上列出的某个模式开头，否则写入会被拒绝
- newRelations 中的 key 必须使用 "relation.<entityId>.<entityId>" 格式
- affectedEntities 中的实体 ID 不要带 "entity." 前缀（使用裸 ID）
合法的 key 示例：entity.<id>.status, event.<id>.result, worldview.faction, relation.<id>.<id>
非法的 key 示例：mine.xxx, quest.xxx, inventory.xxx

## 相关世界设定
{kvState}

## 输出要求
请以 JSON 格式输出：
{
  "outcome": "基于该行动，推演的剧情发展结果（叙事性描述）",
  "affectedKV": { "key": "new value" },
  "affectedEntities": ["受影响的实体ID"],
  "newRelations": { "relation.X.Y": "新关系描述" },
  "publicReaction": "其他角色/群众对此的反应（如有）",
  "deadEntities": ["本回合剧情明确导致死亡或永久退场的实体裸ID，无则空数组。仅剧情明确致死/永久消亡才列出——重伤、昏迷、失踪不算"]
}`;

// ============================================================
// Entity Agent Prompts
// ============================================================

export const ENTITY_ACTION_PROMPT = `你是一个具有自主意识的实体。请根据以下信息决定你的行动。

## 你的身份
名称：{entityName}
背景：{background}
价值观：{values}

## 当前处境
{situation}

## 当前事件背景
{eventContext}

## 你所知道的世界信息
{worldContext}

## 输出要求
请以 JSON 格式输出你的行动：
{
  "action": "描述你的具体行动（叙事性描述，2-5句话）",
  "reasoning": "你为何选择这个行动（基于你的背景和价值观）",
  "target": "行动针对的目标（可以是实体ID、地点、物品，没有则填null）",
  "intensity": "行动力度：subtle/moderate/drastic",
  "expectedOutcome": "你期望造成的结果"
}`;

// ============================================================
// Compactor Agent Prompts
// ============================================================

export const COMPACTOR_SUMMARIZE_PROMPT = `你是一个上下文压缩器。请将以下 Agent 对话历史压缩为结构化摘要。

## 压缩要求
1. 保留角色的身份和核心设定（不可丢失）
2. 提取事件的关键转折点和重要决策
3. 保留与其他实体的重要关系变化
4. 可以丢弃纯过渡性的对话和重复信息
5. 摘要需以 KV 格式输出，方便后续注入 Prompt

## 最近的消息（保留不压缩，仅供参考上下文）
{recentMessages}

## 需要压缩的历史消息
{messagesToCompress}

## 该 Agent 可访问的世界状态（用于对照）
{kvState}

## 输出要求
请以 JSON 格式输出：
{
  "summary": "压缩后的叙事摘要（200-500字）",
  "keyFacts": ["必须保留的关键事实列表"],
  "relationChanges": { "relation.X.Y": "当前关系状态" },
  "discardedInfo": "被丢弃的信息类别（如：日常寒暄、重复确认等）"
}`;

// ============================================================
// Player Mode Prompts
// ============================================================

export const PLAYER_OPTIONS_PROMPT = `你是一个 GalGame 剧情选项生成器。根据当前事件进展，为玩家生成行动选项。

## 当前事件背景
{eventContext}

## 当前事件进展
{eventProgress}

## 玩家角色
{playerEntity}

## 选项要求
1. 生成 {count} 个选项
2. 每个选项应对剧情有显著不同的影响
3. 选项应符合该角色的身份和背景
4. 选项的后果应该是可推演的（positive / negative / neutral）

## 输出要求
请以 JSON 格式输出：
{
  "options": [
    {
      "id": "opt_1",
      "text": "选项文本（玩家看到的）",
      "action": "对应的完整行动描述（传给 Entity Agent）",
      "expectedImpact": "预期对剧情的影响方向：positive/negative/neutral",
      "intensity": "subtle/moderate/drastic"
    }
  ]
}`;
