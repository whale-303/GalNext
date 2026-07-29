/**
 * Auto 自动推演模式。
 *
 * 纯自动推演，无需玩家干预。
 * 每个事件/回合的进展实时输出到 CLI，
 * 推演到最大轮次后自然结束。
 *
 * 支持在推演过程中输入命令：
 *   /save [path]  保存存档
 *   /menu         中断推演，返回主菜单
 *   /quit         退出程序
 *
 * 也支持 Ctrl+C 中断。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as readline from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

import { GalNextEngine } from '../../src/index.js';
import type { SerializedWorld } from '../../src/core/types.js';
import type { AgentMessage } from '../../src/core/messages.js';
import { NovelistAgent } from './NovelistAgent.js';

/** AutoMode 启动选项 */
export interface AutoModeOptions {
  /** 存档文件路径（加载存档） */
  loadPath?: string;
  /** 初始世界 KV 数据（固定预设，向后兼容） */
  worldData?: Record<string, unknown>;
  /** 世界构建规则（.md 文件原始内容），传给 Iterator 用于 LLM 生成初始世界 */
  worldRules?: string;
  /** 世界显示名称（用于小说标题与文件名） */
  worldName?: string;
  /** 已有小说文件路径（断点续传，继续写入同一文件） */
  novelPath?: string;
}

/** Auto 模式返回值 */
export type AutoModeResult = 'menu' | 'quit' | undefined;

/** 获取时间戳字符串 */
function timestamp(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 启动 Auto 自动推演模式。
 * 返回 'menu' 或 'quit' 表示用户请求的操作，undefined 表示正常结束。
 */
export async function runAutoMode(opts: AutoModeOptions): Promise<AutoModeResult> {
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log('║         GalNext - Auto 自动推演模式                  ║');
  console.log('║  输入 /save <path> 存档  |  /menu 返回  |  /quit    ║');
  console.log('║  Ctrl+C 中断并返回主菜单                              ║');
  console.log('╚══════════════════════════════════════════════════════╝\n');

  // 共享状态 — 用于从 readline / SIGINT 通知主流程
  const userActionResult: { value: AutoModeResult } = { value: undefined };

  // 1. 创建引擎
  const engine = new GalNextEngine();

  // 2. 加载存档（如果指定）
  if (opts.loadPath) {
    loadSaveFile(engine, opts.loadPath);
  }

  // 3. 订阅消息事件，实时输出剧情
  const messageBus = engine.getMessageBus();

  // 3.5 挂载小说记录 Agent（运行时注册 API：registerAgentClass + createAgent）
  engine.registerAgentClass('novelist', NovelistAgent);
  const novelist = await engine.createAgent('novelist', {
    id: 'novelist',
    authorizedKeys: ['worldview.**', 'entity.**', 'global.**'],
    writable: false, // 只读世界，不写 KV
    params: {
      outputDir: path.resolve(__dirname, '..', 'novels'),
      worldName: opts.worldName ?? '未名世界',
      resumePath: opts.novelPath,
    },
  }) as NovelistAgent;
  // 续传解析失败时 NovelistAgent 会回退到新建路径，以实际路径为准
  const resumed = !!opts.novelPath && novelist.getNovelPath() === opts.novelPath;
  console.log(
    resumed
      ? `📖 小说断点续传: ${novelist.getNovelPath()}\n`
      : `📖 小说实时保存至: ${novelist.getNovelPath()}\n`,
  );

  messageBus.on('event.dispatch', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      eventId?: string;
      description?: string;
      involvedEntities?: string[];
    };
    console.log(
      `\n${'─'.repeat(60)}\n` +
      `[${timestamp()}] 新事件: ${payload.description ?? payload.eventId ?? ''}`,
    );
    if (payload.involvedEntities && payload.involvedEntities.length > 0) {
      console.log(`  涉及实体: ${payload.involvedEntities.join(', ')}`);
    }
    console.log('─'.repeat(60));
  });

  messageBus.on('event.report', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      turn?: number;
      progress?: string;
    };
    if (payload.progress) {
      const lines = payload.progress.split('\n').filter(Boolean);
      const recent = lines.slice(-2);
      for (const line of recent) {
        if (line.trim()) {
          console.log(`  [回合${payload.turn ?? '?'}] ${line.slice(0, 250)}`);
        }
      }
    }
  });

  messageBus.on('event.completed', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      eventId?: string;
      summary?: string;
      totalTurns?: number;
    };
    console.log(
      `\n${'─'.repeat(60)}\n` +
      `[${timestamp()}] 事件结束 (${payload.totalTurns ?? 0} 回合)\n` +
      `  结果: ${payload.summary ?? '(无)'}\n` +
      '─'.repeat(60) + '\n',
    );
  });

  messageBus.on('entity.action', async (msg: AgentMessage) => {
    const payload = msg.payload as {
      entityId?: string;
      entityName?: string;
      action?: string;
      reasoning?: string;
    };
    const name = payload.entityName ?? payload.entityId ?? '未知';
    const action = payload.action ?? '';
    if (action) {
      console.log(`  [${timestamp()}] ${name}: ${action}`);
    }
  });

  // 4. 设置后台 readline 监听命令
  const savesDir = path.resolve(__dirname, '..', 'saves');
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('/')) return;

    const parts = trimmed.split(/\s+/);
    const cmd = parts[0]?.slice(1) ?? '';
    const arg = parts.slice(1).join(' ');

    switch (cmd) {
      case 'save': {
        const savePath = arg
          ? path.resolve(arg)
          : path.join(savesDir, `auto_${Date.now()}.json`);
        saveGame(engine, savePath);
        break;
      }
      case 'menu':
        console.log('\n  返回主菜单...');
        engine.abort();
        userActionResult.value = 'menu';
        break;
      case 'quit':
        console.log('\n  退出程序...');
        engine.abort();
        userActionResult.value = 'quit';
        break;
      default:
        console.log(`  未知命令: /${cmd}。可用: /save, /menu, /quit`);
    }
  });

  // 5. 设置 Ctrl+C 处理
  const onSigInt = () => {
    console.log('\n\n  收到中断信号，返回主菜单...');
    engine.abort();
    userActionResult.value = 'menu';
  };
  process.on('SIGINT', onSigInt);

  // 6. 选择初始世界
  const initialWorld = opts.loadPath ? undefined : (opts.worldData ?? undefined);

  console.log(`[${timestamp()}] 启动世界推演\n`);

  // 7. 启动引擎推演
  const startTime = Date.now();
  try {
    await engine.start(initialWorld, opts.worldRules);
  } catch {
    // 忽略因 abort 导致的错误
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

  // 8. 清理
  process.off('SIGINT', onSigInt);
  rl.close();

  // 9. 如果用户请求了 /menu 或 /quit，直接返回
  if (userActionResult.value) {
    return userActionResult.value;
  }

  console.log(`\n[${timestamp()}] 推演结束，耗时 ${elapsed}s`);
  return undefined;
}

// ========== 存档 / 读档 ==========

function saveGame(engine: GalNextEngine, filePath: string): void {
  try {
    const world = engine.getWorld();
    const data = world.serialize();

    data.messageLog = engine
      .getMessageBus()
      .getMessageLog()
      .map((m) => ({
        from: m.from,
        to: m.to,
        type: m.type,
        payload: m.payload,
        timestamp: m.timestamp,
        correlationId: m.correlationId,
      }));

    const resolvedPath = path.resolve(filePath);
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(resolvedPath, JSON.stringify(data, null, 2), 'utf-8');
    console.log(`[${timestamp()}] 存档已保存: ${resolvedPath}`);
  } catch (err) {
    console.error(`[${timestamp()}] 存档失败:`, err);
  }
}

function loadSaveFile(engine: GalNextEngine, filePath: string): void {
  try {
    const resolvedPath = path.resolve(filePath);
    const raw = fs.readFileSync(resolvedPath, 'utf-8');
    const data = JSON.parse(raw) as SerializedWorld;
    engine.getWorld().deserialize(data);
    console.log(`[${timestamp()}] 已从存档恢复: ${resolvedPath}\n`);
  } catch (err) {
    console.error(`[${timestamp()}] 读档失败:`, err);
  }
}
