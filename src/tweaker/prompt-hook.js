/**
 * 酒馆原生无损提示词微调拦截器 & 0 刷新聊天/角色切换监听钩子
 *
 * 核心升级：
 * 1. 彻底废除旧版脚本在 CHAT_CHANGED 时调用 window.location.reload() 的整页重刷行为，
 *    改为派发轻量内部事件，毫秒级更新当前角色/聊天绑定的微调状态。
 * 2. 直接绑定酒馆原生 CHAT_COMPLETION_PROMPT_READY 与 GENERATE_AFTER_DATA 事件，
 *    在请求发出前无损替换提示词中的 Persona 文本，不修改 #persona_description 原稿，不依赖 TavernHelper。
 */

import { PHUB_STATE_CHANGED_EVENT } from '../constants.js';
import {
  getSTContext,
  getCurrentCharacterName,
  getCurrentChatId,
  getNativePersonasSnapshot,
  expandMacros,
} from '../core/tavern-adapter.js';
import { getSettings } from '../core/storage.js';
import { computePatchedPersona } from './patch-engine.js';
import {
  syncPersonaVariantsWithContext,
  shouldSkipCharPatchesDueToVariant,
  onCharacterOrChatEntryChanged,
  flushPendingPersonaEdits,
} from '../manager/persona-variants.js';

let hooksInitialized = false;
let lastPatchedTurnStamp = 0;

function replaceInMessagesArray(messages, originalExpanded, patchedText) {
  if (!Array.isArray(messages)) return false;
  let replaced = false;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.content === 'string' && msg.content.includes(originalExpanded)) {
      msg.content = msg.content.replace(originalExpanded, patchedText);
      replaced = true;
      break;
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.includes(originalExpanded)) {
          part.text = part.text.replace(originalExpanded, patchedText);
          replaced = true;
          break;
        }
      }
      if (replaced) break;
    }
  }
  return replaced;
}

function computeCurrentPatchPair() {
  // 生成前先落盘可能处于防抖窗口期的人设编辑，再静默确保当前激活人设的专属覆盖版或通用原版准确就位
  flushPendingPersonaEdits();
  syncPersonaVariantsWithContext('silent');

  const settings = getSettings();
  if (!settings.tweaker?.enabled) return null;

  const charName = getCurrentCharacterName();
  if (!charName) return null;
  const chatId = getCurrentChatId();
  const chatKey = chatId ? `${charName}::${chatId}` : '';
  const skipCharPatches = shouldSkipCharPatchesDueToVariant();

  const hasCharPatches =
    !skipCharPatches && Boolean(settings.tweaker.characters?.[charName]?.patches?.length);
  const hasChatPatches = Boolean(chatKey && settings.tweaker.chats?.[chatKey]?.patches?.length);
  if (!hasCharPatches && !hasChatPatches) return null;

  const rawPersona = getNativePersonasSnapshot().activeDescription;
  if (!rawPersona || !rawPersona.trim()) return null;

  const expandedOriginal = expandMacros(rawPersona);
  if (!expandedOriginal) return null;

  const patched = computePatchedPersona(expandedOriginal, charName, chatId, settings.tweaker, {
    skipCharPatches,
  });
  if (patched === expandedOriginal) return null;

  return { expandedOriginal, patched, charName, chatId };
}

function onChatCompletionPromptReady(eventData) {
  if (!eventData || eventData.dryRun) return;
  const pair = computeCurrentPatchPair();
  if (!pair) return;

  const messages = Array.isArray(eventData.chat) ? eventData.chat : null;
  if (messages && replaceInMessagesArray(messages, pair.expandedOriginal, pair.patched)) {
    lastPatchedTurnStamp = Date.now();
    console.info(`[st-persona-hub] 已为角色 "${pair.charName}" 动态注入 Persona 微调补丁`);
  }
}

function onGenerateAfterData(generateData) {
  // 若同一轮生成已被 CHAT_COMPLETION_PROMPT_READY 处理过，则跳过避免重复追加
  if (Date.now() - lastPatchedTurnStamp < 600) return;
  if (!generateData) return;

  const pair = computeCurrentPatchPair();
  if (!pair) return;

  if (typeof generateData.prompt === 'string' && generateData.prompt.includes(pair.expandedOriginal)) {
    generateData.prompt = generateData.prompt.replace(pair.expandedOriginal, pair.patched);
    lastPatchedTurnStamp = Date.now();
    console.info(`[st-persona-hub] 已为文本补全请求动态注入 Persona 微调补丁`);
    return;
  }

  if (Array.isArray(generateData.prompt)) {
    if (replaceInMessagesArray(generateData.prompt, pair.expandedOriginal, pair.patched)) {
      lastPatchedTurnStamp = Date.now();
      console.info(`[st-persona-hub] 已为生成请求数组动态注入 Persona 微调补丁`);
    }
  }
}

function emitContextRefresh(reason) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason } })
    );
  }
}

export function initTweakerHooks() {
  if (hooksInitialized) return;
  const ctx = getSTContext();
  const es = ctx?.eventSource;
  const et = ctx?.eventTypes;

  if (!es || typeof es.on !== 'function' || !et) {
    return;
  }

  hooksInitialized = true;

  // 0 刷新监听聊天/角色切换：先完成专属人设版本自动替换/还原，再刷新 UI 状态与进卡专属版本检测提示
  // 注：不再监听全局 SETTINGS_UPDATED，避免其他插件高频调用 saveSettingsDebounced 时引发连带重绘风暴
  if (et.CHAT_CHANGED) {
    es.on(et.CHAT_CHANGED, () => {
      flushPendingPersonaEdits();
      syncPersonaVariantsWithContext('chat-changed');
      onCharacterOrChatEntryChanged();
      emitContextRefresh('chat-changed');
    });
  }

  // 原生生成前提示词无损补丁替换（兼容 Chat Completion 与 Text Completion）
  const chatPromptEvent = et.CHAT_COMPLETION_PROMPT_READY || 'chat_completion_prompt_ready';
  const genAfterDataEvent = et.GENERATE_AFTER_DATA || 'generate_after_data';

  es.on(chatPromptEvent, onChatCompletionPromptReady);
  es.on(genAfterDataEvent, onGenerateAfterData);

  // 若宿主同时提供全局 eventOn (兼容部分改版客户端事件总线)，仅用于补齐未知事件，绝不触发 reload
  if (!et.CHAT_CHANGED && typeof globalThis.eventOn === 'function' && globalThis.tavern_events?.CHAT_CHANGED) {
    globalThis.eventOn(globalThis.tavern_events.CHAT_CHANGED, () => {
      syncPersonaVariantsWithContext('chat-changed');
      onCharacterOrChatEntryChanged();
      emitContextRefresh('chat-changed');
    });
  }
}
