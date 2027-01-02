/**
 * 单人设多版本 · 角色关联专属覆盖引擎 (Persona Character-Bound Variants)
 *
 * 核心职责：
 * 1. 在同一原生 User 人设（保留原名字与原头像）下维护「1 份默认通用原版 + N 份角色关联专属覆盖版」。
 * 2. 切换角色/聊天时 0 刷新动态匹配并真实替换原生 #persona_description 与底层描述：
 *    - 命中已启用且关联了当前角色的专属版（或当前聊天临时指定版本）➜ 自动覆盖为专属版全文；
 *    - 切换到未关联的其他角色或暂停专属版 ➜ 毫秒级自动恢复为默认通用原版。
 * 3. 双保险箱防丢稿机制：
 *    - 通过 meta.appliedVariantId + meta.baseDescription 区分酒馆当前存储的是「通用原版」还是「某专属版」，即使刷新网页或重启客户端也绝不误把专属版当成原版；
 *    - 用户直接在酒馆原生 #persona_description 手改文字时，自动分流保存到当前生效的专属版或通用原版；
 *    - 当用户切换至其他 User 人设时，自动将所有非激活人设底层存储安全还原为各自通用原版，绝不串台污染。
 */

import { PHUB_STATE_CHANGED_EVENT } from '../constants.js';
import {
  getSTContext,
  getCurrentCharacterName,
  getCurrentChatCompositeKey,
  getNativePersonasSnapshot,
  writeActivePersonaDescription,
  notify,
} from '../core/tavern-adapter.js';
import {
  getSettings,
  saveSettings,
  getPersonaMeta,
  normalizePersonaVariant,
} from '../core/storage.js';
import { applyAdaptiveThemeVars } from '../core/theme-sync.js';

export const CHAT_OVERRIDE_FORCE_BASE = '__BASE__';
const DEFAULT_SINGLE_PERSONA_KEY = '__default_persona__';
const ENTRY_PROMPT_DOM_ID = 'phub-variant-entry-prompt';

let isInternalSyncing = false;
let nativeWatchersBound = false;
let entryPromptTimer = null;
let manualNativeEditTimer = null;
let liveSyncTimer = null;
let pendingLiveSyncTask = null;
let lastCheckedEntryChar = '';
let lastCheckedEntryPersona = '';

export function normalizePersonaKey(avatarId) {
  return typeof avatarId === 'string' && avatarId.trim()
    ? avatarId.trim()
    : DEFAULT_SINGLE_PERSONA_KEY;
}

/**
 * 读取指定人设在酒馆原生层当前的原始文本
 */
function readRawNativeDescription(avatarId, snapshot = null) {
  const snap = snapshot || getNativePersonasSnapshot();
  const cleanId = typeof avatarId === 'string' ? avatarId.trim() : '';
  if (!cleanId || cleanId === DEFAULT_SINGLE_PERSONA_KEY || cleanId === snap.activeAvatar) {
    return snap.activeDescription || '';
  }
  const found = snap.items.find((item) => item.avatarId === cleanId);
  return found ? found.description : '';
}

/**
 * 静默将文本写回指定人设的原生存储（对非激活人设仅还原字典，不污染当前激活的 #persona_description 输入框）
 */
function writeRawNativeDescriptionSilently(avatarId, text, snapshot = null) {
  const snap = snapshot || getNativePersonasSnapshot();
  const cleanId =
    avatarId === DEFAULT_SINGLE_PERSONA_KEY ? snap.activeAvatar || '' : avatarId || '';

  isInternalSyncing = true;
  try {
    if (!cleanId || cleanId === snap.activeAvatar) {
      writeActivePersonaDescription(text, cleanId);
    } else {
      const ctx = getSTContext();
      const pu = ctx?.powerUserSettings || globalThis.power_user;
      if (pu?.persona_descriptions?.[cleanId]) {
        pu.persona_descriptions[cleanId].description = text;
        ctx?.saveSettingsDebounced?.();
      }
    }
  } finally {
    isInternalSyncing = false;
  }
}

/**
 * 获取某人设真实可靠的「默认通用原版」全文（不受当前是否正处于专属覆盖态影响）
 */
export function getUniversalBaseDescription(avatarId, snapshot = null) {
  const snap = snapshot || getNativePersonasSnapshot();
  const key = normalizePersonaKey(avatarId || snap.activeAvatar);
  const meta = getPersonaMeta(key);
  const liveNative = readRawNativeDescription(key, snap);

  // 若当前正在应用某个专属版本，则通用原版以保险箱 baseDescription 为准
  if (meta.appliedVariantId && typeof meta.baseDescription === 'string') {
    return meta.baseDescription;
  }
  // 若当前并未应用专属版本，则原生框里的实时内容即为最新通用原版
  return liveNative;
}

/**
 * 获取当前聊天针对某人设的临时版本指定值（'' | '__BASE__' | variantId）
 */
export function getChatVariantOverrideValue(avatarId, chatCompositeKey = '') {
  const chatKey = chatCompositeKey || getCurrentChatCompositeKey();
  if (!chatKey) return '';
  const key = normalizePersonaKey(avatarId);
  return getSettings().variantChatOverrides?.[chatKey]?.[key] || '';
}

/**
 * 设置当前聊天针对某人设的临时版本指定（传 '' 恢复按角色关联自动匹配）
 */
export function setChatVariantOverride(avatarId, overrideValue, chatCompositeKey = '') {
  const chatKey = chatCompositeKey || getCurrentChatCompositeKey();
  if (!chatKey) return false;
  const key = normalizePersonaKey(avatarId);
  const settings = getSettings();
  if (!settings.variantChatOverrides) {
    settings.variantChatOverrides = {};
  }

  const val = typeof overrideValue === 'string' ? overrideValue.trim() : '';
  if (!val) {
    if (settings.variantChatOverrides[chatKey]) {
      delete settings.variantChatOverrides[chatKey][key];
      if (Object.keys(settings.variantChatOverrides[chatKey]).length === 0) {
        delete settings.variantChatOverrides[chatKey];
      }
    }
  } else {
    if (!settings.variantChatOverrides[chatKey]) {
      settings.variantChatOverrides[chatKey] = {};
    }
    settings.variantChatOverrides[chatKey][key] = val;
  }

  syncPersonaVariantsWithContext('chat-variant-override');
  saveSettings('chat-variant-override');
  return true;
}

/**
 * 解析指定人设在当前角色与聊天上下文中应当生效的版本状态
 * 优先级：当前聊天临时指定 > 已启用且关联了当前角色的专属版本 > 默认通用原版
 */
export function resolvePersonaVariantState(avatarId = '', snapshot = null, contextHint = null) {
  const snap = snapshot || getNativePersonasSnapshot();
  const resolvedAvatarId = avatarId || snap.activeAvatar || DEFAULT_SINGLE_PERSONA_KEY;
  const key = normalizePersonaKey(resolvedAvatarId);
  const meta = getPersonaMeta(key);
  const charName =
    contextHint && typeof contextHint.charName === 'string'
      ? contextHint.charName
      : getCurrentCharacterName();
  const chatCompositeKey =
    contextHint && typeof contextHint.chatCompositeKey === 'string'
      ? contextHint.chatCompositeKey
      : getCurrentChatCompositeKey();
  const baseText = getUniversalBaseDescription(key, snap);
  const variants = Array.isArray(meta.variants) ? meta.variants : [];

  // 查找关联了当前角色但被暂停的专属版本（方便原生面板提示一键恢复启用）
  const pausedBoundVariant = charName
    ? variants.find((v) => !v.enabled && v.boundCharacters.includes(charName)) || null
    : null;
  const allBoundToCurrentChar = charName
    ? variants.filter((v) => v.boundCharacters.includes(charName))
    : [];

  // 1. 当前聊天级临时指定
  const chatOverride = chatCompositeKey
    ? getSettings().variantChatOverrides?.[chatCompositeKey]?.[key] || ''
    : '';

  if (chatOverride === CHAT_OVERRIDE_FORCE_BASE) {
    return {
      personaKey: key,
      mode: 'base',
      reason: 'chat-forced-base',
      activeVariant: null,
      pausedBoundVariant,
      allBoundToCurrentChar,
      variants,
      effectiveText: baseText,
      baseText,
      chatOverride,
      charName,
    };
  }

  if (chatOverride) {
    const pinnedVariant = variants.find((v) => v.id === chatOverride);
    if (pinnedVariant) {
      return {
        personaKey: key,
        mode: 'variant',
        reason: 'chat-pinned',
        activeVariant: pinnedVariant,
        pausedBoundVariant,
        allBoundToCurrentChar,
        variants,
        effectiveText: pinnedVariant.description,
        baseText,
        chatOverride,
        charName,
      };
    }
  }

  // 2. 角色关联自动匹配（需专属版本处于 enabled 状态且关联角色包含当前角色）
  if (charName) {
    const matched = variants.find((v) => v.enabled && v.boundCharacters.includes(charName));
    if (matched) {
      return {
        personaKey: key,
        mode: 'variant',
        reason: 'char-bound',
        activeVariant: matched,
        pausedBoundVariant,
        allBoundToCurrentChar,
        variants,
        effectiveText: matched.description,
        baseText,
        chatOverride: '',
        charName,
      };
    }
  }

  // 3. 回退至默认通用原版
  return {
    personaKey: key,
    mode: 'base',
    reason: 'default-base',
    activeVariant: null,
    pausedBoundVariant,
    allBoundToCurrentChar,
    variants,
    effectiveText: baseText,
    baseText,
    chatOverride: '',
    charName,
  };
}

/**
 * 核心同步函数：在切换角色/聊天、切换人设或增删改专属版本时执行 0 刷新同步
 */
export function syncPersonaVariantsWithContext(reason = 'sync') {
  const snap = getNativePersonasSnapshot();
  const activeKey = normalizePersonaKey(snap.activeAvatar);
  let metaDirty = false;

  // 第一步：保护所有【非当前激活】的人设——若此前曾处于专属覆盖态，立即将其底层字典归位为通用原版
  const settings = getSettings();
  for (const [savedKey, otherMeta] of Object.entries(settings.personaMeta || {})) {
    if (savedKey === activeKey) continue;
    if (otherMeta && otherMeta.appliedVariantId && typeof otherMeta.baseDescription === 'string') {
      writeRawNativeDescriptionSilently(savedKey, otherMeta.baseDescription, snap);
      otherMeta.appliedVariantId = '';
      metaDirty = true;
    }
  }

  // 第二步：同步当前激活人设应显示与生效的版本
  const state = resolvePersonaVariantState(activeKey, snap);
  const activeMeta = getPersonaMeta(activeKey);
  const currentNativeText = snap.activeDescription || '';

  if (state.mode === 'variant' && state.activeVariant) {
    // 首次从通用原版切入专属覆盖态前，先把当前通用原版锁入保险箱
    if (!activeMeta.appliedVariantId) {
      activeMeta.baseDescription = currentNativeText;
      metaDirty = true;
    }
    if (activeMeta.appliedVariantId !== state.activeVariant.id) {
      activeMeta.appliedVariantId = state.activeVariant.id;
      metaDirty = true;
    }
    if (currentNativeText !== state.activeVariant.description) {
      writeRawNativeDescriptionSilently(activeKey, state.activeVariant.description, snap);
    }
  } else {
    // 应当处于默认通用原版
    if (activeMeta.appliedVariantId) {
      const restoredBase =
        typeof activeMeta.baseDescription === 'string'
          ? activeMeta.baseDescription
          : currentNativeText;
      activeMeta.appliedVariantId = '';
      metaDirty = true;
      if (currentNativeText !== restoredBase) {
        writeRawNativeDescriptionSilently(activeKey, restoredBase, snap);
      }
    } else if (activeMeta.variants.length > 0 && activeMeta.baseDescription !== currentNativeText) {
      // 原本就处于通用原版态，保持保险箱与当前原生文本实时同步
      activeMeta.baseDescription = currentNativeText;
      metaDirty = true;
    }
  }

  if (metaDirty) {
    const ctx = getSTContext();
    if (ctx?.extensionSettings) {
      ctx.saveSettingsDebounced?.();
    }
  }

  if (typeof window !== 'undefined' && reason !== 'silent') {
    window.dispatchEvent(
      new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: `variant-${reason}` } })
    );
  }

  return state;
}

/**
 * 判断当前激活人设是否因启用了专属覆盖版而应当跳过「角色级」微调补丁（防旧补丁误伤新写的专属全文）
 */
export function shouldSkipCharPatchesDueToVariant() {
  const state = resolvePersonaVariantState();
  if (state.mode === 'variant' && state.activeVariant) {
    return state.activeVariant.skipCharPatches !== false;
  }
  return false;
}

/**
 * 安全更新某人设的「默认通用原版」全文（即使当前正处于某角色的专属覆盖态，也精准写入通用原版保险箱而不冲掉专属版；若当前处于原版态则直接同步写回原生框）
 */
export function updateUniversalBaseDescription(newBaseText, targetAvatarId = '') {
  const snap = getNativePersonasSnapshot();
  const key = normalizePersonaKey(targetAvatarId || snap.activeAvatar);
  const meta = getPersonaMeta(key);
  const text = typeof newBaseText === 'string' ? newBaseText : '';

  meta.baseDescription = text;
  const isTargetActive = key === normalizePersonaKey(snap.activeAvatar);

  if (!meta.appliedVariantId) {
    writeRawNativeDescriptionSilently(key, text, snap);
  } else if (!isTargetActive) {
    meta.appliedVariantId = '';
    writeRawNativeDescriptionSilently(key, text, snap);
  }

  saveSettings('update-universal-base');
}

/**
 * 主控台 / 全屏编辑器实时打字高性能同步：
 * 1. 每次按键立即更新内存数据结构（专属版或通用原版）以及原生 #persona_description.value（跳过重型 DOM 事件与整树保存）；
 * 2. 将触发酒馆原生分词统计的 input/change 事件及插件持久化保存合并防抖至 220ms 后执行；
 * 3. 失焦、切页、关窗或发送聊天生成前调用 flushPendingPersonaEdits() 立即落盘，确保零延迟且绝不丢字。
 */
export function scheduleLivePersonaDescriptionSync({
  description,
  avatarId = '',
  mode = 'base',
  variantId = '',
}) {
  const text = typeof description === 'string' ? description : '';
  const snap = getNativePersonasSnapshot();
  const resolvedAvatarId = avatarId || snap.activeAvatar || '';
  const key = normalizePersonaKey(resolvedAvatarId);
  const meta = getPersonaMeta(key);

  if (mode === 'variant' && variantId) {
    const targetVar = meta.variants.find((v) => v.id === variantId);
    if (targetVar) {
      targetVar.description = text;
      targetVar.updatedAt = Date.now();
    }
  } else {
    meta.baseDescription = text;
  }

  // 立即静默同步内存字典与原生输入框值（不派发全局 input/change 事件，避免每次按键重算 Token 卡顿）
  isInternalSyncing = true;
  try {
    writeActivePersonaDescription(text, resolvedAvatarId, {
      dispatchDomEvents: false,
      save: false,
    });
  } finally {
    isInternalSyncing = false;
  }

  pendingLiveSyncTask = { text, resolvedAvatarId };
  if (liveSyncTimer) {
    clearTimeout(liveSyncTimer);
  }
  liveSyncTimer = setTimeout(() => {
    flushPendingPersonaEdits();
  }, 220);
}

export function flushPendingPersonaEdits() {
  if (liveSyncTimer) {
    clearTimeout(liveSyncTimer);
    liveSyncTimer = null;
  }
  if (!pendingLiveSyncTask) return;
  const { text, resolvedAvatarId } = pendingLiveSyncTask;
  pendingLiveSyncTask = null;

  isInternalSyncing = true;
  try {
    writeActivePersonaDescription(text, resolvedAvatarId, {
      dispatchDomEvents: true,
      save: false,
    });
  } finally {
    isInternalSyncing = false;
  }
  saveSettings('live-persona-edit-flushed', { silent: true });
}

/**
 * 新增或更新某人设下的角色专属覆盖版本，并自动执行当前上下文覆盖同步
 */
export function upsertPersonaVariant(avatarId, rawVariant) {
  const snap = getNativePersonasSnapshot();
  const key = normalizePersonaKey(avatarId || snap.activeAvatar);
  const meta = getPersonaMeta(key);

  // 在创建第一个专属版本前，确保通用原版已备份到 baseDescription
  if (meta.baseDescription === null) {
    meta.baseDescription = readRawNativeDescription(key, snap);
  }

  const normalized = normalizePersonaVariant({
    ...rawVariant,
    updatedAt: Date.now(),
  });

  const idx = meta.variants.findIndex((v) => v.id === normalized.id);
  if (idx >= 0) {
    meta.variants[idx] = normalized;
  } else {
    meta.variants.unshift(normalized);
  }

  // 若用户正在编辑当前正在生效的专属版，且属于激活人设，立刻刷新同步
  syncPersonaVariantsWithContext('upsert');
  saveSettings('persona-variant-upserted');
  return normalized;
}

/**
 * 快捷保存/更新当前激活人设针对「当前打开角色」的专属覆盖版本
 */
export function saveForCurrentCharacterVariant({
  description,
  charName = '',
  variantName = '',
  avatarId = '',
  overwriteExistingForChar = true,
}) {
  const targetChar = (charName || getCurrentCharacterName() || '').trim();
  if (!targetChar) {
    throw new Error('当前未打开任何角色卡，请先进入一个角色聊天或在版本管理中指定关联角色');
  }
  const snap = getNativePersonasSnapshot();
  const key = normalizePersonaKey(avatarId || snap.activeAvatar);
  const meta = getPersonaMeta(key);

  const existing = overwriteExistingForChar
    ? meta.variants.find((v) => v.boundCharacters.includes(targetChar))
    : null;

  const payload = existing
    ? {
        ...existing,
        name: variantName.trim() || existing.name,
        description,
        enabled: true,
      }
    : {
        name: variantName.trim() || `${targetChar} 专属版`,
        description,
        enabled: true,
        boundCharacters: [targetChar],
        skipCharPatches: true,
      };

  const saved = upsertPersonaVariant(key, payload);

  // 若当前聊天此前被强制锁在 __BASE__，自动解除强制原版以便新存的专属版立刻生效
  const chatKey = getCurrentChatCompositeKey();
  if (chatKey && getSettings().variantChatOverrides?.[chatKey]?.[key] === CHAT_OVERRIDE_FORCE_BASE) {
    setChatVariantOverride(key, '', chatKey);
  }

  syncPersonaVariantsWithContext('quick-save-char-variant');
  return { variant: saved, updatedExisting: Boolean(existing), charName: targetChar };
}

export function togglePersonaVariantEnabled(avatarId, variantId, forceState = undefined) {
  const snap = getNativePersonasSnapshot();
  const key = normalizePersonaKey(avatarId || snap.activeAvatar);
  const meta = getPersonaMeta(key);
  const found = meta.variants.find((v) => v.id === variantId);
  if (!found) return null;

  found.enabled = typeof forceState === 'boolean' ? forceState : !found.enabled;
  found.updatedAt = Date.now();
  syncPersonaVariantsWithContext('toggle-enabled');
  saveSettings('persona-variant-toggled');
  return found;
}

export function deletePersonaVariant(avatarId, variantId) {
  const snap = getNativePersonasSnapshot();
  const key = normalizePersonaKey(avatarId || snap.activeAvatar);
  const meta = getPersonaMeta(key);
  meta.variants = meta.variants.filter((v) => v.id !== variantId);

  // 清理可能引用了该 variantId 的聊天级覆盖记录
  const settings = getSettings();
  for (const [chatKey, perAvatar] of Object.entries(settings.variantChatOverrides || {})) {
    if (perAvatar?.[key] === variantId) {
      delete perAvatar[key];
      if (Object.keys(perAvatar).length === 0) {
        delete settings.variantChatOverrides[chatKey];
      }
    }
  }

  syncPersonaVariantsWithContext('delete');
  saveSettings('persona-variant-deleted');
}

/**
 * 将某个专属版本提升设为该人设新的「默认通用原版」
 */
export function promoteVariantToUniversalBase(avatarId, variantId) {
  const snap = getNativePersonasSnapshot();
  const key = normalizePersonaKey(avatarId || snap.activeAvatar);
  const meta = getPersonaMeta(key);
  const found = meta.variants.find((v) => v.id === variantId);
  if (!found) return false;

  meta.baseDescription = found.description;
  if (!meta.appliedVariantId) {
    writeRawNativeDescriptionSilently(key, found.description, snap);
  }
  saveSettings('promote-variant-to-base');
  return true;
}

function escapePromptHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function dismissCharacterEntryVariantPrompt() {
  if (typeof document === 'undefined') return;
  document.getElementById(ENTRY_PROMPT_DOM_ID)?.remove();
}

function showEnableVariantEntryPrompt({
  personaKey,
  personaName,
  charName,
  variant,
  isChatForcedBase = false,
}) {
  if (typeof document === 'undefined' || !variant) return;
  dismissCharacterEntryVariantPrompt();

  const card = document.createElement('div');
  card.id = ENTRY_PROMPT_DOM_ID;
  card.className = 'phub-entry-prompt-card';
  const uiCfg = getSettings().ui || {};
  card.dataset.perf = uiCfg.highPerfMode !== false ? '1' : '0';
  applyAdaptiveThemeVars(card, uiCfg);

  const reasonHint = isChatForcedBase
    ? '（当前聊天此前已临时锁定使用通用原版）'
    : '（当前处于暂停未启用状态）';

  card.innerHTML = `
    <div class="phub-entry-prompt-head">
      <div>
        <div class="phub-entry-prompt-title">检测到未启用的角色专属版本</div>
        <div class="phub-entry-prompt-body" style="margin-top:4px;">
          当前人设「<strong>${escapePromptHtml(personaName)}</strong>」下存有「<strong>${escapePromptHtml(charName)}</strong>」的专属版本「<strong>${escapePromptHtml(variant.name)}</strong>」${escapePromptHtml(reasonHint)}，是否立即启用？
        </div>
      </div>
      <button type="button" class="phub-entry-prompt-close" data-ep-act="dismiss" title="关闭提示并保持原版">
        <span class="fa-solid fa-xmark"></span>
      </button>
    </div>
    <div class="phub-entry-prompt-actions">
      <button type="button" class="phub-entry-prompt-btn" data-ep-act="dismiss">暂不启用</button>
      <button type="button" class="phub-entry-prompt-btn is-primary" data-ep-act="enable">
        <span class="fa-solid fa-check"></span> 立即启用专属版
      </button>
    </div>
  `;

  card.querySelectorAll('[data-ep-act="dismiss"]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismissCharacterEntryVariantPrompt();
    });
  });

  card.querySelector('[data-ep-act="enable"]')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!variant.enabled) {
      togglePersonaVariantEnabled(personaKey, variant.id, true);
    }
    if (getChatVariantOverrideValue(personaKey) === CHAT_OVERRIDE_FORCE_BASE) {
      setChatVariantOverride(personaKey, '');
    }
    syncPersonaVariantsWithContext('entry-prompt-enable');
    dismissCharacterEntryVariantPrompt();
    notify(
      'success',
      `已启用「${personaName}」的角色专属版本：${variant.name}`
    );
  });

  document.body.appendChild(card);
}

/**
 * 进入角色卡时的专属版本精准检测与提示：
 * 1. 严格仅检测【进卡时实际使用的当前 User 人设】（若在 User A 存了该卡专属版，但进卡时用的是无该卡专属版的 User B，则静默不提示）；
 * 2. 当前使用的 User 无该角色卡专属版本 ➜ 静默不提示；
 * 3. 当前使用的 User 有该角色卡专属版本且已启用 ➜ 轻提示“已启用专属版本”；
 * 4. 当前使用的 User 有该角色卡专属版本但未启用 ➜ 弹出非阻塞询问条提示“是否启用专属版本”。
 */
export function onCharacterOrChatEntryChanged() {
  const immediateChar = getCurrentCharacterName();
  if (immediateChar !== lastCheckedEntryChar) {
    dismissCharacterEntryVariantPrompt();
  }

  if (entryPromptTimer) {
    clearTimeout(entryPromptTimer);
    entryPromptTimer = null;
  }

  // 延迟 180ms 等待酒馆原生角色绑定人设 / 聊天锁定人设（如从 User A 自动切到 User B）彻底落定后再检查
  entryPromptTimer = setTimeout(() => {
    entryPromptTimer = null;
    const snap = getNativePersonasSnapshot();
    const vState = syncPersonaVariantsWithContext('chat-entry-settled');
    const charName = vState.charName;

    if (!charName) {
      lastCheckedEntryChar = '';
      lastCheckedEntryPersona = '';
      dismissCharacterEntryVariantPrompt();
      return;
    }

    // 同一张角色卡且当前使用的 User 未发生变化（如卡内新建对话或重刷同一对话）时不重复打扰
    if (charName === lastCheckedEntryChar && vState.personaKey === lastCheckedEntryPersona) {
      return;
    }

    lastCheckedEntryChar = charName;
    lastCheckedEntryPersona = vState.personaKey;

    const boundVariantsForThisUser = Array.isArray(vState.allBoundToCurrentChar)
      ? vState.allBoundToCurrentChar
      : [];

    // 情况 A：当前使用的 User 下已经生效了专属版本（角色关联命中或当前聊天锁定）
    if (vState.mode === 'variant' && vState.activeVariant) {
      dismissCharacterEntryVariantPrompt();
      notify(
        'success',
        `已启用专属版本「${vState.activeVariant.name}」（当前人设：${snap.activeName}）`
      );
      return;
    }

    // 情况 B：当前使用的 User 下没有任何关联当前角色卡的专属版本（即使其他未激活 User 存过）➜ 完全静默不提示
    if (boundVariantsForThisUser.length === 0) {
      dismissCharacterEntryVariantPrompt();
      return;
    }

    // 情况 C：当前使用的 User 下存在当前角色卡的专属版本，但处于未启用状态（已暂停或当前聊天被锁回原版）➜ 询问是否启用
    const candidateVariant = vState.pausedBoundVariant || boundVariantsForThisUser[0];
    if (candidateVariant) {
      showEnableVariantEntryPrompt({
        personaKey: vState.personaKey,
        personaName: snap.activeName,
        charName,
        variant: candidateVariant,
        isChatForcedBase: vState.reason === 'chat-forced-base',
      });
    }
  }, 180);
}

/**
 * 监听酒馆原生 #persona_description 手改输入与 #user_avatar_block 切换人设点击
 * 确保用户直接在酒馆原生框手改时自动分流保存，绝不串台丢稿
 */
export function initNativePersonaVariantWatchers() {
  if (nativeWatchersBound || typeof document === 'undefined') return;
  nativeWatchersBound = true;

  // 1. 监听原生 #persona_description 的手动编辑（事件委托兼容面板重绘，防抖写回减轻连续打字开销）
  const commitNativeTextareaValue = (newVal) => {
    const snap = getNativePersonasSnapshot();
    const key = normalizePersonaKey(snap.activeAvatar);
    const meta = getPersonaMeta(key);

    if (meta.appliedVariantId) {
      const activeVar = meta.variants.find((v) => v.id === meta.appliedVariantId);
      if (activeVar) {
        activeVar.description = newVal;
        activeVar.updatedAt = Date.now();
        saveSettings('native-textarea-variant-sync', { silent: true });
        return;
      }
    }

    if (meta.variants.length > 0) {
      meta.baseDescription = newVal;
      saveSettings('native-textarea-base-sync', { silent: true });
    }
  };

  const handleManualTextareaEdit = (e) => {
    if (isInternalSyncing) return;
    const target = e.target;
    if (!target || target.id !== 'persona_description') return;
    const newVal = target.value;

    clearTimeout(manualNativeEditTimer);
    if (e.type === 'change') {
      commitNativeTextareaValue(newVal);
    } else {
      manualNativeEditTimer = setTimeout(() => {
        commitNativeTextareaValue(newVal);
      }, 180);
    }
  };

  document.addEventListener('input', handleManualTextareaEdit, true);
  document.addEventListener('change', handleManualTextareaEdit, true);

  // 2. 监听用户在原生 #user_avatar_block 点击切换不同 User 人设卡片
  document.addEventListener(
    'click',
    (e) => {
      const card = e.target?.closest?.('#user_avatar_block .avatar-container');
      if (!card) return;
      // 延迟一个微任务等待酒馆原生 setUserAvatar 完成切换后再执行双保险箱归位与新激活人设专属匹配
      setTimeout(() => {
        syncPersonaVariantsWithContext('avatar-switched');
      }, 60);
    },
    true
  );

  // 初始化首次同步
  syncPersonaVariantsWithContext('init');
}
