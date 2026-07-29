/**
 * 世界预设 Markdown 解析器。
 *
 * 从 demo/worlds/ 目录读取 .md 文件，解析为引擎兼容的 KV 格式。
 *
 * .md 文件格式：
 *   # 世界名称
 *   ## 世界观    → 每行 "- key: value" → worldview.key
 *   ## 实体
 *     ### 玩家  → ID/名称/背景/价值观 → entity.player.*
 *     ### NPC   → 每行 "- ID: xxx, 名称: xxx, ..." → entity.<id>.*
 *   ## 初始状态  → 每行 "- key: value" → global.key
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 解析后的世界预设信息 */
export interface WorldPreset {
  /** 显示名称（来自 # 标题） */
  name: string;
  /** 文件名（如 magic） */
  file: string;
  /** 解析后的 KV 数据（遗留，硬编码预设使用；.md 文件不再使用此字段） */
  data?: Record<string, unknown>;
  /** 原始 .md 文件内容，作为世界构建规则传给 Iterator */
  rules?: string;
}

/** section 标签映射 */
const SECTION_LABELS: Record<string, string> = {
  '名称': 'name',
  '背景': 'background',
  '价值观': 'values',
};

/**
 * 从 demo/worlds/ 目录加载所有世界预设。
 *
 * @param worldsDir 世界预设目录绝对路径，默认 demo/worlds/
 */
export function loadWorlds(worldsDir?: string): WorldPreset[] {
  const dir = worldsDir ?? path.resolve(__dirname, '..', 'worlds');

  if (!fs.existsSync(dir)) {
    return [];
  }

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  if (files.length === 0) {
    return [];
  }

  const worlds: WorldPreset[] = [];
  for (const file of files) {
    try {
      const filePath = path.join(dir, file);
      const content = fs.readFileSync(filePath, 'utf-8');
      const fileName = file.replace(/\.md$/, '');

      // 从 # 标题行提取世界名称
      const titleMatch = content.match(/^#\s+(.+)$/m);
      const worldName = titleMatch ? titleMatch[1]!.trim() : fileName;

      // .md 文件的完整内容作为世界构建规则（rules），不再解析为固定 KV
      worlds.push({
        name: worldName,
        file: fileName,
        data: undefined,
        rules: content,
      });
    } catch {
      // 跳过读取失败的文件
    }
  }

  return worlds;
}

/**
 * 解析单个 .md 文件。
 */
function parseWorldMD(content: string, fileName: string): WorldPreset | null {
  const lines = content.split('\n');
  const data: Record<string, unknown> = {};

  let currentSection: string | null = null;
  let worldName = fileName;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const line = rawLine.trim();
    if (!line) continue;

    // # 标题 → 世界名称
    if (line.startsWith('# ') && !line.startsWith('## ')) {
      worldName = line.slice(2).trim();
      continue;
    }

    // ## 世界观 / ## 实体 / ## 初始状态
    if (line.startsWith('## ')) {
      currentSection = line.slice(3).trim();
      continue;
    }

    // ### 玩家 / ### NPC
    if (line.startsWith('### ')) {
      const subSection = line.slice(4).trim();
      // 将当前上下文设置为实体子分类
      if (currentSection === '实体') {
        currentSection = `实体/${subSection}`;
      }
      continue;
    }

    // 解析 KV 行：- key: value
    const kvMatch = line.match(/^-\s+(.+?):\s*(.+)$/);
    if (!kvMatch) continue;

    const rawKey = kvMatch[1]!.trim();
    const value = kvMatch[2]!.trim();

    if (currentSection === '世界观') {
      // worldview.key
      data[`worldview.${rawKey}`] = value;
    } else if (currentSection === '初始状态') {
      // global.key
      data[`global.${rawKey}`] = value;
    } else if (currentSection === '实体/玩家') {
      // Player entity (fixed ID = player)
      const mapped = SECTION_LABELS[rawKey] ?? rawKey;
      data[`entity.player.${mapped}`] = value;
    } else if (currentSection === '实体/NPC') {
      // NPC: "- ID: xxx, 名称: xxx, 背景: xxx, 价值观: xxx"
      const npcAttrs = parseNPCLine(rawLine);
      if (npcAttrs) {
        for (const [attr, val] of Object.entries(npcAttrs)) {
          data[`entity.${npcAttrs.id}.${attr}`] = val;
        }
      }
    }
  }

  if (Object.keys(data).length === 0) return null;

  return { name: worldName, file: fileName, data };
}

/** NPC 属性 */
interface NPCAttrs {
  id: string;
  name: string;
  background: string;
  values: string;
}

/**
 * 解析 NPC 行。
 * 格式：- ID: elder, 名称: 魔法协会长老·梅林, 背景: ..., 价值观: ...
 */
function parseNPCLine(line: string): NPCAttrs | null {
  // 去掉开头的 "- "
  const trimmed = line.replace(/^-\s*/, '').trim();

  // 按逗号分割，但注意中文逗号
  const parts = splitNPCAttrs(trimmed);
  const attrs: Record<string, string> = {};

  const labelMap: Record<string, string> = {
    'ID': 'id',
    'id': 'id',
    'Id': 'id',
    '名称': 'name',
    '背景': 'background',
    '价值观': 'values',
  };

  for (const part of parts) {
    const colonIdx = indexOfColon(part);
    if (colonIdx < 0) continue;

    const label = part.slice(0, colonIdx).trim();
    const val = part.slice(colonIdx + 1).trim();
    const mapped = labelMap[label];
    if (mapped) {
      attrs[mapped] = val;
    }
  }

  if (!attrs.id) return null;
  return {
    id: attrs.id!,
    name: attrs.name ?? attrs.id!,
    background: attrs.background ?? '',
    values: attrs.values ?? '',
  };
}

/**
 * 按属性分隔 NPC 行，处理中文逗号。
 * 例如: "ID: elder, 名称: 魔法协会长老·梅林, 背景: ..., 价值观: ..."
 */
function splitNPCAttrs(line: string): string[] {
  // 先用正则按 ", " 后的已知标签分割
  const result: string[] = [];
  const pattern = /(ID|名称|背景|价值观)\s*:\s*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  // 先找到所有标签位置
  const positions: Array<{ idx: number; length: number }> = [];
  while ((match = pattern.exec(line)) !== null) {
    positions.push({ idx: match.index, length: match[0].length });
  }

  for (let i = 0; i < positions.length; i++) {
    const start = positions[i]!.idx;
    const end = i + 1 < positions.length ? positions[i + 1]!.idx : line.length;
    result.push(line.slice(start, end).replace(/,\s*$/, '').trim());
  }

  // Fallback: 如果上面的方法没解析出内容，尝试按 ", " 简单分割
  if (result.length === 0) {
    return line.split(/,\s*/).filter(Boolean);
  }

  return result;
}

/** 找到第一个冒号位置（排除中文全角冒号的影响） */
function indexOfColon(str: string): number {
  // 查找英文冒号 :
  const idx = str.indexOf(':');
  if (idx >= 0) return idx;
  // 查找中文冒号 ：
  return str.indexOf('：');
}
