import {
  PLUGIN_ID,
  PHUB_STATE_CHANGED_EVENT,
  PHUB_LOCAL_DRAFTS_KEY,
  DEFAULT_USER_YAML_TEMPLATE,
} from '../constants.js';
import { getSTContext } from './tavern-adapter.js';

export function generateUuid() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

const VALID_PATCH_TYPES = new Set(['append', 'prepend', 'delete', 'replace']);

export function normalizePatchOperation(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const type = VALID_PATCH_TYPES.has(p.type) ? p.type : 'append';
  return {
    id: typeof p.id === 'string' && p.id ? p.id : generateUuid(),
    type,
    enabled: p.enabled !== false,
    value: typeof p.value === 'string' ? p.value : '',
    replacement: typeof p.replacement === 'string' ? p.replacement : '',
    use_regex: (type === 'delete' || type === 'replace') && p.use_regex === true,
    label: typeof p.label === 'string' ? p.label : '',
  };
}

export function normalizeLibraryEntry(raw) {
  const e = raw && typeof raw === 'object' ? raw : {};
  return {
    id: typeof e.id === 'string' && e.id ? e.id : generateUuid(),
    name: typeof e.name === 'string' ? e.name : '',
    description: typeof e.description === 'string' ? e.description : '',
    patch: normalizePatchOperation(e.patch),
  };
}

export function normalizeBoundPatch(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  if (b.source === 'library' && typeof b.entry_id === 'string' && b.entry_id) {
    return {
      source: 'library',
      entry_id: b.entry_id,
      enabled: b.enabled !== false,
    };
  }
  return {
    source: 'inline',
    patch: normalizePatchOperation(b.patch || b),
  };
}

function normalizeBindingRecord(rawRecord) {
  const out = {};
  if (!rawRecord || typeof rawRecord !== 'object') return out;
  for (const [key, val] of Object.entries(rawRecord)) {
    if (!key || !val || typeof val !== 'object') continue;
    const patches = Array.isArray(val.patches) ? val.patches.map(normalizeBoundPatch) : [];
    if (patches.length > 0) {
      out[key] = { patches };
    }
  }
  return out;
}

export function normalizePersonaVariant(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const boundCharacters = Array.isArray(v.boundCharacters)
    ? [...new Set(v.boundCharacters.map((c) => String(c || '').trim()).filter(Boolean))]
    : [];
  return {
    id: typeof v.id === 'string' && v.id ? v.id : generateUuid(),
    name: typeof v.name === 'string' && v.name.trim() ? v.name.trim() : '角色专属版本',
    description: typeof v.description === 'string' ? v.description : '',
    enabled: v.enabled !== false,
    boundCharacters,
    skipCharPatches: v.skipCharPatches !== false,
    updatedAt: typeof v.updatedAt === 'number' && Number.isFinite(v.updatedAt) ? v.updatedAt : Date.now(),
  };
}

function normalizeVariantChatOverrides(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  for (const [chatKey, perAvatar] of Object.entries(rawMap)) {
    if (!chatKey || !perAvatar || typeof perAvatar !== 'object') continue;
    const cleanSub = {};
    for (const [avatarKey, val] of Object.entries(perAvatar)) {
      if (avatarKey && typeof val === 'string' && val.trim()) {
        cleanSub[avatarKey] = val.trim();
      }
    }
    if (Object.keys(cleanSub).length > 0) {
      out[chatKey] = cleanSub;
    }
  }
  return out;
}

export function createDefaultSettings() {
  return {
    schemaVersion: 1,
    api: {
      // 'main': 跟随酒馆主 API | 'shared': 柏宝箱/柏宝书共享渠道 | 'builtin': 插件内置副 API
      mode: 'main',
      sharedChannelId: '',
      builtinChannel: {
        id: 'phub_builtin_default',
        name: '内置独立副 API',
        url: '',
        key: '',
        model: '',
        temperature: 0.8,
        maxTokens: 65535,
        timeoutSec: 300,
        stream: true,
        prefill: true,
        excludeParams: [],
        reasoningEffort: '',
      },
    },
    ui: {
      viewMode: 'list', // 'list' (列表模式：头像+名字+备注/状态) | 'avatar' (纯头像模式：仅头像+名字)
      activeTag: 'all',
      theme: 'st', // 'st' | 'cozy' | 'night'
      modalOpacity: 96, // 80 - 100 (%) 不透明度兜底，防止透明美化看不清字
      lastTab: 'personas',
      takeoverNativePanel: true, // 默认完整无损接管酒馆原生 #PersonaManagement 用户设定界面
      enhanceNativePanel: true,
      showTweakerDrawer: true,
      highPerfMode: true, // 默认开启高性能模式（关闭多层毛玻璃模糊滤镜以降低显卡合成负载）
    },
    personaMeta: {},
    variantChatOverrides: {},
    weaver: {
      template: DEFAULT_USER_YAML_TEMPLATE,
      lastMode: 'generate',
      lastPrompt: '',
      lastFollowUpPrompt: '',
      lastBase: '',
      lastOutput: '',
      includeCharContext: true,
      useWorldInfo: true,
      useGreeting: true,
      selectedGreetingIdx: -1,
      useChatHistory: false,
      chatHistoryLimit: 15,
      alignSchemaInRefine: true,
      wiSelectedUids: {},
      extraWorldBooks: [],
      drafts: [],
    },
    tweaker: {
      enabled: true,
      library: [],
      characters: {},
      chats: {},
    },
  };
}

function isLegacyDefaultTemplate(tpl) {
  if (typeof tpl !== 'string') return false;
  const trimmed = tpl.trim();
  if (
    trimmed.startsWith('基本信息:') &&
    trimmed.includes('发型与眸色:') &&
    trimmed.includes('行为小习惯:')
  ) {
    return true;
  }
  // 将未手动增删结构的 v0.1.1 / v0.1.2 旧表头（char_name / Chinese name / Nickname）平滑升级为新版 User_info 表头
  const stripLineEnds = (s) => s.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
  const oldV012 = stripLineEnds(DEFAULT_USER_YAML_TEMPLATE).replace(
    /^User_info:\n  name:\n  nickname:/,
    'char_name:\n  Chinese name:\n  Nickname:'
  );
  return stripLineEnds(trimmed) === oldV012;
}

export function normalizeSettings(raw) {
  const def = createDefaultSettings();
  const s = raw && typeof raw === 'object' ? raw : {};

  const apiRaw = s.api && typeof s.api === 'object' ? s.api : {};
  const builtinRaw =
    apiRaw.builtinChannel && typeof apiRaw.builtinChannel === 'object'
      ? apiRaw.builtinChannel
      : {};

  const uiRaw = s.ui && typeof s.ui === 'object' ? s.ui : {};
  const weaverRaw = s.weaver && typeof s.weaver === 'object' ? s.weaver : {};
  const tweakerRaw = s.tweaker && typeof s.tweaker === 'object' ? s.tweaker : {};

  const personaMeta = {};
  if (s.personaMeta && typeof s.personaMeta === 'object') {
    for (const [avatarId, meta] of Object.entries(s.personaMeta)) {
      if (!meta || typeof meta !== 'object') continue;
      personaMeta[avatarId] = {
        tags: Array.isArray(meta.tags)
          ? meta.tags.map((t) => String(t).trim()).filter(Boolean)
          : [],
        note: typeof meta.note === 'string' ? meta.note : '',
        pinned: meta.pinned === true,
        baseDescription:
          typeof meta.baseDescription === 'string' ? meta.baseDescription : null,
        appliedVariantId:
          typeof meta.appliedVariantId === 'string' ? meta.appliedVariantId : '',
        variants: Array.isArray(meta.variants)
          ? meta.variants.map(normalizePersonaVariant)
          : [],
      };
    }
  }

  const variantChatOverrides = normalizeVariantChatOverrides(s.variantChatOverrides);

  const drafts = normalizeDraftList(weaverRaw.drafts);

  const rawOpacity = Number(uiRaw.modalOpacity);
  const modalOpacity = Number.isFinite(rawOpacity)
    ? Math.min(100, Math.max(80, Math.round(rawOpacity)))
    : 96;

  const resolvedTemplate =
    typeof weaverRaw.template === 'string' &&
    weaverRaw.template.trim() &&
    !isLegacyDefaultTemplate(weaverRaw.template)
      ? weaverRaw.template
      : DEFAULT_USER_YAML_TEMPLATE;

  return {
    schemaVersion: 1,
    api: {
      mode:
        apiRaw.mode === 'shared' || apiRaw.mode === 'builtin' || apiRaw.mode === 'main'
          ? apiRaw.mode
          : def.api.mode,
      sharedChannelId: typeof apiRaw.sharedChannelId === 'string' ? apiRaw.sharedChannelId : '',
      builtinChannel: {
        ...def.api.builtinChannel,
        url: typeof builtinRaw.url === 'string' ? builtinRaw.url : '',
        key: typeof builtinRaw.key === 'string' ? builtinRaw.key : '',
        model: typeof builtinRaw.model === 'string' ? builtinRaw.model : '',
        temperature:
          typeof builtinRaw.temperature === 'number' && Number.isFinite(builtinRaw.temperature)
            ? builtinRaw.temperature
            : 0.8,
        maxTokens:
          typeof builtinRaw.maxTokens === 'number' && Number.isFinite(builtinRaw.maxTokens)
            ? builtinRaw.maxTokens === 8192
              ? 65535
              : Math.max(1024, Math.floor(builtinRaw.maxTokens))
            : 65535,
        timeoutSec:
          typeof builtinRaw.timeoutSec === 'number' && builtinRaw.timeoutSec > 0
            ? Math.max(180, Math.floor(builtinRaw.timeoutSec))
            : 300,
        stream: builtinRaw.stream !== false,
        prefill: builtinRaw.prefill !== false,
        excludeParams: Array.isArray(builtinRaw.excludeParams) ? builtinRaw.excludeParams : [],
        reasoningEffort:
          typeof builtinRaw.reasoningEffort === 'string' ? builtinRaw.reasoningEffort.trim() : '',
      },
    },
    ui: {
      viewMode: uiRaw.viewMode === 'avatar' ? 'avatar' : 'list',
      activeTag: typeof uiRaw.activeTag === 'string' && uiRaw.activeTag ? uiRaw.activeTag : 'all',
      theme:
        uiRaw.theme === 'cozy' || uiRaw.theme === 'night' || uiRaw.theme === 'st'
          ? uiRaw.theme
          : 'st',
      modalOpacity,
      lastTab:
        uiRaw.lastTab === 'weaver' ||
        uiRaw.lastTab === 'tweaker' ||
        uiRaw.lastTab === 'settings' ||
        uiRaw.lastTab === 'personas'
          ? uiRaw.lastTab
          : 'personas',
      takeoverNativePanel: uiRaw.takeoverNativePanel !== false,
      enhanceNativePanel: uiRaw.enhanceNativePanel !== false,
      showTweakerDrawer: uiRaw.showTweakerDrawer !== false,
      highPerfMode: uiRaw.highPerfMode !== false,
    },
    personaMeta,
    variantChatOverrides,
    weaver: {
      template: resolvedTemplate,
      lastMode: weaverRaw.lastMode === 'refine' ? 'refine' : 'generate',
      lastPrompt: typeof weaverRaw.lastPrompt === 'string' ? weaverRaw.lastPrompt : '',
      lastFollowUpPrompt:
        typeof weaverRaw.lastFollowUpPrompt === 'string' ? weaverRaw.lastFollowUpPrompt : '',
      lastBase: typeof weaverRaw.lastBase === 'string' ? weaverRaw.lastBase : '',
      lastOutput: typeof weaverRaw.lastOutput === 'string' ? weaverRaw.lastOutput : '',
      includeCharContext: weaverRaw.includeCharContext !== false,
      useWorldInfo: weaverRaw.useWorldInfo !== false,
      useGreeting: weaverRaw.useGreeting !== false,
      selectedGreetingIdx:
        typeof weaverRaw.selectedGreetingIdx === 'number' &&
        Number.isFinite(weaverRaw.selectedGreetingIdx)
          ? Math.floor(weaverRaw.selectedGreetingIdx)
          : -1,
      useChatHistory: weaverRaw.useChatHistory === true,
      chatHistoryLimit:
        typeof weaverRaw.chatHistoryLimit === 'number' && weaverRaw.chatHistoryLimit > 0
          ? Math.min(100, Math.floor(weaverRaw.chatHistoryLimit))
          : 15,
      alignSchemaInRefine: weaverRaw.alignSchemaInRefine !== false,
      wiSelectedUids:
        weaverRaw.wiSelectedUids && typeof weaverRaw.wiSelectedUids === 'object'
          ? weaverRaw.wiSelectedUids
          : {},
      extraWorldBooks: Array.isArray(weaverRaw.extraWorldBooks)
        ? weaverRaw.extraWorldBooks.filter((b) => typeof b === 'string' && b.trim())
        : [],
      drafts,
    },
    tweaker: {
      enabled: tweakerRaw.enabled !== false,
      library: Array.isArray(tweakerRaw.library)
        ? tweakerRaw.library.map(normalizeLibraryEntry)
        : [],
      characters: normalizeBindingRecord(tweakerRaw.characters),
      chats: normalizeBindingRecord(tweakerRaw.chats),
    },
  };
}

function normalizeDraftList(rawDrafts) {
  if (!Array.isArray(rawDrafts)) return [];
  return rawDrafts
    .filter((d) => d && typeof d === 'object' && typeof d.content === 'string')
    .slice(0, 50)
    .map((d) => ({
      id: typeof d.id === 'string' && d.id ? d.id : generateUuid(),
      title: typeof d.title === 'string' && d.title ? d.title : '未命名草稿',
      content: d.content,
      createdAt: typeof d.createdAt === 'number' ? d.createdAt : Date.now(),
      charName: typeof d.charName === 'string' ? d.charName : '',
    }));
}

function readLocalDrafts() {
  try {
    if (typeof globalThis.localStorage === 'undefined') return [];
    const raw = globalThis.localStorage.getItem(PHUB_LOCAL_DRAFTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return normalizeDraftList(parsed);
  } catch {
    return [];
  }
}

function writeLocalDrafts(drafts) {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    const clean = normalizeDraftList(drafts);
    globalThis.localStorage.setItem(PHUB_LOCAL_DRAFTS_KEY, JSON.stringify(clean));
  } catch {
    // 隐私模式或配额受限时保留内存草稿，不阻断主流程
  }
}

function mergeDraftLists(primaryList, secondaryList) {
  const merged = [];
  const seenKeys = new Set();
  for (const item of [...normalizeDraftList(primaryList), ...normalizeDraftList(secondaryList)]) {
    const dedupKey = item.id || `${item.createdAt}::${item.title}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    merged.push(item);
  }
  merged.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return merged.slice(0, 50);
}

/**
 * 构建写入酒馆全局 extensionSettings 的精简对象：
 * 剥离大容量 weaver.drafts（改存 localStorage），并避免每次保存都做整树 JSON 序列化深拷贝。
 */
function buildSlimExtensionPayload(settings) {
  return {
    schemaVersion: settings.schemaVersion,
    api: settings.api,
    ui: settings.ui,
    personaMeta: settings.personaMeta,
    variantChatOverrides: settings.variantChatOverrides,
    weaver: {
      ...settings.weaver,
      drafts: [],
    },
    tweaker: settings.tweaker,
  };
}

let cachedSettings = createDefaultSettings();

export function initStorage() {
  const localDrafts = readLocalDrafts();
  const ctx = getSTContext();
  if (ctx?.extensionSettings) {
    const rawExt = ctx.extensionSettings[PLUGIN_ID];
    const isFirstInit = !rawExt || typeof rawExt !== 'object';
    const hadLegacyTemplate =
      typeof rawExt?.weaver?.template === 'string' &&
      isLegacyDefaultTemplate(rawExt.weaver.template);
    const legacyExtDrafts = Array.isArray(rawExt?.weaver?.drafts) ? rawExt.weaver.drafts : [];
    const hadLegacyDrafts = legacyExtDrafts.length > 0;

    cachedSettings = normalizeSettings(rawExt);
    const combinedDrafts = mergeDraftLists(localDrafts, cachedSettings.weaver.drafts);
    cachedSettings.weaver.drafts = combinedDrafts;

    if (hadLegacyDrafts) {
      writeLocalDrafts(combinedDrafts);
    }

    ctx.extensionSettings[PLUGIN_ID] = buildSlimExtensionPayload(cachedSettings);

    // 仅在首次初始化或发生旧数据结构迁移（如剥离旧版 settings.json 草稿）时才写盘，消除启动期无意义请求风暴
    if (isFirstInit || hadLegacyTemplate || hadLegacyDrafts) {
      ctx.saveSettingsDebounced?.();
    }
  } else {
    cachedSettings.weaver.drafts = localDrafts;
  }
  return cachedSettings;
}

export function getSettings() {
  return cachedSettings;
}

export function saveSettings(reason = 'update', options = {}) {
  const { skipHostSave = false, silent = false } = options || {};
  if (!skipHostSave) {
    const ctx = getSTContext();
    if (ctx?.extensionSettings) {
      ctx.extensionSettings[PLUGIN_ID] = buildSlimExtensionPayload(cachedSettings);
      ctx.saveSettingsDebounced?.();
    }
  }
  if (!silent && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason } })
    );
  }
}

export function getPersonaMeta(avatarId) {
  const key = avatarId || '__default_persona__';
  if (!cachedSettings.personaMeta[key]) {
    cachedSettings.personaMeta[key] = {
      tags: [],
      note: '',
      pinned: false,
      baseDescription: null,
      appliedVariantId: '',
      variants: [],
    };
  }
  const meta = cachedSettings.personaMeta[key];
  if (!Array.isArray(meta.variants)) meta.variants = [];
  if (typeof meta.appliedVariantId !== 'string') meta.appliedVariantId = '';
  if (meta.baseDescription !== null && typeof meta.baseDescription !== 'string') {
    meta.baseDescription = null;
  }
  return meta;
}

export function setPersonaMeta(avatarId, partial) {
  const key = avatarId || '__default_persona__';
  const meta = getPersonaMeta(key);
  if (Array.isArray(partial.tags)) {
    meta.tags = [...new Set(partial.tags.map((t) => String(t).trim()).filter(Boolean))];
  }
  if (typeof partial.note === 'string') {
    meta.note = partial.note;
  }
  if (typeof partial.pinned === 'boolean') {
    meta.pinned = partial.pinned;
  }
  if (partial.baseDescription === null || typeof partial.baseDescription === 'string') {
    meta.baseDescription = partial.baseDescription;
  }
  if (typeof partial.appliedVariantId === 'string') {
    meta.appliedVariantId = partial.appliedVariantId;
  }
  if (Array.isArray(partial.variants)) {
    meta.variants = partial.variants.map(normalizePersonaVariant);
  }
  saveSettings('persona-meta');
}

export function removePersonaMeta(avatarId) {
  const key = avatarId || '__default_persona__';
  delete cachedSettings.personaMeta[key];
  if (cachedSettings.variantChatOverrides && typeof cachedSettings.variantChatOverrides === 'object') {
    for (const [chatKey, perAvatar] of Object.entries(cachedSettings.variantChatOverrides)) {
      if (perAvatar && Object.prototype.hasOwnProperty.call(perAvatar, key)) {
        delete perAvatar[key];
        if (Object.keys(perAvatar).length === 0) {
          delete cachedSettings.variantChatOverrides[chatKey];
        }
      }
    }
  }
  saveSettings('persona-meta-removed');
}

export function getAllPersonaTags() {
  const tagSet = new Set();
  for (const meta of Object.values(cachedSettings.personaMeta)) {
    for (const tag of meta.tags || []) {
      if (tag) tagSet.add(tag);
    }
  }
  return [...tagSet].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

export function addWeaverDraft(title, content, charName = '') {
  if (!content || !content.trim()) return null;
  const draft = {
    id: generateUuid(),
    title: title || `草稿 ${new Date().toLocaleTimeString()}`,
    content: content.trim(),
    createdAt: Date.now(),
    charName,
  };
  cachedSettings.weaver.drafts.unshift(draft);
  if (cachedSettings.weaver.drafts.length > 50) {
    cachedSettings.weaver.drafts.length = 50;
  }
  writeLocalDrafts(cachedSettings.weaver.drafts);
  saveSettings('weaver-draft', { skipHostSave: true });
  return draft;
}

export function removeWeaverDraft(draftId) {
  cachedSettings.weaver.drafts = cachedSettings.weaver.drafts.filter((d) => d.id !== draftId);
  writeLocalDrafts(cachedSettings.weaver.drafts);
  saveSettings('weaver-draft', { skipHostSave: true });
}

/**
 * 导出包含独立本地草稿箱在内的完整插件配置备份对象
 */
export function exportFullPluginBackup() {
  return deepClone({
    ...cachedSettings,
    weaver: {
      ...cachedSettings.weaver,
      drafts: normalizeDraftList(cachedSettings.weaver.drafts),
    },
  });
}

/**
 * 导入完整插件配置备份，并将备份中的草稿同步恢复至独立本地存储
 */
export function restoreFullPluginBackup(rawInput) {
  const normalized = normalizeSettings(rawInput);
  const incomingDrafts = normalizeDraftList(rawInput?.weaver?.drafts);
  const mergedDrafts = mergeDraftLists(incomingDrafts, readLocalDrafts());
  normalized.weaver.drafts = mergedDrafts;
  writeLocalDrafts(mergedDrafts);
  cachedSettings = normalized;
  saveSettings('backup-imported');
  return cachedSettings;
}

/**
 * 迁移/合并旧版《User人设微调》数据结构（支持传入 persona_tweaker 对象或包含 data.persona_tweaker 的导出 JSON）
 */
export function importTweakerData(rawInput) {
  let payload = rawInput;
  if (payload?.tweaker && typeof payload.tweaker === 'object') {
    payload = payload.tweaker;
  } else if (payload?.data?.persona_tweaker) {
    payload = payload.data.persona_tweaker;
  } else if (payload?.persona_tweaker) {
    payload = payload.persona_tweaker;
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('未识别到有效的微调补丁数据结构');
  }

  let importedLibCount = 0;
  let importedCharCount = 0;
  let importedChatCount = 0;

  const existingLibIds = new Set(cachedSettings.tweaker.library.map((e) => e.id));
  if (Array.isArray(payload.library)) {
    for (const rawEntry of payload.library) {
      const entry = normalizeLibraryEntry(rawEntry);
      if (!existingLibIds.has(entry.id)) {
        cachedSettings.tweaker.library.push(entry);
        existingLibIds.add(entry.id);
        importedLibCount += 1;
      }
    }
  }

  if (payload.characters && typeof payload.characters === 'object') {
    for (const [charKey, binding] of Object.entries(payload.characters)) {
      if (!Array.isArray(binding?.patches) || binding.patches.length === 0) continue;
      const normalized = binding.patches.map(normalizeBoundPatch);
      if (!cachedSettings.tweaker.characters[charKey]) {
        cachedSettings.tweaker.characters[charKey] = { patches: [] };
      }
      cachedSettings.tweaker.characters[charKey].patches.push(...normalized);
      importedCharCount += normalized.length;
    }
  }

  if (payload.chats && typeof payload.chats === 'object') {
    for (const [chatKey, binding] of Object.entries(payload.chats)) {
      if (!Array.isArray(binding?.patches) || binding.patches.length === 0) continue;
      const normalized = binding.patches.map(normalizeBoundPatch);
      if (!cachedSettings.tweaker.chats[chatKey]) {
        cachedSettings.tweaker.chats[chatKey] = { patches: [] };
      }
      cachedSettings.tweaker.chats[chatKey].patches.push(...normalized);
      importedChatCount += normalized.length;
    }
  }

  saveSettings('tweaker-import');
  return { importedLibCount, importedCharCount, importedChatCount };
}
