/**
 * SillyTavern / TauriTavern 原生宿主环境适配层
 * 统一通过 window.SillyTavern.getContext() 及根路径动态导入与宿主通信，
 * 不依赖相对层级路径（兼容全局扩展目录与单用户 data 扩展目录），不依赖 Node 私有接口。
 */

import { PHUB_STATE_CHANGED_EVENT } from '../constants.js';

export function getSTContext() {
  try {
    return globalThis.SillyTavern?.getContext?.() ?? null;
  } catch {
    return null;
  }
}

export async function waitForSTContext(maxAttempts = 60, intervalMs = 250) {
  for (let i = 0; i < maxAttempts; i += 1) {
    const ctx = getSTContext();
    if (ctx && ctx.extensionSettings) {
      return ctx;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return getSTContext();
}

export function notify(type, message, title = 'User人设管家') {
  const toastr = globalThis.toastr;
  if (toastr && typeof toastr[type] === 'function') {
    toastr[type](message, title);
    return;
  }
  // 兜底轻量悬浮提示（兼容精简 WebView 环境）
  if (typeof document === 'undefined') return;
  const toast = document.createElement('div');
  toast.className = `phub-fallback-toast phub-toast-${type}`;
  toast.textContent = `[${title}] ${message}`;
  document.body.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('phub-toast-hide');
    setTimeout(() => toast.remove(), 260);
  }, 2800);
}

export function expandMacros(text) {
  if (!text || typeof text !== 'string') return '';
  const ctx = getSTContext();
  if (typeof ctx?.substituteParams === 'function') {
    try {
      return ctx.substituteParams(text);
    } catch {
      // fall through
    }
  }
  if (typeof globalThis.substitudeMacros === 'function') {
    try {
      return globalThis.substitudeMacros(text);
    } catch {
      // fall through
    }
  }
  if (typeof globalThis.substituteParams === 'function') {
    try {
      return globalThis.substituteParams(text);
    } catch {
      // fall through
    }
  }
  const userName = ctx?.name1 || 'User';
  const charName = ctx?.name2 || 'Character';
  return text.replace(/\{\{user\}\}/gi, userName).replace(/\{\{char\}\}/gi, charName);
}

/**
 * 获取当前选中的角色标识（无刷新实时读取）
 */
export function getCurrentCharacterName() {
  const ctx = getSTContext();
  if (!ctx) return '';
  if (ctx.groupId) {
    return `group:${ctx.groupId}`;
  }
  if (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '') {
    const ch = ctx.characters?.[Number(ctx.characterId)];
    if (ch?.name) return ch.name;
  }
  return typeof ctx.name2 === 'string' && ctx.name2.trim() ? ctx.name2.trim() : '';
}

export function getCurrentChatId() {
  const ctx = getSTContext();
  try {
    const id = ctx?.getCurrentChatId?.() ?? globalThis.SillyTavern?.getCurrentChatId?.();
    return typeof id === 'string' ? id.trim() : '';
  } catch {
    return '';
  }
}

export function getCurrentChatCompositeKey() {
  const charName = getCurrentCharacterName();
  const chatId = getCurrentChatId();
  if (!charName || !chatId) return '';
  return `${charName}::${chatId}`;
}

/**
 * 提取当前角色卡世界观摘要（用于 AI 一键生成角色专属微调补丁 & 生成器上下文参考）
 */
export function getCurrentCharacterCardSummary() {
  const ctx = getSTContext();
  if (!ctx) return null;
  if (ctx.characterId === undefined || ctx.characterId === null || ctx.characterId === '') {
    return null;
  }
  const ch = ctx.characters?.[Number(ctx.characterId)];
  if (!ch) return null;
  const altGreetings = Array.isArray(ch.data?.alternate_greetings)
    ? ch.data.alternate_greetings
    : Array.isArray(ch.alternate_greetings)
      ? ch.alternate_greetings
      : [];
  return {
    name: ch.name || ctx.name2 || '',
    avatar: ch.avatar || '',
    description: ch.description || ch.data?.description || '',
    personality: ch.personality || ch.data?.personality || '',
    scenario: ch.scenario || ch.data?.scenario || '',
    mesExample: ch.mes_example || ch.data?.mes_example || '',
    firstMessage: ch.first_mes || ch.data?.first_mes || '',
    alternateGreetings: altGreetings.filter((g) => typeof g === 'string' && g.trim()),
    creatorNotes: ch.data?.creator_notes || '',
    primaryWorldBook: ch.data?.extensions?.world || '',
  };
}

/**
 * 获取酒馆当前全部角色卡名称列表（供专属人设版本勾选关联角色，当前打开角色自动排在首位）
 */
export function listAllCharacterNames() {
  const ctx = getSTContext();
  const names = new Set();
  const current = getCurrentCharacterName();
  if (current) {
    names.add(current);
  }
  if (Array.isArray(ctx?.characters)) {
    for (const ch of ctx.characters) {
      const n = typeof ch?.name === 'string' ? ch.name.trim() : '';
      if (n) names.add(n);
    }
  }
  const rest = [...names].filter((n) => n !== current).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return current ? [current, ...rest] : rest;
}

/**
 * 获取当前角色卡的完整设定文本（用于生成/润色时作为参考源）
 */
export function getFullCharacterInfoText() {
  const ch = getCurrentCharacterCardSummary();
  if (!ch) return '';
  const blocks = [`[角色名称]: ${ch.name}`];
  if (ch.description) blocks.push(`[角色描述 Description]:\n${ch.description}`);
  if (ch.personality) blocks.push(`[性格特征 Personality]:\n${ch.personality}`);
  if (ch.scenario) blocks.push(`[场景背景 Scenario]:\n${ch.scenario}`);
  return blocks.join('\n\n');
}

/**
 * 获取当前角色卡的全部开场白列表（主开场白 #0 + 所有备选开场白 #1..#N），并自动匹配当前聊天第 0 层正在使用的 swipe
 */
export function getCharacterGreetingsList() {
  const ch = getCurrentCharacterCardSummary();
  if (!ch) return { list: [], activeSwipeIndex: -1 };

  const list = [];
  if (ch.firstMessage && ch.firstMessage.trim()) {
    list.push({
      index: 0,
      label: `开场白 #1 (主开场白 · ${ch.firstMessage.trim().length}字)`,
      content: ch.firstMessage.trim(),
    });
  }

  const rawAlts = (() => {
    const ctx = getSTContext();
    const rawCh =
      ctx?.characterId !== undefined && ctx?.characterId !== null && ctx?.characterId !== ''
        ? ctx?.characters?.[Number(ctx.characterId)]
        : null;
    return Array.isArray(rawCh?.data?.alternate_greetings)
      ? rawCh.data.alternate_greetings
      : Array.isArray(rawCh?.alternate_greetings)
        ? rawCh.alternate_greetings
        : [];
  })();

  rawAlts.forEach((txt, i) => {
    if (typeof txt === 'string' && txt.trim()) {
      list.push({
        index: i + 1,
        label: `开场白 #${i + 2} (备选 #${i + 1} · ${txt.trim().length}字)`,
        content: txt.trim(),
      });
    }
  });

  // 自动检测当前聊天第 0 层实际选中的开场白 swipe_id
  let activeSwipeIndex = list.length > 0 ? list[0].index : -1;
  const ctx = getSTContext();
  const firstChatMsg = Array.isArray(ctx?.chat) && ctx.chat.length > 0 ? ctx.chat[0] : null;
  if (firstChatMsg && !firstChatMsg.is_user && typeof firstChatMsg.swipe_id === 'number') {
    const matched = list.find((g) => g.index === firstChatMsg.swipe_id);
    if (matched) {
      activeSwipeIndex = matched.index;
    }
  }

  return { list, activeSwipeIndex };
}

/**
 * 读取当前聊天最近 N 条消息文本（供剧情推断/人设补全参考）
 */
export function getRecentChatHistoryText(limit = 15) {
  const ctx = getSTContext();
  if (!Array.isArray(ctx?.chat) || ctx.chat.length === 0) return '';
  const count = Math.max(1, Math.min(100, Number(limit) || 15));
  const slice = ctx.chat.filter((m) => m && !m.is_system && typeof m.mes === 'string').slice(-count);
  return slice
    .map((m) => {
      const speaker = m.is_user ? ctx.name1 || 'User' : m.name || ctx.name2 || 'Char';
      const clean = m.mes.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      return `${speaker}: ${clean}`;
    })
    .join('\n\n');
}

let cachedPersonasMod = null;
let cachedScriptMod = null;
let cachedPopupMod = null;
const avatarCacheBustMap = new Map();

let cachedPersonasSnapshot = null;
let cachedPersonasSnapshotAt = 0;
const SNAPSHOT_CACHE_TTL_MS = 40;

export function invalidatePersonasSnapshotCache() {
  cachedPersonasSnapshot = null;
  cachedPersonasSnapshotAt = 0;
}

async function loadNativePersonasModule() {
  if (cachedPersonasMod) return cachedPersonasMod;
  try {
    cachedPersonasMod = await import('/scripts/personas.js');
    return cachedPersonasMod;
  } catch {
    return null;
  }
}

async function loadNativeScriptModule() {
  if (cachedScriptMod) return cachedScriptMod;
  try {
    cachedScriptMod = await import('/script.js');
    return cachedScriptMod;
  } catch {
    return null;
  }
}

async function loadNativePopupModule() {
  if (cachedPopupMod) return cachedPopupMod;
  try {
    cachedPopupMod = await import('/scripts/popup.js');
    return cachedPopupMod;
  } catch {
    return null;
  }
}

function buildMultipartHeaders(ctx) {
  const getHeaders = ctx?.getRequestHeaders || globalThis.getRequestHeaders;
  const raw = typeof getHeaders === 'function' ? getHeaders() : {};
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (k.toLowerCase() === 'content-type') continue;
    out[k] = v;
  }
  return out;
}

/**
 * 读取酒馆原生 Persona 列表与当前激活状态
 * SillyTavern 原生数据结构：
 * - powerUserSettings.personas: { [avatarFile]: personaDisplayName }
 * - powerUserSettings.persona_descriptions: { [avatarFile]: { description, position, depth, role, lorebook, title, connections } }
 * - powerUserSettings.default_persona: avatarFile
 * - chatMetadata.persona: 当前聊天绑定的 avatarFile
 */
export function getNativePersonasSnapshot(forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedPersonasSnapshot &&
    now - cachedPersonasSnapshotAt < SNAPSHOT_CACHE_TTL_MS
  ) {
    return cachedPersonasSnapshot;
  }
  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user || {};
  const personasMap = pu.personas && typeof pu.personas === 'object' ? pu.personas : {};
  const descMap =
    pu.persona_descriptions && typeof pu.persona_descriptions === 'object'
      ? pu.persona_descriptions
      : {};

  // 当前激活的 user_avatar
  let activeAvatar = '';
  const selectedDom =
    typeof document !== 'undefined'
      ? document.querySelector('#user_avatar_block .avatar-container.selected')
      : null;
  if (selectedDom?.getAttribute('data-avatar-id')) {
    activeAvatar = selectedDom.getAttribute('data-avatar-id') || '';
  } else if (typeof globalThis.user_avatar === 'string' && globalThis.user_avatar) {
    activeAvatar = globalThis.user_avatar;
  } else if (ctx?.chatMetadata?.persona) {
    activeAvatar = ctx.chatMetadata.persona;
  } else if (pu.default_persona) {
    activeAvatar = pu.default_persona;
  }

  const chatLockedAvatar = ctx?.chatMetadata?.persona || '';
  let defaultAvatar = pu.default_persona || '';
  const domDefaultSet = new Set();
  if (typeof document !== 'undefined') {
    document.querySelectorAll('#user_avatar_block .avatar-container').forEach((card) => {
      const aid = card.getAttribute('data-avatar-id') || '';
      if (!aid) return;
      if (
        card.classList.contains('default_persona') ||
        Boolean(card.querySelector('.default_persona'))
      ) {
        domDefaultSet.add(aid);
        if (!defaultAvatar) defaultAvatar = aid;
      }
    });
  }

  // 角色/群聊绑定的 persona 检测（兼容单角色 avatar 与 groupId）
  const currentChar = getCurrentCharacterCardSummary();
  const currentCharAvatar = currentChar?.avatar || '';
  const currentGroupId = ctx?.groupId ? String(ctx.groupId) : '';

  const items = Object.keys(personasMap).map((avatarId) => {
    const name = personasMap[avatarId] || avatarId;
    const detail = descMap[avatarId] || {};
    const connections = Array.isArray(detail.connections) ? detail.connections : [];
    const boundToCurrentChar = currentGroupId
      ? connections.some(
          (c) =>
            (c?.type === 'group' && String(c?.id) === currentGroupId) ||
            String(c?.id || c) === currentGroupId
        )
      : !!currentCharAvatar &&
        connections.some((c) => c?.id === currentCharAvatar || c === currentCharAvatar);

    const baseThumb =
      typeof ctx?.getThumbnailUrl === 'function'
        ? ctx.getThumbnailUrl('persona', avatarId)
        : `User Avatars/${encodeURIComponent(avatarId)}`;
    const bust = avatarCacheBustMap.get(avatarId);
    const thumbnailUrl = bust
      ? `${baseThumb}${baseThumb.includes('?') ? '&' : '?'}phub_t=${bust}`
      : baseThumb;

    return {
      avatarId,
      name,
      title: typeof detail.title === 'string' ? detail.title : '',
      description: typeof detail.description === 'string' ? detail.description : '',
      lorebook: typeof detail.lorebook === 'string' ? detail.lorebook : '',
      position: Number.isFinite(Number(detail.position)) ? Number(detail.position) : 0,
      depth: Number.isFinite(Number(detail.depth)) ? Number(detail.depth) : 4,
      role: Number.isFinite(Number(detail.role)) ? Number(detail.role) : 0,
      isActive: avatarId === activeAvatar,
      isDefault: (Boolean(defaultAvatar) && avatarId === defaultAvatar) || domDefaultSet.has(avatarId),
      isChatLocked: avatarId === chatLockedAvatar,
      isBoundToCurrentChar: boundToCurrentChar,
      connectionsCount: connections.length,
      connections,
      thumbnailUrl,
    };
  });

  // 若酒馆尚未建立多套 personas 字典，也兜底读取当前输入框的 #persona_description
  const domTextarea =
    typeof document !== 'undefined' ? document.querySelector('#persona_description') : null;
  const activeDescription =
    (domTextarea && typeof domTextarea.value === 'string' ? domTextarea.value : null) ??
    pu.persona_description ??
    (activeAvatar && descMap[activeAvatar]?.description) ??
    '';

  const tokenSpan =
    typeof document !== 'undefined'
      ? document.getElementById('persona_description_token_count')
      : null;
  const activeTokenCount = tokenSpan ? Number(tokenSpan.textContent) || 0 : 0;

  const snapshotResult = {
    activeAvatar,
    activeName: (activeAvatar && personasMap[activeAvatar]) || ctx?.name1 || 'User',
    activeDescription,
    activeTokenCount,
    defaultAvatar,
    chatLockedAvatar,
    hasActiveChat: Boolean(getCurrentChatId() || currentCharAvatar || currentGroupId),
    hasActiveCharOrGroup: Boolean(currentCharAvatar || currentGroupId),
    items,
  };
  cachedPersonasSnapshot = snapshotResult;
  cachedPersonasSnapshotAt = now;
  return snapshotResult;
}

export function bumpAvatarThumbnailCache(avatarId = '') {
  const target = avatarId || getNativePersonasSnapshot().activeAvatar;
  if (target) {
    avatarCacheBustMap.set(target, Date.now());
    invalidatePersonasSnapshotCache();
  }
}

/**
 * 切换酒馆当前激活的原生 User Persona（优先触发原生头像卡片点击，确保酒馆内部同步完整）
 */
export async function selectNativePersona(avatarId) {
  if (!avatarId || typeof document === 'undefined') return false;
  invalidatePersonasSnapshotCache();
  const card = document.querySelector(
    `#user_avatar_block .avatar-container[data-avatar-id="${CSS.escape(avatarId)}"]`
  );
  if (card) {
    card.click();
    invalidatePersonasSnapshotCache();
    return true;
  }
  const personasModule = await loadNativePersonasModule();
  if (typeof personasModule?.setUserAvatar === 'function') {
    await personasModule.setUserAvatar(avatarId);
    invalidatePersonasSnapshotCache();
    return true;
  }
  return false;
}

/**
 * 将文本写回当前激活的 User Persona 描述框并触发酒馆原生保存
 */
export function writeActivePersonaDescription(
  newDescription,
  targetAvatarId = '',
  options = {}
) {
  const { dispatchDomEvents = true, save = true } = options || {};
  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user;
  const snapshot = getNativePersonasSnapshot();
  const avatarId = targetAvatarId || snapshot.activeAvatar;

  if (pu) {
    if (!avatarId || avatarId === snapshot.activeAvatar) {
      pu.persona_description = newDescription;
    }
    if (avatarId) {
      pu.persona_descriptions = pu.persona_descriptions || {};
      pu.persona_descriptions[avatarId] = pu.persona_descriptions[avatarId] || {};
      pu.persona_descriptions[avatarId].description = newDescription;
    }
  }

  if (typeof document !== 'undefined' && (!avatarId || avatarId === snapshot.activeAvatar)) {
    const textarea = document.querySelector('#persona_description');
    if (textarea) {
      textarea.value = newDescription;
      if (dispatchDomEvents) {
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  }

  invalidatePersonasSnapshotCache();
  if (save) {
    ctx?.saveSettingsDebounced?.();
  }
  return true;
}

/**
 * 三大原生锁定/绑定开关：
 * - scope = 'chat' (锁定当前聊天)
 * - scope = 'character' (锁定当前角色/群聊)
 * - scope = 'default' (设为全局默认人设)
 */
export async function toggleNativePersonaLock(scope, targetAvatarId = '') {
  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user;
  const snap = getNativePersonasSnapshot();
  const avatarId = targetAvatarId || snap.activeAvatar;
  if (!avatarId) {
    throw new Error('未找到目标 User 人设');
  }

  // 确保酒馆当前选中的就是该 avatarId，以便酒馆原生 lockPersona / unlockPersona 精准作用在该人设上
  if (snap.activeAvatar !== avatarId) {
    await selectNativePersona(avatarId);
    await new Promise((r) => setTimeout(r, 50));
  }

  const freshSnap = getNativePersonasSnapshot(true);
  const item = freshSnap.items.find((x) => x.avatarId === avatarId);
  const personasMod = await loadNativePersonasModule();
  invalidatePersonasSnapshotCache();

  if (scope === 'default') {
    const nextLocked = freshSnap.defaultAvatar !== avatarId;
    if (typeof personasMod?.setPersonaLockState === 'function') {
      await personasMod.setPersonaLockState(nextLocked, 'default');
      return { locked: nextLocked };
    }
    const domBtn = document.getElementById('lock_persona_default');
    if (domBtn) {
      domBtn.click();
      return { locked: nextLocked };
    }
    if (pu) {
      pu.default_persona = nextLocked ? avatarId : '';
      ctx?.saveSettingsDebounced?.();
    }
    return { locked: nextLocked };
  }

  if (scope === 'chat') {
    if (!freshSnap.hasActiveChat) {
      throw new Error('当前未打开任何聊天存档，请先进入一个聊天再锁定聊天');
    }
    const nextLocked = freshSnap.chatLockedAvatar !== avatarId;
    if (typeof personasMod?.setPersonaLockState === 'function') {
      await personasMod.setPersonaLockState(nextLocked, 'chat');
      return { locked: nextLocked };
    }
    const domBtn = document.getElementById('lock_user_name');
    if (domBtn) {
      domBtn.click();
      return { locked: nextLocked };
    }
    if (ctx?.chatMetadata) {
      if (nextLocked) ctx.chatMetadata.persona = avatarId;
      else delete ctx.chatMetadata.persona;
      await (ctx.saveMetadata?.() || ctx.saveSettingsDebounced?.());
    }
    return { locked: nextLocked };
  }

  if (scope === 'character') {
    if (!freshSnap.hasActiveCharOrGroup) {
      throw new Error('当前未打开任何角色卡或群聊，请先进入一个角色卡再锁定角色');
    }
    const currentlyBound = Boolean(item?.isBoundToCurrentChar);
    const nextLocked = !currentlyBound;
    if (typeof personasMod?.setPersonaLockState === 'function') {
      await personasMod.setPersonaLockState(nextLocked, 'character');
      return { locked: nextLocked };
    }
    const domBtn = document.getElementById('lock_persona_to_char');
    if (domBtn) {
      domBtn.click();
      return { locked: nextLocked };
    }
    if (pu) {
      pu.persona_descriptions = pu.persona_descriptions || {};
      const descObj = (pu.persona_descriptions[avatarId] =
        pu.persona_descriptions[avatarId] || {});
      const conns = Array.isArray(descObj.connections) ? [...descObj.connections] : [];
      const curChar = getCurrentCharacterCardSummary();
      const targetConn = ctx?.groupId
        ? { type: 'group', id: String(ctx.groupId) }
        : { type: 'character', id: curChar?.avatar || '' };
      if (targetConn.id) {
        const filtered = conns.filter(
          (c) => !(String(c?.id || c) === targetConn.id)
        );
        if (nextLocked) filtered.push(targetConn);
        descObj.connections = filtered;
        ctx?.saveSettingsDebounced?.();
      }
    }
    return { locked: nextLocked };
  }

  throw new Error(`未知的锁定类型: ${scope}`);
}

/**
 * 原生重命名指定 User 人设（无原生弹窗阻塞，同步更新 power_user.personas、当前激活 name1、#your_name 与原生列表 DOM）
 */
export async function renameNativePersona(avatarId, newDisplayName) {
  const cleanName = String(newDisplayName || '').trim();
  if (!cleanName) {
    throw new Error('人设名称不能为空');
  }
  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user;
  if (!pu || !pu.personas || !(avatarId in pu.personas)) {
    throw new Error('未在酒馆原生人设列表中找到该人设');
  }

  pu.personas[avatarId] = cleanName;

  const snap = getNativePersonasSnapshot();
  if (snap.activeAvatar === avatarId) {
    const scriptMod = await loadNativeScriptModule();
    if (typeof scriptMod?.setUserName === 'function') {
      try {
        scriptMod.setUserName(cleanName);
      } catch {
        // fallback below
      }
    }
    if (ctx) ctx.name1 = cleanName;
    const yourNameEl =
      typeof document !== 'undefined' ? document.getElementById('your_name') : null;
    if (yourNameEl) yourNameEl.textContent = cleanName;
  }

  if (typeof document !== 'undefined') {
    const card = document.querySelector(
      `#user_avatar_block .avatar-container[data-avatar-id="${CSS.escape(avatarId)}"]`
    );
    const nameEl = card?.querySelector('.ch_name');
    if (nameEl) nameEl.textContent = cleanName;
  }

  const personasMod = await loadNativePersonasModule();
  if (typeof personasMod?.getUserAvatars === 'function') {
    try {
      await personasMod.getUserAvatars(true, avatarId);
    } catch {
      // ignore
    }
  }

  invalidatePersonasSnapshotCache();
  ctx?.saveSettingsDebounced?.();
  return cleanName;
}

/**
 * 更新原生人设附加属性（备注 title、绑定世界书 lorebook、注入位置 position、深度 depth、角色 role）
 */
export function updateNativePersonaDescriptor(avatarId, patch = {}) {
  if (!avatarId) return false;
  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user;
  if (!pu) return false;

  pu.persona_descriptions = pu.persona_descriptions || {};
  const descObj = (pu.persona_descriptions[avatarId] = pu.persona_descriptions[avatarId] || {
    description: '',
    position: 0,
    depth: 4,
    role: 0,
    lorebook: '',
    title: '',
  });

  if (patch.title !== undefined) descObj.title = String(patch.title || '');
  if (patch.lorebook !== undefined) descObj.lorebook = String(patch.lorebook || '');
  if (patch.position !== undefined) descObj.position = Number(patch.position);
  if (patch.depth !== undefined) descObj.depth = Math.max(0, Number(patch.depth) || 0);
  if (patch.role !== undefined) descObj.role = Number(patch.role) || 0;

  const snap = getNativePersonasSnapshot();
  if (snap.activeAvatar === avatarId && typeof document !== 'undefined') {
    if (patch.lorebook !== undefined) {
      pu.persona_description_lorebook = descObj.lorebook;
    }
    if (patch.position !== undefined) {
      pu.persona_description_position = descObj.position;
      const posSel = document.getElementById('persona_description_position');
      if (posSel) {
        posSel.value = String(descObj.position);
        posSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    if (patch.depth !== undefined) {
      pu.persona_description_depth = descObj.depth;
      const depthIn = document.getElementById('persona_depth_value');
      if (depthIn) {
        depthIn.value = String(descObj.depth);
        depthIn.dispatchEvent(new Event('input', { bubbles: true }));
        depthIn.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    if (patch.role !== undefined) {
      pu.persona_description_role = descObj.role;
      const roleSel = document.getElementById('persona_depth_role');
      if (roleSel) {
        roleSel.value = String(descObj.role);
        roleSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  }

  invalidatePersonasSnapshotCache();
  ctx?.saveSettingsDebounced?.();
  return true;
}

/**
 * 新建或复制一份原生 Persona 条目（优先通过 /api/avatars/upload 写入真实独立头像文件，保证酒馆原生 100% 识别且可独立换头像）
 */
export async function createOrDuplicateNativePersona(
  displayName,
  descriptionText,
  options = {}
) {
  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user;
  if (!pu) {
    throw new Error('无法访问酒馆 powerUserSettings，请确认酒馆已加载完成');
  }

  const cleanName = String(displayName || '').trim() || '新建人设';
  const sourceAvatarId = String(options.sourceAvatarId || '').trim();
  const titleText = String(options.title || '').trim();
  const lorebookText = String(options.lorebook || '').trim();
  const slug = cleanName.replace(/[^a-zA-Z0-9]+/g, '').slice(0, 24) || 'persona';
  let newAvatarId = `${Date.now()}_${slug}.png`;
  while (pu.personas?.[newAvatarId]) {
    newAvatarId = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${slug}.png`;
  }

  const personasMod = await loadNativePersonasModule();

  // 尝试拉取源头像或默认头像并上传为真实新头像文件
  if (typeof fetch === 'function' && typeof FormData === 'function') {
    try {
      let imgResp = null;
      if (sourceAvatarId) {
        const snap = getNativePersonasSnapshot();
        const srcItem = snap.items.find((x) => x.avatarId === sourceAvatarId);
        const srcUrl =
          srcItem?.thumbnailUrl || `User Avatars/${encodeURIComponent(sourceAvatarId)}`;
        imgResp = await fetch(srcUrl, { cache: 'no-cache' }).catch(() => null);
      }
      if (!imgResp || !imgResp.ok) {
        imgResp = await fetch('/img/user-default.png', { cache: 'no-cache' }).catch(() => null);
      }
      if (imgResp && imgResp.ok) {
        const blob = await imgResp.blob();
        const fileObj =
          typeof File === 'function'
            ? new File([blob], newAvatarId, { type: blob.type || 'image/png' })
            : blob;
        const formData = new FormData();
        formData.append('avatar', fileObj, newAvatarId);
        formData.append('overwrite_name', newAvatarId);
        const upResp = await fetch('/api/avatars/upload', {
          method: 'POST',
          headers: buildMultipartHeaders(ctx),
          body: formData,
        }).catch(() => null);

        if (upResp && upResp.ok) {
          if (typeof personasMod?.initPersona === 'function') {
            await personasMod.initPersona(newAvatarId, cleanName, descriptionText || '', titleText);
          } else {
            pu.personas = pu.personas || {};
            pu.persona_descriptions = pu.persona_descriptions || {};
            pu.personas[newAvatarId] = cleanName;
            pu.persona_descriptions[newAvatarId] = {
              description: descriptionText || '',
              title: titleText,
              lorebook: lorebookText,
              position: 0,
              depth: 4,
              role: 0,
            };
          }
          if (lorebookText && pu.persona_descriptions?.[newAvatarId]) {
            pu.persona_descriptions[newAvatarId].lorebook = lorebookText;
          }
          if (typeof personasMod?.getUserAvatars === 'function') {
            await personasMod.getUserAvatars(true, newAvatarId);
          }
          ctx?.saveSettingsDebounced?.();
          return newAvatarId;
        }
      }
    } catch {
      // fall through to pure dictionary / initPersona fallback
    }
  }

  if (typeof personasMod?.initPersona === 'function') {
    try {
      await personasMod.initPersona(newAvatarId, cleanName, descriptionText || '', titleText);
      if (lorebookText && pu.persona_descriptions?.[newAvatarId]) {
        pu.persona_descriptions[newAvatarId].lorebook = lorebookText;
      }
      ctx?.saveSettingsDebounced?.();
      return newAvatarId;
    } catch {
      // fall through
    }
  }

  const snapshot = getNativePersonasSnapshot();
  pu.personas = pu.personas || {};
  pu.persona_descriptions = pu.persona_descriptions || {};
  pu.personas[newAvatarId] = cleanName;
  pu.persona_descriptions[newAvatarId] = {
    description: descriptionText || '',
    title: titleText,
    lorebook: lorebookText,
  };
  if (!snapshot.activeAvatar) {
    writeActivePersonaDescription(descriptionText || '', newAvatarId);
  }
  invalidatePersonasSnapshotCache();
  ctx?.saveSettingsDebounced?.();
  return newAvatarId;
}

/**
 * 彻底删除指定原生 User 人设及其服务器头像文件（自动解绑默认/聊天锁定并平滑切至备选人设）
 */
export async function deleteNativePersona(avatarId) {
  const target = String(avatarId || '').trim();
  if (!target) throw new Error('未指定要删除的人设');

  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user;
  if (!pu || !pu.personas) {
    throw new Error('酒馆原生人设数据尚未就绪');
  }

  const allKeys = Object.keys(pu.personas);
  if (allKeys.length <= 1 && allKeys[0] === target) {
    throw new Error('至少需要保留 1 个 User 人设，无法删除最后一个剩余人设');
  }

  const wasActive = getNativePersonasSnapshot().activeAvatar === target;

  // 1. 请求酒馆后端删除头像图片文件（若图片本已丢失返回 404 也视为可继续清理残留记录）
  if (typeof fetch === 'function') {
    try {
      const getHeaders = ctx?.getRequestHeaders || globalThis.getRequestHeaders;
      const rawHeaders = typeof getHeaders === 'function' ? getHeaders() : {};
      const resp = await fetch('/api/avatars/delete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(rawHeaders && typeof rawHeaders === 'object' ? rawHeaders : {}),
        },
        body: JSON.stringify({ avatar: target }),
      });
      if (!resp.ok && resp.status !== 404) {
        throw new Error(`删除头像文件失败 (HTTP ${resp.status})`);
      }
    } catch (err) {
      // 若网络异常或特殊客户端不支持该路由，仅在明确 HTTP 失败时抛错
      if (err instanceof Error && err.message.startsWith('删除头像文件失败')) {
        throw err;
      }
    }
  }

  // 2. 清理酒馆字典记录与默认/聊天引用
  delete pu.personas[target];
  if (pu.persona_descriptions) {
    delete pu.persona_descriptions[target];
  }
  if (pu.default_persona === target) {
    pu.default_persona = '';
  }
  if (ctx?.chatMetadata?.persona === target) {
    delete ctx.chatMetadata.persona;
    await (ctx.saveMetadata?.() || Promise.resolve());
  }

  const personasMod = await loadNativePersonasModule();

  // 3. 若删除的是当前正在使用的人设，平滑切换到默认人设或列表第一项
  const remaining = Object.keys(pu.personas);
  const nextAvatar =
    (pu.default_persona && pu.personas[pu.default_persona] ? pu.default_persona : '') ||
    remaining[0] ||
    '';

  if (typeof personasMod?.getUserAvatars === 'function') {
    try {
      await personasMod.getUserAvatars(true, nextAvatar);
    } catch {
      // ignore
    }
  }

  if (wasActive && nextAvatar) {
    await selectNativePersona(nextAvatar);
  }

  invalidatePersonasSnapshotCache();
  ctx?.saveSettingsDebounced?.();
  return { deletedId: target, nextAvatar };
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('读取所选图片文件失败'));
    reader.readAsDataURL(file);
  });
}

function dataUrlToBlob(dataUrl, fallbackMime = 'image/png') {
  const str = String(dataUrl || '');
  const commaIdx = str.indexOf(',');
  if (!str.startsWith('data:') || commaIdx < 0) return null;
  const header = str.slice(5, commaIdx);
  const mime = header.split(';')[0] || fallbackMime;
  const b64 = str.slice(commaIdx + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function cropDataUrlWithRect(rawDataUrl, rect) {
  return new Promise((resolve) => {
    if (
      typeof document === 'undefined' ||
      !rect ||
      !Number.isFinite(Number(rect.width)) ||
      !Number.isFinite(Number(rect.height)) ||
      Number(rect.width) <= 0 ||
      Number(rect.height) <= 0
    ) {
      resolve(rawDataUrl);
      return;
    }
    const img = new Image();
    img.onload = () => {
      try {
        const sx = Math.max(0, Math.round(Number(rect.x) || 0));
        const sy = Math.max(0, Math.round(Number(rect.y) || 0));
        const sw = Math.min(img.naturalWidth - sx, Math.round(Number(rect.width)));
        const sh = Math.min(img.naturalHeight - sy, Math.round(Number(rect.height)));
        if (sw <= 0 || sh <= 0) {
          resolve(rawDataUrl);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        const c2d = canvas.getContext('2d');
        if (!c2d) {
          resolve(rawDataUrl);
          return;
        }
        c2d.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        resolve(canvas.toDataURL('image/png'));
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

/**
 * 显式调用酒馆原生 POPUP_TYPE.CROP 图片裁剪框：
 * 即使宿主开启了 `power_user.never_resize_avatars`（从不调整头像大小），也确保换头像/上传头像先弹出裁剪框；
 * 兼容不同版本酒馆返回 DataURL / Blob / 确认态 + dlg.cropData 坐标矩形，取消则返回 null（绝不覆盖原头像）。
 */
async function openNativeCropPopup(rawDataUrl) {
  const ctx = getSTContext();
  const popupMod = await loadNativePopupModule();
  const PopupCls = ctx?.Popup || popupMod?.Popup;
  const POPUP_TYPE = ctx?.POPUP_TYPE || popupMod?.POPUP_TYPE;
  const callGenericPopup =
    ctx?.callGenericPopup || popupMod?.callGenericPopup || globalThis.callPopup;
  const cropType = POPUP_TYPE?.CROP;

  if (typeof PopupCls === 'function' && cropType !== undefined) {
    const dlg = new PopupCls('请调整头像裁剪范围', cropType, '', { cropImage: rawDataUrl });
    const res = await dlg.show();
    if (!res) return null;
    if (typeof res === 'string' && res.startsWith('data:')) return res;
    if (res instanceof Blob) return res;
    const candidate = dlg.cropData || dlg.value;
    if (typeof candidate === 'string' && candidate.startsWith('data:')) return candidate;
    if (candidate && typeof candidate === 'object' && Number(candidate.width) > 0) {
      return await cropDataUrlWithRect(rawDataUrl, candidate);
    }
    if (typeof res === 'string' && res.length > 0) return res;
    return rawDataUrl;
  }
  if (typeof callGenericPopup === 'function' && cropType !== undefined) {
    const res = await callGenericPopup('请调整头像裁剪范围', cropType, '', {
      cropImage: rawDataUrl,
    });
    if (!res) return null;
    if (typeof res === 'string' && res.length > 0) return res;
    if (res instanceof Blob) return res;
    if (res && typeof res === 'object' && Number(res.width) > 0) {
      return await cropDataUrlWithRect(rawDataUrl, res);
    }
    return rawDataUrl;
  }
  return undefined;
}

async function promptNativeInputPopup(titleText, defaultValue = '') {
  const ctx = getSTContext();
  const popupMod = await loadNativePopupModule();
  const PopupCls = ctx?.Popup || popupMod?.Popup;
  const POPUP_TYPE = ctx?.POPUP_TYPE || popupMod?.POPUP_TYPE;
  const callGenericPopup =
    ctx?.callGenericPopup || popupMod?.callGenericPopup || globalThis.callPopup;
  const inputType = POPUP_TYPE?.INPUT;

  if (typeof PopupCls === 'function' && inputType !== undefined) {
    const dlg = new PopupCls(titleText, inputType, defaultValue);
    const res = await dlg.show();
    return typeof res === 'string' ? res.trim() : null;
  }
  if (typeof callGenericPopup === 'function' && inputType !== undefined) {
    const res = await callGenericPopup(titleText, inputType, defaultValue);
    return typeof res === 'string' ? res.trim() : null;
  }
  return defaultValue;
}

function getOrCreateCroppedAvatarPicker() {
  if (typeof document === 'undefined') return null;
  let picker = document.getElementById('phub-crop-avatar-picker');
  if (!picker) {
    picker = document.createElement('input');
    picker.type = 'file';
    picker.id = 'phub-crop-avatar-picker';
    picker.accept = 'image/*';
    picker.style.display = 'none';
    document.body.appendChild(picker);
  }
  return picker;
}

function refreshNativeDomAvatarCache(avatarId) {
  if (typeof document === 'undefined' || !avatarId) return;
  const ts = Date.now();
  avatarCacheBustMap.set(avatarId, ts);
  invalidatePersonasSnapshotCache();
  const enc = encodeURIComponent(avatarId);
  document
    .querySelectorAll('#user_avatar_block img, #chat .mes[is_user="true"] .avatar img')
    .forEach((img) => {
      const src = img.getAttribute('src') || '';
      if (src.includes(avatarId) || src.includes(enc)) {
        const clean = src.replace(/([?&])(phub_t|t)=\d+(&?)/g, (_, p1, _k, p3) =>
          p3 ? p1 : ''
        );
        img.setAttribute('src', `${clean}${clean.includes('?') ? '&' : '?'}t=${ts}`);
      }
    });
}

/**
 * 调用酒馆原生图片裁剪框上传新头像并创建新人设（不受 never_resize_avatars 跳过裁剪影响）
 */
export function triggerNativeAvatarUploadNew() {
  if (typeof document === 'undefined') return false;
  const picker = getOrCreateCroppedAvatarPicker();
  if (!picker || typeof fetch !== 'function' || typeof FormData !== 'function') {
    const overwriteIn = document.getElementById('avatar_upload_overwrite');
    if (overwriteIn) overwriteIn.value = '';
    const uploadTile = document.querySelector('#user_avatar_block .avatar_upload');
    if (uploadTile) {
      uploadTile.click();
      return true;
    }
    const fileIn = document.getElementById('avatar_upload_file');
    if (fileIn) {
      fileIn.click();
      return true;
    }
    return false;
  }

  picker.value = '';
  picker.onchange = async () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file) return;
    try {
      const rawDataUrl = await readFileAsDataUrl(file);
      if (!rawDataUrl) return;

      const croppedDataUrl = await openNativeCropPopup(rawDataUrl);
      if (croppedDataUrl === null) {
        // 用户在裁剪框点击了取消
        return;
      }

      const defaultName = (file.name || 'User').replace(/\.[^.]+$/, '').trim() || 'User';
      const enteredName = await promptNativeInputPopup('请输入新人设名称', defaultName);
      if (enteredName === null) return;
      const finalName = enteredName || defaultName;

      const ctx = getSTContext();
      const pu = ctx?.powerUserSettings || globalThis.power_user || {};
      const slug =
        finalName
          .replace(/[^a-zA-Z0-9_-]/g, '')
          .toLowerCase()
          .slice(0, 16) || 'persona';
      let newAvatarId = `${Date.now()}_${slug}.png`;
      while (pu.personas?.[newAvatarId]) {
        newAvatarId = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${slug}.png`;
      }

      const uploadBlob =
        croppedDataUrl instanceof Blob
          ? croppedDataUrl
          : typeof croppedDataUrl === 'string' && croppedDataUrl.startsWith('data:')
            ? dataUrlToBlob(croppedDataUrl, file.type || 'image/png') || file
            : file;
      const fileObj =
        typeof File === 'function'
          ? new File([uploadBlob], newAvatarId, { type: uploadBlob.type || 'image/png' })
          : uploadBlob;

      const formData = new FormData();
      formData.append('avatar', fileObj, newAvatarId);
      formData.append('overwrite_name', newAvatarId);

      const upResp = await fetch('/api/avatars/upload', {
        method: 'POST',
        headers: buildMultipartHeaders(ctx),
        body: formData,
      });
      if (!upResp.ok) {
        throw new Error(`头像上传失败 (HTTP ${upResp.status})`);
      }

      const personasMod = await loadNativePersonasModule();
      if (typeof personasMod?.initPersona === 'function') {
        await personasMod.initPersona(newAvatarId, finalName, '', '');
      } else {
        pu.personas = pu.personas || {};
        pu.persona_descriptions = pu.persona_descriptions || {};
        pu.personas[newAvatarId] = finalName;
        pu.persona_descriptions[newAvatarId] = {
          description: '',
          title: '',
          lorebook: '',
          position: 0,
          depth: 4,
          role: 0,
        };
      }
      if (typeof personasMod?.getUserAvatars === 'function') {
        await personasMod.getUserAvatars(true, newAvatarId);
      }
      await selectNativePersona(newAvatarId);
      refreshNativeDomAvatarCache(newAvatarId);
      ctx?.saveSettingsDebounced?.();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(PHUB_STATE_CHANGED_EVENT, {
            detail: { reason: 'avatar-uploaded-new', avatarId: newAvatarId },
          })
        );
      }
      notify('success', `已裁剪上传并创建人设「${finalName}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  picker.click();
  return true;
}

/**
 * 更换指定人设头像：同步拉起文件选择，选图后强制先弹出酒馆原生 POPUP_TYPE.CROP 裁剪框，
 * 确认裁剪后才覆盖上传并即时刷新所有缩略图缓存（不受 never_resize_avatars 跳过裁剪影响）。
 */
export function triggerNativeAvatarChange(avatarId = '') {
  if (typeof document === 'undefined') return false;
  const snap = getNativePersonasSnapshot();
  const target = avatarId || snap.activeAvatar;
  if (!target) return false;

  const picker = getOrCreateCroppedAvatarPicker();
  if (!picker || typeof fetch !== 'function' || typeof FormData !== 'function') {
    const overwriteIn = document.getElementById('avatar_upload_overwrite');
    const fileIn = document.getElementById('avatar_upload_file');
    if (overwriteIn && fileIn) {
      overwriteIn.value = target;
      fileIn.click();
      return true;
    }
    return false;
  }

  picker.value = '';
  picker.onchange = async () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file) return;
    try {
      const rawDataUrl = await readFileAsDataUrl(file);
      if (!rawDataUrl) return;

      const croppedDataUrl = await openNativeCropPopup(rawDataUrl);
      if (croppedDataUrl === null) {
        // 用户取消了裁剪，保持原头像不动
        return;
      }

      const ctx = getSTContext();
      const uploadBlob =
        croppedDataUrl instanceof Blob
          ? croppedDataUrl
          : typeof croppedDataUrl === 'string' && croppedDataUrl.startsWith('data:')
            ? dataUrlToBlob(croppedDataUrl, file.type || 'image/png') || file
            : file;
      const fileObj =
        typeof File === 'function'
          ? new File([uploadBlob], target, { type: uploadBlob.type || 'image/png' })
          : uploadBlob;

      const formData = new FormData();
      formData.append('avatar', fileObj, target);
      formData.append('overwrite_name', target);

      const upResp = await fetch('/api/avatars/upload', {
        method: 'POST',
        headers: buildMultipartHeaders(ctx),
        body: formData,
      });
      if (!upResp.ok) {
        throw new Error(`更换头像失败 (HTTP ${upResp.status})`);
      }

      const personasMod = await loadNativePersonasModule();
      const activeNow = getNativePersonasSnapshot().activeAvatar || target;
      if (typeof personasMod?.getUserAvatars === 'function') {
        await personasMod.getUserAvatars(true, activeNow);
      }
      if (activeNow === target && typeof personasMod?.setUserAvatar === 'function') {
        await personasMod.setUserAvatar(target);
      }

      refreshNativeDomAvatarCache(target);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(PHUB_STATE_CHANGED_EVENT, {
            detail: { reason: 'avatar-changed', avatarId: target },
          })
        );
      }
      notify('success', '头像已裁剪并更新');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  picker.click();
  return true;
}

/**
 * 调用酒馆原生「点击为所有消息设置用户名（将当前人设名字同步刷新到当前对话所有用户消息）」
 * 优先触发原生 #sync_name_button / syncUserNameToPersona（保留酒馆原生确认弹窗与消息头像同步），并提供斜杠命令与聊天数组兜底。
 */
export async function triggerNativeSyncNameToChat(avatarId = '') {
  if (typeof document === 'undefined') return false;
  const snap = getNativePersonasSnapshot();
  const target = avatarId || snap.activeAvatar;
  if (target && snap.activeAvatar !== target) {
    await selectNativePersona(target);
    await new Promise((r) => setTimeout(r, 60));
  }

  const btn = document.getElementById('sync_name_button');
  if (btn) {
    btn.click();
    return true;
  }

  const personasMod = await loadNativePersonasModule();
  if (typeof personasMod?.syncUserNameToPersona === 'function') {
    await personasMod.syncUserNameToPersona();
    return true;
  }

  const ctx = getSTContext();
  if (typeof ctx?.executeSlashCommandsWithOptions === 'function') {
    await ctx.executeSlashCommandsWithOptions('/persona-sync');
    return true;
  }
  if (typeof ctx?.executeSlashCommands === 'function') {
    await ctx.executeSlashCommands('/persona-sync');
    return true;
  }

  if (Array.isArray(ctx?.chat) && ctx.chat.length > 0) {
    const fresh = getNativePersonasSnapshot();
    const targetItem = fresh.items.find((x) => x.avatarId === (target || fresh.activeAvatar));
    const nextName = targetItem?.name || fresh.activeName || ctx.name1 || 'User';
    let updated = 0;
    for (const msg of ctx.chat) {
      if (msg && msg.is_user && !msg.is_system) {
        msg.name = nextName;
        if (targetItem?.thumbnailUrl) {
          msg.force_avatar = targetItem.thumbnailUrl;
        }
        updated += 1;
      }
    }
    document.querySelectorAll('#chat .mes[is_user="true"] .name_text').forEach((el) => {
      el.textContent = nextName;
    });
    await (ctx.saveChatConditional?.() || ctx.saveChat?.() || Promise.resolve());
    notify('success', `已将本对话 ${updated} 条用户消息的用户名设为「${nextName}」`);
    return true;
  }

  return false;
}

/**
 * 调用酒馆原生人设世界书按钮（openLinkPopup=true 时打开原生关联选择器，false 时直接跳转打开已关联的世界书）
 */
export async function triggerNativePersonaLorebook(avatarId = '', openLinkPopup = false) {
  if (typeof document === 'undefined') return false;
  const snap = getNativePersonasSnapshot();
  const target = avatarId || snap.activeAvatar;
  if (target && snap.activeAvatar !== target) {
    await selectNativePersona(target);
    await new Promise((r) => setTimeout(r, 60));
  }
  if (openLinkPopup) {
    const loreBtn = document.getElementById('persona_lore_button');
    if (loreBtn) {
      loreBtn.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })
      );
      return true;
    }
  } else {
    const loreBtn = document.getElementById('persona_lore_button');
    if (loreBtn) {
      loreBtn.click();
      return true;
    }
  }
  return false;
}

/**
 * 调用酒馆原生人设全量备份导出 / 恢复导入
 */
export function triggerNativePersonasBackup() {
  if (typeof document === 'undefined') return false;
  const btn = document.getElementById('personas_backup');
  if (btn) {
    btn.click();
    return true;
  }
  return false;
}

export function triggerNativePersonasRestore() {
  if (typeof document === 'undefined') return false;
  const btn = document.getElementById('personas_restore');
  if (btn) {
    btn.click();
    return true;
  }
  return false;
}

/**
 * 检测旧版 TavernHelper《User人设微调》全局变量数据（用于一键无损迁移）
 */
export function readLegacyTavernHelperTweakerData() {
  try {
    if (typeof globalThis.getVariables === 'function') {
      const vars = globalThis.getVariables({ type: 'global' });
      if (vars && typeof vars.persona_tweaker === 'object' && vars.persona_tweaker) {
        return vars.persona_tweaker;
      }
    }
  } catch {
    // ignore
  }
  return null;
}
