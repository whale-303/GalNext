/**
 * NovelistAgent —— 小说记录者（demo 自定义 Agent）。
 *
 * 通过引擎的运行时注册 API（registerAgentClass / createAgent）外部挂载，
 * 展示 framework-design §5.16 的完整消费链路。
 *
 * 行为逻辑：
 *   - 订阅总线消息（event.dispatch / entity.action / event.report / event.completed）
 *     实时接收事件进展 —— 订阅回调只做入队（总线对订阅者是 await 的，绝不阻塞推演）
 *   - 素材队列 + 串行写作循环：每批积压素材触发一次 LLM 续写，维护当前章节"草稿"
 *   - 事件结束（event.completed）→ 全章润色定稿，生成章节标题
 *   - 每次续写/定稿后整文件落盘到 demo/novels/（崩溃安全）
 *   - system.shutdown → 排空队列 + 最后定稿，引擎 broadcast 会等待完稿
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { BaseAgent, createMessage } from '../../src/index.js';
import type {
  AgentDependencies,
  CustomAgentConfig,
  AgentMessage,
  AgentType,
  ChatMessage,
  MessageType,
  MessageHandler,
} from '../../src/index.js';

// ============================================================
// Prompts
// ============================================================

const NOVELIST_SYSTEM_PROMPT =
  '你是一位小说作家，以第三人称、中文叙事文风记录一个自动推演世界中发生的故事。' +
  '文笔流畅生动，注重画面感与人物心理。只输出小说正文，不要输出任何解释、标注或 Markdown 标题。';

const NOVELIST_CONTINUE_PROMPT = `请根据新的情节素材，续写当前章节。

## 世界观要点
{worldview}

## 本章已有内容（结尾部分）
{draftTail}

## 新的情节素材（按时间顺序；素材之间可能有重复，只取新信息）
{materials}

## 要求
1. 只输出新增的续写正文（1-3 个自然段），不要重复已有内容
2. 与已有内容自然衔接，保持人称、时态与文风一致
3. 素材中的行动动机可转化为人物心理描写
4. 不要编造素材之外的重大情节转折`;

const NOVELIST_POLISH_PROMPT = `当前章节的事件已推演结束，请润色定稿全章。

## 章节草稿
{draft}

## 事件结局摘要
{summary}

## 本章死亡/退场的角色
{deaths}

## 要求
1. 第一行输出章节标题（仅标题文本，不含"第N章"字样、不含引号），随后空一行输出润色后的完整正文
2. 修正草稿中的重复、断裂与不连贯之处，补全结局（呼应结局摘要）
3. 死亡/退场的角色须在正文中有明确交代
4. 保持第三人称中文叙事，不要输出任何解释或 Markdown 标记`;

// ============================================================
// 素材类型
// ============================================================

type NovelMaterial =
  | { kind: 'chapterStart'; eventId: string; text: string }
  | { kind: 'plot'; text: string }
  | { kind: 'chapterEnd'; summary: string; deadEntities: string[] };

// ============================================================
// 小说文件解析（断点续传）
// ============================================================

export interface ParsedNovel {
  /** 原书名行（`# 《…》`），无则为空串 */
  titleLine: string;
  /** 已定稿章节 */
  chapters: Array<{ title: string; text: string }>;
  /** 末尾"（推演中）"章节的未定稿草稿，无则为空串 */
  draft: string;
}

/**
 * 解析 NovelistAgent 落盘的小说 .md 文件（断点续传用）。
 * 格式：`# 书名` 头 + 若干 `## 第N章 <标题>` + 末尾可能的 `## 第N章（推演中）` 草稿。
 * 缺少 `# 标题` 且无任何 `## ` 章节时视为格式不符，抛出错误。
 */
export function parseNovelFile(content: string): ParsedNovel {
  const lines = content.split(/\r?\n/);
  let titleLine = '';
  const sections: Array<{ header: string; body: string[] }> = [];
  let current: { header: string; body: string[] } | null = null;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      current = { header: line.slice(3).trim(), body: [] };
      sections.push(current);
    } else if (current) {
      current.body.push(line);
    } else if (!titleLine && line.startsWith('# ')) {
      titleLine = line.trim();
    }
  }

  if (!titleLine && sections.length === 0) {
    throw new Error('无法识别的小说文件格式（缺少 # 标题与 ## 章节）');
  }

  const chapters: Array<{ title: string; text: string }> = [];
  let draft = '';
  for (const s of sections) {
    const text = s.body.join('\n').trim();
    if (s.header.includes('（推演中）')) {
      draft = text;
    } else {
      const title = s.header.replace(/^第[0-9〇一二三四五六七八九十百千]+章\s*/u, '').trim();
      chapters.push({ title: title || s.header, text });
    }
  }
  return { titleLine, chapters, draft };
}

// ============================================================
// NovelistAgent
// ============================================================

export class NovelistAgent extends BaseAgent {
  private readonly outputDir: string;
  private readonly worldName: string;
  /** 续传源文件（params.resumePath），未指定则新建 */
  private readonly resumePath?: string;
  /** 新建小说时的默认输出路径（续传解析失败时的回退） */
  private readonly defaultFilePath: string;
  private filePath: string;
  /** 书名行（`# 《…》`）；续传时沿用原书名 */
  private titleLine: string;

  /** 素材队列（订阅回调只入队，串行 writer 消费） */
  private queue: NovelMaterial[] = [];
  private writing = false;

  /** 已定稿章节 */
  private chapters: Array<{ title: string; text: string }> = [];
  /** 当前章节草稿 */
  private draft = '';
  private currentEventId = '';

  /** 订阅 handler 引用（off() 需要同一引用） */
  private readonly subscriptions: Array<{ type: MessageType; handler: MessageHandler }> = [];

  constructor(deps: AgentDependencies, config: CustomAgentConfig) {
    super(deps);
    const params = (config.params ?? {}) as {
      outputDir?: string;
      worldName?: string;
      resumePath?: string;
    };
    this.outputDir = params.outputDir ?? path.resolve(process.cwd(), 'demo', 'novels');
    this.worldName = params.worldName ?? '未名世界';
    this.resumePath = params.resumePath;
    const safeName = this.worldName.replace(/[^\p{L}\p{N}_-]+/gu, '_');
    this.defaultFilePath = path.join(this.outputDir, `novel_${safeName}_${Date.now()}.md`);
    this.filePath = this.resumePath ?? this.defaultFilePath;
    this.titleLine = `# 《${this.worldName}纪事》`;
  }

  protected getAgentType(): AgentType {
    return 'novelist';
  }

  /** 小说输出文件路径（供 CLI 展示） */
  getNovelPath(): string {
    return this.filePath;
  }

  // ========== 生命周期 ==========

  override async initialize(): Promise<void> {
    await super.initialize();
    fs.mkdirSync(this.outputDir, { recursive: true });

    // 断点续传：载入已有小说（章节 + 未定稿草稿 + 原书名）
    if (this.resumePath) {
      this.loadResumeFile();
    }

    // 订阅剧情相关消息 —— 回调只入队，微秒级返回（总线 await 订阅者）
    this.subscribe('event.dispatch', async (msg) => {
      const p = msg.payload as {
        eventId?: string;
        description?: string;
        involvedEntities?: string[];
      };
      this.enqueue({
        kind: 'chapterStart',
        eventId: p.eventId ?? '',
        text: `${p.description ?? '(无描述)'}` +
          (p.involvedEntities?.length ? `（涉及: ${p.involvedEntities.join('、')}）` : ''),
      });
    });

    this.subscribe('entity.action', async (msg) => {
      const p = msg.payload as {
        entityId?: string;
        entityName?: string;
        action?: string;
        reasoning?: string;
      };
      if (!p.action) return;
      this.enqueue({
        kind: 'plot',
        text: `[行动] ${p.entityName ?? p.entityId ?? msg.from}: ${p.action}` +
          `（动机: ${p.reasoning ?? '未知'}）`,
      });
    });

    this.subscribe('event.report', async (msg) => {
      const p = msg.payload as { turn?: number; progress?: string };
      // progress 是累积尾部，只取最新 2 行（含可能的 [死亡] 标记）
      const lastLines = (p.progress ?? '').split('\n').filter(Boolean).slice(-2).join('\n');
      if (!lastLines) return;
      this.enqueue({ kind: 'plot', text: `[进展·回合${p.turn ?? '?'}] ${lastLines}` });
    });

    this.subscribe('event.completed', async (msg) => {
      const p = msg.payload as { summary?: string; deadEntities?: string[] };
      this.enqueue({
        kind: 'chapterEnd',
        summary: p.summary ?? '',
        deadEntities: Array.isArray(p.deadEntities) ? p.deadEntities.map(String) : [],
      });
    });

    this.logger.info(`小说记录启动: ${this.filePath}`);
  }

  override async shutdown(): Promise<void> {
    this.unsubscribeAll();
    await super.shutdown();
  }

  /**
   * 断点续传：解析已有小说文件，载入章节、草稿与书名。
   * 解析失败时按新书处理（回退到默认新建路径，原文件不受影响）。
   */
  private loadResumeFile(): void {
    try {
      const content = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = parseNovelFile(content);
      if (parsed.titleLine) {
        this.titleLine = parsed.titleLine; // 续传不改书名
      }
      this.chapters = parsed.chapters;
      // 遗留草稿载入后，由下个事件开启时的 chapterStart 防御分支自然收束定稿
      this.draft = parsed.draft;
      this.logger.info(
        `断点续传: 已载入 ${this.chapters.length} 章` +
        (this.draft ? ` + 未定稿草稿 ${this.draft.length} 字` : ''),
      );
    } catch (err) {
      this.logger.warn(`续传文件解析失败，按新书处理（原文件不受影响）: ${String(err)}`);
      this.filePath = this.defaultFilePath;
    }
  }

  // ========== 消息处理 ==========

  async handleMessage(msg: AgentMessage): Promise<void> {
    switch (msg.type) {
      case 'system.shutdown': {
        this.logger.info('收到关闭通知，正在完稿...');
        await this.drain();
        if (this.draft.trim()) {
          await this.finalizeChapter('（推演结束，本章就此收束）', []);
        }
        this.saveNovel();
        await this.shutdown();
        this.logger.info(`小说已完稿: ${this.filePath}`);
        break;
      }

      case 'compact.request': {
        // 标准压缩协作（Compactor 监控工厂中的所有 Agent）；
        // 小说草稿存于字段而非 contextMessages，实际几乎不会触发
        const payload = msg.payload as {
          action?: string;
          newContext?: {
            summary?: string;
            recentMessages?: Array<{ role: string; content: string }>;
          };
        };
        if (payload.action === 'replace_context' && payload.newContext) {
          const messages: ChatMessage[] = (payload.newContext.recentMessages ?? []).map(m => ({
            role: m.role as ChatMessage['role'],
            content: m.content,
          }));
          this.replaceContext(messages, payload.newContext.summary);
        }
        await this.messageBus.send(createMessage(
          this.id, msg.from, 'compact.completed',
          { status: 'ok', receiverId: this.id },
        ));
        break;
      }

      case 'compact.completed': {
        this.logger.info('压缩确认已收到');
        break;
      }

      case 'system.error': {
        const payload = msg.payload as { detail?: string; error?: string };
        this.logger.error(
          `收到错误通知 (来自 ${msg.from}): ${payload.detail ?? payload.error ?? '(未知)'}`,
        );
        break;
      }

      default:
        await this.handleUnknownMessage(msg);
    }
  }

  // ========== 素材队列 + 串行写作循环 ==========

  private subscribe(type: MessageType, handler: MessageHandler): void {
    this.messageBus.on(type, handler);
    this.subscriptions.push({ type, handler });
  }

  private unsubscribeAll(): void {
    for (const { type, handler } of this.subscriptions) {
      this.messageBus.off(type, handler);
    }
    this.subscriptions.length = 0;
  }

  private enqueue(item: NovelMaterial): void {
    this.queue.push(item);
    void this.runWriter();
  }

  /**
   * 串行写作循环：单 writer 消费队列。
   * LLM 调用期间积压的素材在下一轮被整批取走 → 天然合批/防抖。
   */
  private async runWriter(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, this.queue.length);
        await this.processBatch(batch);
      }
    } catch (err) {
      this.logger.error('小说写作循环出错:', err);
    } finally {
      this.writing = false;
    }
  }

  private async processBatch(batch: NovelMaterial[]): Promise<void> {
    let plots: string[] = [];

    for (const item of batch) {
      if (item.kind === 'chapterStart') {
        // 先消化归属上一章的素材，再收束上一章（正常流程中 chapterEnd 先到，此为防御）
        if (plots.length > 0) {
          await this.continueDraft(plots);
          plots = [];
        }
        if (this.draft.trim()) {
          await this.finalizeChapter('（本章随新事件开启而收束）', []);
        }
        this.currentEventId = item.eventId;
        plots.push(`[新章开启] ${item.text}`);
      } else if (item.kind === 'plot') {
        plots.push(item.text);
      } else {
        // chapterEnd：先消化剩余素材，再润色定稿
        if (plots.length > 0) {
          await this.continueDraft(plots);
          plots = [];
        }
        await this.finalizeChapter(item.summary, item.deadEntities);
      }
    }

    if (plots.length > 0) {
      await this.continueDraft(plots);
    }
  }

  /** 排空队列（shutdown 时调用；带 2 分钟守护超时） */
  private async drain(): Promise<void> {
    const deadline = Date.now() + 120_000;
    while ((this.writing || this.queue.length > 0) && Date.now() < deadline) {
      void this.runWriter();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  // ========== 两级生成 ==========

  /** 续写：素材批次 → 新增段落 append 到草稿 */
  private async continueDraft(materials: string[]): Promise<void> {
    const draftTail = this.draft.slice(-1500);
    const userPrompt = NOVELIST_CONTINUE_PROMPT
      .replace('{worldview}', () => this.getWorldviewBrief() || '(暂无)')
      .replace('{draftTail}', () => draftTail || '(本章尚未动笔，请写出开篇)')
      .replace('{materials}', () => materials.join('\n'));

    this.logger.info(`续写第 ${this.chapters.length + 1} 章（${materials.length} 条素材）...`);
    try {
      const text = await this.callLLM(NOVELIST_SYSTEM_PROMPT, userPrompt);
      this.draft += (this.draft ? '\n\n' : '') + text.trim();
    } catch (err) {
      // 容错：LLM 失败时以素材原文记入草稿，小说不断档
      this.logger.warn('续写失败，以素材原文记入草稿:', err);
      this.draft += (this.draft ? '\n\n' : '') + materials.join('\n');
    }
    this.saveNovel();
  }

  /** 定稿：全章润色 + 生成章节标题 */
  private async finalizeChapter(summary: string, deadEntities: string[]): Promise<void> {
    if (!this.draft.trim()) return;

    let title = this.currentEventId || '未命名章节';
    let text = this.draft.trim();

    const userPrompt = NOVELIST_POLISH_PROMPT
      .replace('{draft}', () => this.draft)
      .replace('{summary}', () => summary || '(无)')
      .replace('{deaths}', () => (deadEntities.length > 0 ? deadEntities.join('、') : '(无)'));

    this.logger.info(`润色定稿第 ${this.chapters.length + 1} 章...`);
    try {
      const out = (await this.callLLM(NOVELIST_SYSTEM_PROMPT, userPrompt)).trim();
      const nl = out.indexOf('\n');
      if (nl > 0) {
        title = out.slice(0, nl).trim().replace(/^#+\s*/, '').replace(/^标题[:：]\s*/, '');
        text = out.slice(nl).trim();
      } else if (out) {
        text = out;
      }
    } catch (err) {
      // 容错：润色失败时以草稿原文定稿
      this.logger.warn('润色失败，以草稿原文定稿:', err);
    }

    this.chapters.push({ title, text });
    this.draft = '';
    this.currentEventId = '';
    this.saveNovel();
    this.logger.info(`第 ${this.chapters.length} 章定稿: ${title}`);
  }

  // ========== 落盘 ==========

  /** 整文件重写（崩溃安全：任何时刻磁盘上都是完整小说） */
  private saveNovel(): void {
    try {
      const parts: string[] = [];
      parts.push(this.titleLine);
      parts.push(`\n> 由 GalNext 自动推演实时生成`);
      this.chapters.forEach((ch, i) => {
        parts.push(`\n## 第${i + 1}章 ${ch.title}\n\n${ch.text}`);
      });
      if (this.draft.trim()) {
        parts.push(`\n## 第${this.chapters.length + 1}章（推演中）\n\n${this.draft.trim()}`);
      }
      fs.writeFileSync(this.filePath, parts.join('\n') + '\n', 'utf-8');
    } catch (err) {
      this.logger.error('小说落盘失败:', err);
    }
  }

  // ========== 工具 ==========

  /** 世界观要点（KV worldview.* 摘录，限长） */
  private getWorldviewBrief(): string {
    try {
      const state = this.kvStore.getAccessibleState();
      const lines: string[] = [];
      let total = 0;
      for (const [key, value] of Object.entries(state)) {
        if (!key.startsWith('worldview.')) continue;
        const valStr = typeof value === 'string' ? value : JSON.stringify(value);
        const line = `${key.slice('worldview.'.length)}: ${valStr.slice(0, 150)}`;
        total += line.length;
        if (total > 800) break;
        lines.push(line);
      }
      return lines.join('\n');
    } catch {
      return '';
    }
  }
}
