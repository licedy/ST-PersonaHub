/**
 * AI 人设生成器、深度润色与扩写器、结果多轮追加调整器 & 角色世界观专属微调补丁生成器
 * 统一通过 src/core/api-client.js 发起请求，支持跟随主 API、柏宝箱/柏宝书共享渠道及内置独立副 API。
 */

import {
  DEFAULT_USER_YAML_TEMPLATE,
  DEFAULT_GENERATION_SYSTEM_PROMPT,
  DEFAULT_REFINE_SYSTEM_PROMPT,
  DEFAULT_FOLLOWUP_SYSTEM_PROMPT,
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
  // 移除思考模型可能泄露的 <think>...</think> 块与最外层的 ```yaml / ``` 代码围栏
  text = text.replace(/^<think>[\s\S]*?<\/think>\s*/i, '').trim();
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
  if (ch.description) parts.push(`角色设定：\n${ch.description.slice(0, 2600)}`);
  if (ch.scenario) parts.push(`场景与世界观：\n${ch.scenario.slice(0, 1400)}`);
  if (ch.firstMessage) parts.push(`开场白参考：\n${ch.firstMessage.slice(0, 1600)}`);
  return parts.join('\n\n');
}

/**
 * 从 YAML 模板中精确提取所有固定键名行，作为硬性校验清单注入提示词尾部，杜绝模型擅自改键名或编造小标题
 */
function buildLockedSchemaBlock(template) {
  const tpl = (template && template.trim()) || DEFAULT_USER_YAML_TEMPLATE;
  const keyLines = [];
  for (const line of tpl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const keyMatch = line.match(/^(\s*(?:-\s*)?[^:#\n]+:)/);
    if (keyMatch) {
      const k = keyMatch[1].replace(/\s+$/, '');
      if (k.trim() !== '- :') {
        keyLines.push(k);
      }
    }
  }
  return [
    `<target_schema>\n${tpl}\n</target_schema>`,
    keyLines.length > 0
      ? `【模板固定键名核对清单（输出必须逐行严格匹配以下键名与层级，严禁改名、严禁拆分年龄段、严禁自加小标题、必须一直完整写到最后一个字段）】：\n${keyLines.join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 组装用户勾选的剧情与设定参考资料（角色卡人设、选定开场白、勾选的世界书条目、最近聊天记录）
 */
function buildSourceMaterialsBlock(contextSources, fallbackIncludeCharContext = false) {
  if (contextSources && typeof contextSources === 'object') {
    const sections = [];
    if (contextSources.charInfoText && contextSources.charInfoText.trim()) {
      sections.push(
        `### 1. 当前互动角色卡设定（供时代/世界观与人物关系锚定，切勿将对方角色设定写成 User 自身）\n${contextSources.charInfoText.trim()}`
      );
    }
    if (contextSources.greetingText && contextSources.greetingText.trim()) {
      const label = contextSources.greetingLabel ? `（${contextSources.greetingLabel}）` : '';
      sections.push(
        `### 2. 当前角色开场白剧情${label}（请重点提取其中涉及 {{user}} 的初始处境、身份线索与互动关系）\n${contextSources.greetingText.trim()}`
      );
    }
    if (contextSources.worldInfoText && contextSources.worldInfoText.trim()) {
      sections.push(
        `### 3. 已勾选的世界书（World Info）背景设定\n${contextSources.worldInfoText.trim()}`
      );
    }
    if (contextSources.chatHistoryText && contextSources.chatHistoryText.trim()) {
      sections.push(
        `### 4. 最近聊天剧情上下文\n${contextSources.chatHistoryText.trim()}`
      );
    }
    if (sections.length === 0) return '';
    return `<source_materials>\n${sections.join('\n\n')}\n</source_materials>`;
  }

  if (fallbackIncludeCharContext) {
    const legacy = buildCharacterContextBlock();
    if (legacy) {
      return `<source_materials>\n### 当前角色卡与世界观背景参考\n${legacy}\n</source_materials>`;
    }
  }
  return '';
}

/**
 * 1. 从灵感描述（或结合选定角色卡/开场白/世界书）生成完整丰满的 User 人设
 * 优先级：用户明确要求最优先 > 内置 YAML 模板结构与默认主动丰满补全 > 勾选的剧情参考源
 */
export async function generatePersonaWithAi({
  prompt,
  template,
  contextSources = null,
  includeCharContext = true,
  signal,
  onDelta,
}) {
  const sourceBlock = buildSourceMaterialsBlock(contextSources, includeCharContext);
  const cleanPrompt = (prompt || '').trim();

  if (!cleanPrompt && !sourceBlock) {
    throw new Error('请输入你想要生成的 User 人设灵感描述，或在上方勾选至少一项角色卡/开场白/世界书参考源');
  }

  const effectiveRequirement = cleanPrompt
    ? cleanPrompt
    : '请基于已勾选的角色卡、开场白与世界书背景，构思并丰满扩写一位与当前故事开场处境高度契合、性格立体鲜活的完整 User 人设。';

  const userParts = [
    `【第一优先级：用户的明确要求（最高准则，一切以本要求为最优先；除非此处明确要求不补充未提及字段，否则请将所有未提及的模板字段主动合理推演并丰满补全）】\n${effectiveRequirement}`,
    `【第二优先级：必须严格遵守的内置 YAML 模板结构】\n${buildLockedSchemaBlock(template)}`,
  ];

  if (sourceBlock) {
    userParts.push(`【第三优先级：世界观与剧情参考源】\n${sourceBlock}`);
  }

  const messages = [
    { role: 'system', content: DEFAULT_GENERATION_SYSTEM_PROMPT },
    { role: 'user', content: userParts.join('\n\n') },
  ];

  const raw = await runChatCompletion(messages, {
    signal,
    onDelta,
    minMaxTokens: 65535,
  });
  return stripMarkdownFences(raw);
}

/**
 * 2. 对已有（或简单/不系统化）的人设底稿进行深度润色与完整扩写
 * 优先级：用户要求最优先 > 以内置模板为基础保留原稿核心事实并主动丰满未提及字段 > 勾选的参考源
 */
export async function refinePersonaWithAi({
  originalText,
  instruction = '',
  template,
  alignToTemplate = true,
  selectedExcerpt = '',
  contextSources = null,
  includeCharContext = false,
  signal,
  onDelta,
}) {
  if (!originalText || !originalText.trim()) {
    throw new Error('当前没有可供润色的原始人设文本，请先填入或读取当前激活人设');
  }

  const cleanInstruction = (instruction || '').trim();
  if (!cleanInstruction && !alignToTemplate) {
    throw new Error('未开启模板重构时，请输入具体的修改或润色意见');
  }

  const effectiveInstruction = cleanInstruction
    ? cleanInstruction
    : '请将这份原始人设底稿系统化梳理并全面丰满扩写为符合 <target_schema> 内置模板的完整人设：无损保留原稿已有的全部设定事实并归入对应标准字段，同时结合人物底色与参考资料，将原稿未提及、缺失或单薄的所有模板字段主动合理推演、补充丰满直至最后一个字段。';

  const userParts = [
    `【第一优先级：用户的修改与润色要求（一切以本要求为最优先；除非此处明确声明“不要补充未提及字段”，否则必须主动将原稿缺失或单薄的字段补充丰满）】\n${effectiveInstruction}`,
    `【原始人设底稿（请无损保留其中已有的核心设定细节）】\n${originalText.trim()}`,
  ];

  if (selectedExcerpt && selectedExcerpt.trim()) {
    userParts.push(`【重点聚焦片段】\n${selectedExcerpt.trim()}`);
  }

  if (alignToTemplate) {
    userParts.push(
      `【第二优先级：必须严格锁定并对齐的内置 YAML 模板结构（开启模板基础重构）】\n${buildLockedSchemaBlock(template)}`
    );
  } else {
    userParts.push(
      '【结构说明】当前未开启内置模板重构，请保持原始人设底稿自身的排版格式，按用户要求进行润色与扩写。'
    );
  }

  const sourceBlock = buildSourceMaterialsBlock(contextSources, includeCharContext);
  if (sourceBlock) {
    userParts.push(`【第三优先级：世界观与剧情参考源】\n${sourceBlock}`);
  }

  const messages = [
    { role: 'system', content: DEFAULT_REFINE_SYSTEM_PROMPT },
    { role: 'user', content: userParts.join('\n\n') },
  ];

  const raw = await runChatCompletion(messages, {
    signal,
    onDelta,
    minMaxTokens: 65535,
  });
  return stripMarkdownFences(raw);
}

/**
 * 3. 在已生成/润色出的结果基础上，继续追加调整要求并重新生成（多轮迭代微调）
 */
export async function followupPersonaWithAi({
  currentResult,
  instruction,
  template,
  alignToTemplate = true,
  contextSources = null,
  signal,
  onDelta,
}) {
  if (!currentResult || !currentResult.trim()) {
    throw new Error('当前结果区为空，请先生成或润色出一版人设结果');
  }
  if (!instruction || !instruction.trim()) {
    throw new Error('请在追加调整框中输入你希望继续修改或补充的具体要求');
  }

  const userParts = [
    `【第一优先级：本次追加调整要求（最高准则，精准执行以下修改/补充要求）】\n${instruction.trim()}`,
    `【当前人设结果底稿（在此基础上迭代修改；未被本次要求波及且已完整的字段请保持稳定，不要无故推翻）】\n${currentResult.trim()}`,
  ];

  if (alignToTemplate) {
    userParts.push(
      `【第二优先级：必须继续严格遵守的内置 YAML 模板结构（输出完整全文，严禁改键名、拆年龄段或加小标题）】\n${buildLockedSchemaBlock(template)}`
    );
  }

  const sourceBlock = buildSourceMaterialsBlock(contextSources, false);
  if (sourceBlock) {
    userParts.push(`【第三优先级：世界观与剧情参考源】\n${sourceBlock}`);
  }

  const messages = [
    { role: 'system', content: DEFAULT_FOLLOWUP_SYSTEM_PROMPT },
    { role: 'user', content: userParts.join('\n\n') },
  ];

  const raw = await runChatCompletion(messages, {
    signal,
    onDelta,
    minMaxTokens: 65535,
  });
  return stripMarkdownFences(raw);
}

/**
 * 4. 梦幻联动：根据当前主设原稿 + 当前角色卡世界观，用 AI 一键生成无损微调补丁列表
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
