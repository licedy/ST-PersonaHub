/**
 * AI 人设生成器、深度润色器 & 角色世界观专属微调补丁生成器
 * 统一通过 src/core/api-client.js 发起请求，支持跟随主 API、柏宝箱/柏宝书共享渠道及内置独立副 API。
 */

import {
  DEFAULT_GENERATION_SYSTEM_PROMPT,
  DEFAULT_REFINE_SYSTEM_PROMPT,
  DEFAULT_PATCH_GEN_SYSTEM_PROMPT,
} from '../constants.js';
import {
  getCurrentCharacterCardSummary,
  getNativePersonasSnapshot,
} from '../core/tavern-adapter.js';
import { normalizePatchOperation } from '../core/storage.js';
import { runChatCompletion } from '../core/api-client.js';

function stripMarkdownFences(rawText) {
  let text = String(rawText || '').trim();
  // 移除包裹在最外层的 ```yaml / ```json / ``` 代码围栏
  const fenceMatch = text.match(/^```(?:yaml|yml|json|markdown|text)?\s*\n([\s\S]*?)\n```$/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  return text;
}

function buildCharacterContextBlock() {
  const ch = getCurrentCharacterCardSummary();
  if (!ch) return '';
  const parts = [`角色名称：${ch.name}`];
  if (ch.description) parts.push(`角色设定：\n${ch.description.slice(0, 2200)}`);
  if (ch.scenario) parts.push(`场景与世界观：\n${ch.scenario.slice(0, 1200)}`);
  if (ch.firstMessage) parts.push(`开场白参考：\n${ch.firstMessage.slice(0, 1200)}`);
  return parts.join('\n\n');
}

/**
 * 1. 从灵感描述与结构化模板生成全新 User 人设
 */
export async function generatePersonaWithAi({
  prompt,
  template,
  includeCharContext = true,
  signal,
  onDelta,
}) {
  if (!prompt || !prompt.trim()) {
    throw new Error('请输入你想要生成的 User 人设灵感或核心设定描述');
  }

  const userParts = [`【用户人设需求描述】\n${prompt.trim()}`];
  if (template && template.trim()) {
    userParts.push(`【期望输出参考模板结构】\n${template.trim()}`);
  }
  if (includeCharContext) {
    const charCtx = buildCharacterContextBlock();
    if (charCtx) {
      userParts.push(`【当前互动角色与世界观背景参考（供设定契合度参考，请勿把对方设定写成 User 自身）】\n${charCtx}`);
    }
  }

  const messages = [
    { role: 'system', content: DEFAULT_GENERATION_SYSTEM_PROMPT },
    { role: 'user', content: userParts.join('\n\n') },
  ];

  const raw = await runChatCompletion(messages, { signal, onDelta });
  return stripMarkdownFences(raw);
}

/**
 * 2. 对已有人设进行局部或全局指令润色（严格保护未提及字段不被清空）
 */
export async function refinePersonaWithAi({
  originalText,
  instruction,
  selectedExcerpt = '',
  includeCharContext = false,
  signal,
  onDelta,
}) {
  if (!originalText || !originalText.trim()) {
    throw new Error('当前没有可供润色的原始人设文本');
  }
  if (!instruction || !instruction.trim()) {
    throw new Error('请输入具体的修改或润色意见');
  }

  const userParts = [`【原始人设全文】\n${originalText.trim()}`];
  if (selectedExcerpt && selectedExcerpt.trim()) {
    userParts.push(`【重点修改的目标片段】\n${selectedExcerpt.trim()}`);
  }
  userParts.push(`【修改与润色要求】\n${instruction.trim()}`);

  if (includeCharContext) {
    const charCtx = buildCharacterContextBlock();
    if (charCtx) {
      userParts.push(`【当前角色卡世界观参考】\n${charCtx}`);
    }
  }

  const messages = [
    { role: 'system', content: DEFAULT_REFINE_SYSTEM_PROMPT },
    { role: 'user', content: userParts.join('\n\n') },
  ];

  const raw = await runChatCompletion(messages, { signal, onDelta });
  return stripMarkdownFences(raw);
}

/**
 * 3. 梦幻联动：根据当前主设原稿 + 当前角色卡世界观，用 AI 一键生成无损微调补丁列表
 */
export async function generateWorldviewPatchesWithAi({ hint = '', signal, onDelta }) {
  const personaSnap = getNativePersonasSnapshot();
  const basePersona = (personaSnap.activeDescription || '').trim();
  if (!basePersona) {
    throw new Error('当前激活的 User 人设描述为空，请先填写或生成主设原稿');
  }

  const charCtx = buildCharacterContextBlock();
  if (!charCtx && !hint.trim()) {
    throw new Error('当前未打开任何角色卡，请先进入一个角色聊天，或在补充说明中填写目标世界观要求');
  }

  const userParts = [
    `【主设原稿（Base Persona）】\n${basePersona}`,
    charCtx
      ? `【当前角色卡世界观与开场信息】\n${charCtx}`
      : '【当前角色卡世界观】未选择角色卡，请以用户的适配说明为准。',
  ];

  if (hint && hint.trim()) {
    userParts.push(`【用户额外适配偏好】\n${hint.trim()}`);
  } else {
    userParts.push(
      '【用户额外适配偏好】请检查主设原稿中的服饰、时代背景、随身物品或表面身份，生成适配当前角色世界观的无损替换或追加补丁（保持主设核心性格不变）。'
    );
  }

  const messages = [
    { role: 'system', content: DEFAULT_PATCH_GEN_SYSTEM_PROMPT },
    { role: 'user', content: userParts.join('\n\n') },
  ];

  const raw = await runChatCompletion(messages, { signal, onDelta });
  const cleaned = stripMarkdownFences(raw);

  // 稳健提取 JSON 数组
  const startIdx = cleaned.indexOf('[');
  const endIdx = cleaned.lastIndexOf(']');
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error('AI 返回的数据未包含合法的补丁 JSON 数组，请重试或更换模型');
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(startIdx, endIdx + 1));
  } catch (err) {
    throw new Error(`解析 AI 生成的补丁 JSON 失败：${err instanceof Error ? err.message : String(err)}`);
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('AI 未生成任何微调补丁条目');
  }

  return parsed
    .filter((item) => item && typeof item === 'object' && typeof item.value === 'string' && item.value.trim())
    .map((item) =>
      normalizePatchOperation({
        type: item.type,
        label: item.label || 'AI 世界观适配补丁',
        value: item.value,
        replacement: item.replacement || '',
        use_regex: false,
        enabled: true,
      })
    );
}
