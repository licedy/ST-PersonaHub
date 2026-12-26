/**
 * SillyTavern / TauriTavern 原生宿主环境适配层
 * 统一通过 window.SillyTavern.getContext() 及根路径动态导入与宿主通信，
 * 不依赖相对层级路径（兼容全局扩展目录与单用户 data 扩展目录），不依赖 Node 私有接口。
 */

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

/**
 * 读取酒馆原生 Persona 列表与当前激活状态
 * SillyTavern 原生数据结构：
 * - powerUserSettings.personas: { [avatarFile]: personaDisplayName }
 * - powerUserSettings.persona_descriptions: { [avatarFile]: { description, position, depth, role, lorebook, title } }
 * - powerUserSettings.default_persona: avatarFile
 * - chatMetadata.persona: 当前聊天绑定的 avatarFile
 */
export function getNativePersonasSnapshot() {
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
  const defaultAvatar = pu.default_persona || '';

  // 角色绑定的 persona 检测（power_user.persona_descriptions[avatar]?.connections 或角色 avatar 映射）
  const currentChar = getCurrentCharacterCardSummary();
  const currentCharAvatar = currentChar?.avatar || '';

  const items = Object.keys(personasMap).map((avatarId) => {
    const name = personasMap[avatarId] || avatarId;
    const detail = descMap[avatarId] || {};
    const connections = Array.isArray(detail.connections) ? detail.connections : [];
    const boundToCurrentChar =
      !!currentCharAvatar &&
      connections.some((c) => c?.id === currentCharAvatar || c === currentCharAvatar);

    return {
      avatarId,
      name,
      title: detail.title || '',
      description: typeof detail.description === 'string' ? detail.description : '',
      lorebook: detail.lorebook || '',
      isActive: avatarId === activeAvatar,
      isDefault: avatarId === defaultAvatar,
      isChatLocked: avatarId === chatLockedAvatar,
      isBoundToCurrentChar: boundToCurrentChar,
      connectionsCount: connections.length,
      thumbnailUrl:
        typeof ctx?.getThumbnailUrl === 'function'
          ? ctx.getThumbnailUrl('persona', avatarId)
          : `User Avatars/${encodeURIComponent(avatarId)}`,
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

  return {
    activeAvatar,
    activeName: (activeAvatar && personasMap[activeAvatar]) || ctx?.name1 || 'User',
    activeDescription,
    defaultAvatar,
    chatLockedAvatar,
    items,
  };
}

/**
 * 切换酒馆当前激活的原生 User Persona（优先触发原生头像卡片点击，确保酒馆内部同步完整）
 */
export async function selectNativePersona(avatarId) {
  if (!avatarId || typeof document === 'undefined') return false;
  const card = document.querySelector(
    `#user_avatar_block .avatar-container[data-avatar-id="${CSS.escape(avatarId)}"]`
  );
  if (card) {
    card.click();
    return true;
  }
  try {
    const personasModule = await import('/scripts/personas.js');
    if (typeof personasModule.setUserAvatar === 'function') {
      await personasModule.setUserAvatar(avatarId);
      return true;
    }
  } catch {
    // ignore if module path differs
  }
  return false;
}

/**
 * 将文本写回当前激活的 User Persona 描述框并触发酒馆原生保存
 */
export function writeActivePersonaDescription(newDescription, targetAvatarId = '') {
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
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  ctx?.saveSettingsDebounced?.();
  return true;
}

/**
 * 新建或复制一份原生 Persona 条目（纯前端安全写入 powerUserSettings，若存在 createPersona 接口则优先调用）
 */
export async function createOrDuplicateNativePersona(displayName, descriptionText) {
  const ctx = getSTContext();
  const pu = ctx?.powerUserSettings || globalThis.power_user;
  if (!pu) {
    throw new Error('无法访问酒馆 powerUserSettings，请确认酒馆已加载完成');
  }

  try {
    const personasMod = await import('/scripts/personas.js');
    if (typeof personasMod.initPersona === 'function') {
      const fakeId = `phub_${Date.now()}.png`;
      await personasMod.initPersona(fakeId, displayName, descriptionText || '');
      ctx?.saveSettingsDebounced?.();
      return fakeId;
    }
  } catch {
    // 回退到安全字典写入（复用当前选中头像或 user-default.png 的虚拟键或复制键）
  }

  const snapshot = getNativePersonasSnapshot();
  const baseKey = `persona_${Date.now()}`;
  pu.personas = pu.personas || {};
  pu.persona_descriptions = pu.persona_descriptions || {};
  pu.personas[baseKey] = displayName || '新建人设';
  pu.persona_descriptions[baseKey] = {
    description: descriptionText || '',
    title: '',
  };
  if (!snapshot.activeAvatar) {
    writeActivePersonaDescription(descriptionText || '', baseKey);
  }
  ctx?.saveSettingsDebounced?.();
  return baseKey;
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
