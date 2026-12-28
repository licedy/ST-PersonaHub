/**
 * Persona Hub (User人设管家) 统一四合一工作台（支持「无损接管酒馆原生 #PersonaManagement 抽屉」与「独立防误关弹窗」双挂载模式）
 *
 * 顶层翻页架构：
 * - 电脑端宽屏（4 页签）：人设库与主控 (N) | AI 生成与润色 | 设定微调补丁 | 渠道与设置
 * - 360px 手机端（5 单行大触控页签）：当前 | 人设库 | AI 润色 | 微调 | 设置
 */

import {
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
  PHUB_STATE_CHANGED_EVENT,
  DEFAULT_USER_YAML_TEMPLATE,
} from '../constants.js';
import {
  getNativePersonasSnapshot,
  getCurrentCharacterName,
  getFullCharacterInfoText,
  getCharacterGreetingsList,
  getRecentChatHistoryText,
  triggerNativePersonasBackup,
  triggerNativePersonasRestore,
  notify,
} from '../core/tavern-adapter.js';
import {
  getSettings,
  saveSettings,
  addWeaverDraft,
  removeWeaverDraft,
  normalizePersonaVariant,
  normalizeSettings,
  deepClone,
} from '../core/storage.js';
import {
  getSharedChannels,
  getSharedChannelsMode,
  canEditSharedChannels,
  upsertSharedChannel,
  normalizeSharedChannel,
} from '../core/shared-channels.js';
import {
  resolveActiveApiSummary,
  testApiChannel,
  fetchChannelModels,
} from '../core/api-client.js';
import {
  generatePersonaWithAi,
  refinePersonaWithAi,
  followupPersonaWithAi,
} from '../weaver/generator.js';
import {
  buildInteractiveDiffBlocks,
  assembleMergedTextFromBlocks,
} from '../weaver/diff-viewer.js';
import {
  getContextBoundWorldBooks,
  listAvailableWorldBooks,
  fetchWorldBookEntries,
  syncPersonaToWorldBook,
} from '../weaver/worldinfo-sync.js';
import {
  mountTweakerWorkbench,
  isTweakerAiRunning,
  escapeHtml,
} from '../tweaker/tweaker-ui.js';
import {
  normalizePersonaKey,
  getUniversalBaseDescription,
  resolvePersonaVariantState,
  updateUniversalBaseDescription,
  saveForCurrentCharacterVariant,
} from './persona-variants.js';
import { renderPersonasStudioTab } from './personas-tab.js';
import { applyAdaptiveThemeVars } from '../core/theme-sync.js';

let activeModalEl = null;
let activeModalHooks = null;
let activeInlineEl = null;
let activeInlineHooks = null;
let sessionHydrated = false;

/**
 * 模块级常驻工作台会话状态（切换抽屉或关闭弹窗不丢失已填内容，不中断后台流式生成任务）
 */
const hubSession = {
  tab: 'personas', // 'personas' | 'weaver' | 'tweaker' | 'settings'
  tweakerSubTab: '',
  // 方案 A · 人设库与当前主控台双端状态
  mobilePersonasSub: 'library', // 'library' | 'current' (<=760px 手机端解耦子页)
  mobileSheetAvatarId: '',
  searchQuery: '',
  creatingPersona: false,
  newPersonaName: '',
  newPersonaNote: '',
  newPersonaTags: '',
  newPersonaDesc: '',
  renamingAvatarId: '',
  renameDraftText: '',
  editingNoteAvatarId: '',
  editingTagsAvatarId: '',
  editingMetaAvatarId: '',
  noteDraftText: '',
  tagsDraftText: '',
  confirmDeleteAvatarId: '',
  showNativeAdvanced: false,
  managingVariantsKey: '',
  editingVariantDraft: null,
  variantCharSearch: '',
  manualCharInput: '',
  confirmVariantActionKey: '',
  temporaryNativeFallback: false,
  // Weaver tab
  weaverMode: 'generate', // 'generate' | 'refine'
  weaverInput: '',
  weaverFollowUpInput: '',
  weaverShowTemplate: false,
  weaverLoading: false,
  weaverTaskKind: '', // 'generate' | 'refine' | 'followup'
  weaverAbort: null,
  weaverOutput: '',
  weaverBaseForDiff: '',
  diffBlocks: null,
  diffLabel: '',
  showDrafts: false,
  // Weaver Story & Context Reference Drawer
  ctxPanelOpen: true,
  previewCharInfo: false,
  previewGreeting: false,
  boundWorldBooks: [], // [{ name, source }]
  worldBooks: [],
  wiEntriesCache: {}, // { [bookName]: entry[] }
  wiLoadingBooks: new Set(),
  expandedWiBooks: new Set(),
  selectedWorldBook: '',
  wiConstant: true,
  lastSeenCharKey: '',
  // Settings tab
  fetchedModels: [],
  testingApi: false,
  editingSharedDraft: null,
};

export function isAnyBackgroundTaskRunning() {
  return hubSession.weaverLoading || isTweakerAiRunning();
}

export function isTemporaryNativeFallback() {
  return Boolean(hubSession.temporaryNativeFallback);
}

export function setTemporaryNativeFallback(val) {
  hubSession.temporaryNativeFallback = Boolean(val);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'takeover-toggled' } })
    );
  }
}

function hydrateSessionIfNeeded() {
  const settings = getSettings();
  if (!sessionHydrated) {
    sessionHydrated = true;
    hubSession.tab = settings.ui.lastTab || 'personas';
    hubSession.weaverMode = settings.weaver.lastMode || 'generate';
    hubSession.weaverInput = settings.weaver.lastPrompt || '';
    hubSession.weaverFollowUpInput = settings.weaver.lastFollowUpPrompt || '';
    hubSession.weaverBaseForDiff = settings.weaver.lastBase || '';
    hubSession.weaverOutput = settings.weaver.lastOutput || '';
  }
}

function persistWeaverDraftState() {
  const settings = getSettings();
  settings.ui.lastTab = hubSession.tab;
  settings.weaver.lastMode = hubSession.weaverMode;
  settings.weaver.lastPrompt = hubSession.weaverInput;
  settings.weaver.lastFollowUpPrompt = hubSession.weaverFollowUpInput;
  settings.weaver.lastBase = hubSession.weaverBaseForDiff;
  settings.weaver.lastOutput = hubSession.weaverOutput;
}

function notifyAllWorkspaceHooks(method, payload) {
  activeModalHooks?.[method]?.(payload);
  activeInlineHooks?.[method]?.(payload);
}

function isInlineWorkspaceVisible() {
  if (!activeInlineEl || !activeInlineEl.isConnected) return false;
  const drawer = document.getElementById('PersonaManagement');
  if (drawer && drawer.classList.contains('closedDrawer')) return false;
  return activeInlineEl.offsetParent !== null;
}

/**
 * 获取当前生效的参考世界书名称列表（自动绑定世界书 + 用户手动添加的额外世界书）
 */
function getActiveReferenceWorldBooks() {
  const settings = getSettings();
  const names = [];
  const seen = new Set();
  for (const b of hubSession.boundWorldBooks) {
    if (b.name && !seen.has(b.name)) {
      seen.add(b.name);
      names.push({ name: b.name, source: b.source, isExtra: false });
    }
  }
  for (const extra of settings.weaver.extraWorldBooks || []) {
    const clean = extra.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      names.push({ name: clean, source: '手动添加', isExtra: true });
    }
  }
  return names;
}

/**
 * 确保指定世界书条目已缓存，并初始化默认勾选集（默认勾选该世界书内所有处于启用状态的条目）
 */
async function ensureWorldBookEntriesLoaded(bookName) {
  if (!bookName) return [];
  if (Array.isArray(hubSession.wiEntriesCache[bookName])) {
    return hubSession.wiEntriesCache[bookName];
  }
  if (hubSession.wiLoadingBooks.has(bookName)) return [];

  hubSession.wiLoadingBooks.add(bookName);
  try {
    const entries = await fetchWorldBookEntries(bookName);
    hubSession.wiEntriesCache[bookName] = entries;
    const settings = getSettings();
    if (!Array.isArray(settings.weaver.wiSelectedUids[bookName])) {
      settings.weaver.wiSelectedUids[bookName] = entries
        .filter((e) => e.enabled)
        .map((e) => e.uid);
    }
    return entries;
  } finally {
    hubSession.wiLoadingBooks.delete(bookName);
  }
}

/**
 * 收集当前用户勾选的全部剧情与设定参考源文本（供生成 / 润色 / 追加调整共用）
 */
async function collectSelectedContextSources() {
  const settings = getSettings();
  const sources = {
    charInfoText: '',
    greetingLabel: '',
    greetingText: '',
    worldInfoText: '',
    chatHistoryText: '',
  };

  if (settings.weaver.includeCharContext) {
    sources.charInfoText = getFullCharacterInfoText();
  }

  if (settings.weaver.useGreeting) {
    const { list, activeSwipeIndex } = getCharacterGreetingsList();
    if (list.length > 0) {
      const targetIdx =
        settings.weaver.selectedGreetingIdx >= 0
          ? settings.weaver.selectedGreetingIdx
          : activeSwipeIndex;
      const picked = list.find((g) => g.index === targetIdx) || list[0];
      if (picked) {
        sources.greetingLabel = picked.label;
        sources.greetingText = picked.content;
      }
    }
  }

  if (settings.weaver.useWorldInfo) {
    const refBooks = getActiveReferenceWorldBooks();
    const wiBlocks = [];
    for (const book of refBooks) {
      const entries = await ensureWorldBookEntriesLoaded(book.name);
      const selectedSet = new Set(settings.weaver.wiSelectedUids[book.name] || []);
      const chosen = entries.filter((e) => selectedSet.has(e.uid));
      if (chosen.length > 0) {
        const entryTexts = chosen
          .map((e) => `[${e.title}]\n${e.content}`)
          .join('\n\n');
        wiBlocks.push(`【世界书：${book.name}（共选 ${chosen.length} 条）】\n${entryTexts}`);
      }
    }
    sources.worldInfoText = wiBlocks.join('\n\n');
  }

  if (settings.weaver.useChatHistory) {
    sources.chatHistoryText = getRecentChatHistoryText(settings.weaver.chatHistoryLimit || 15);
  }

  return sources;
}

/**
 * 模块级后台 AI 生成 / 润色 / 追加调整执行器（收起抽屉或关闭弹窗不会中断请求）
 */
function startWeaverBackgroundTask(taskKind) {
  if (hubSession.weaverLoading) return;

  const settings = getSettings();
  const charName = getCurrentCharacterName();
  const prevOutputSnapshot = hubSession.weaverOutput;

  if (taskKind === 'refine' && !hubSession.weaverBaseForDiff.trim()) {
    notify('warning', '待润色的原始人设底稿为空，请先填写或点击上方读取人设底稿');
    return;
  }
  if (taskKind === 'followup') {
    if (!prevOutputSnapshot.trim()) {
      notify('warning', '当前结果编辑区为空，请先生成或润色出一版结果');
      return;
    }
    if (!hubSession.weaverFollowUpInput.trim()) {
      notify('warning', '请在追加调整输入框中填写你想要继续修改或补充的要求');
      return;
    }
  }

  const controller = new AbortController();
  hubSession.weaverAbort = controller;
  hubSession.weaverLoading = true;
  hubSession.weaverTaskKind = taskKind;

  if (taskKind === 'followup') {
    hubSession.weaverBaseForDiff = prevOutputSnapshot;
  } else {
    hubSession.weaverOutput = '';
  }
  hubSession.diffBlocks = null;
  hubSession.diffLabel = '';

  persistWeaverDraftState();
  saveSettings('weaver-task-start');
  window.dispatchEvent(
    new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'bg-task-status' } })
  );
  notifyAllWorkspaceHooks('onFullRender');

  (async () => {
    let streamedAny = false;
    try {
      const contextSources = await collectSelectedContextSources();

      const onDelta = (_delta, full) => {
        streamedAny = true;
        hubSession.weaverOutput = full;
        settings.weaver.lastOutput = full;
        notifyAllWorkspaceHooks('onStreamDelta', full);
      };

      let result = '';
      if (taskKind === 'generate') {
        result = await generatePersonaWithAi({
          prompt: hubSession.weaverInput,
          template: settings.weaver.template,
          contextSources,
          includeCharContext: settings.weaver.includeCharContext,
          signal: controller.signal,
          onDelta,
        });
      } else if (taskKind === 'refine') {
        result = await refinePersonaWithAi({
          originalText: hubSession.weaverBaseForDiff,
          instruction: hubSession.weaverInput,
          template: settings.weaver.template,
          alignToTemplate: settings.weaver.alignSchemaInRefine,
          contextSources,
          includeCharContext: settings.weaver.includeCharContext,
          signal: controller.signal,
          onDelta,
        });
      } else {
        result = await followupPersonaWithAi({
          currentResult: prevOutputSnapshot,
          instruction: hubSession.weaverFollowUpInput,
          template: settings.weaver.template,
          alignToTemplate:
            hubSession.weaverMode === 'generate' ? true : settings.weaver.alignSchemaInRefine,
          contextSources,
          signal: controller.signal,
          onDelta,
        });
      }

      hubSession.weaverOutput = result;
      const draftTag =
        taskKind === 'generate' ? '生成' : taskKind === 'refine' ? '润色' : '追加调整';
      const draftSummary =
        taskKind === 'followup'
          ? hubSession.weaverFollowUpInput.slice(0, 18)
          : hubSession.weaverInput.slice(0, 18) || '完整人设';
      addWeaverDraft(`${draftTag}：${draftSummary}`, result, charName);

      if (taskKind === 'refine' && hubSession.weaverBaseForDiff.trim()) {
        hubSession.diffBlocks = buildInteractiveDiffBlocks(hubSession.weaverBaseForDiff, result);
        hubSession.diffLabel = '原始人设底稿 vs AI 润色扩写结果';
      } else if (taskKind === 'followup' && prevOutputSnapshot.trim()) {
        hubSession.diffBlocks = buildInteractiveDiffBlocks(prevOutputSnapshot, result);
        hubSession.diffLabel = '上一版结果 vs 本次追加调整结果';
      }

      persistWeaverDraftState();
      saveSettings('weaver-task-done');

      const visibleNow = Boolean(activeModalEl) || isInlineWorkspaceVisible();
      if (!visibleNow) {
        notify(
          'success',
          `后台 AI 人设${draftTag}已完成（已自动备份至草稿箱），打开「用户设定」即可查看`
        );
      } else {
        notify(
          'success',
          taskKind === 'generate'
            ? 'AI 人设生成完成（可在下方继续追加调整，或存为当前角色专属覆盖版）'
            : `AI ${draftTag}完成，可在对比视图查看改动或在下方继续追加调整`
        );
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        if (taskKind === 'followup' && !streamedAny) {
          hubSession.weaverOutput = prevOutputSnapshot;
        }
        notify('info', '已手动停止当前 AI 生成任务');
      } else {
        if (taskKind === 'followup') {
          hubSession.weaverOutput = prevOutputSnapshot;
        }
        notify('error', err instanceof Error ? err.message : String(err));
      }
      persistWeaverDraftState();
      saveSettings('weaver-task-stopped');
    } finally {
      hubSession.weaverLoading = false;
      hubSession.weaverTaskKind = '';
      hubSession.weaverAbort = null;
      window.dispatchEvent(
        new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'bg-task-status' } })
      );
      notifyAllWorkspaceHooks('onFullRender');
    }
  })();
}

/**
 * 应用跳转路由参数至全局工作台会话
 */
function applyNavigationIntent(initialTab = '', subOption = '') {
  hydrateSessionIfNeeded();
  const state = hubSession;
  const settings = getSettings();

  if (initialTab) {
    state.tab = initialTab;
    settings.ui.lastTab = initialTab;
  }

  if (initialTab === 'tweaker' && subOption) {
    state.tweakerSubTab = subOption;
  } else if (initialTab) {
    state.tweakerSubTab = '';
  }

  if (initialTab === 'personas') {
    if (typeof subOption === 'string' && subOption.startsWith('variants:')) {
      const rawKey = subOption.slice('variants:'.length);
      state.managingVariantsKey = normalizePersonaKey(
        rawKey || getNativePersonasSnapshot().activeAvatar
      );
      state.editingVariantDraft = null;
      state.confirmVariantActionKey = '';
      state.creatingPersona = false;
      state.mobilePersonasSub = 'current';
    } else if (subOption === 'current') {
      state.mobilePersonasSub = 'current';
    } else if (subOption === 'library') {
      state.mobilePersonasSub = 'library';
    }
  }

  if (initialTab === 'weaver' && subOption === 'refine') {
    state.weaverMode = 'refine';
    settings.weaver.lastMode = 'refine';
    if (!state.weaverLoading && !state.weaverBaseForDiff.trim()) {
      state.weaverBaseForDiff = getNativePersonasSnapshot().activeDescription || '';
    }
  } else if (initialTab === 'weaver' && subOption === 'generate') {
    state.weaverMode = 'generate';
    settings.weaver.lastMode = 'generate';
  }

  const curCharName = getCurrentCharacterName();
  if (curCharName !== state.lastSeenCharKey) {
    state.lastSeenCharKey = curCharName;
    state.boundWorldBooks = getContextBoundWorldBooks();
    const { activeSwipeIndex } = getCharacterGreetingsList();
    settings.weaver.selectedGreetingIdx = activeSwipeIndex;
  } else if (state.boundWorldBooks.length === 0) {
    state.boundWorldBooks = getContextBoundWorldBooks();
  }
}

/**
 * 核心工作台视图挂载引擎（供「原生抽屉内嵌接管」与「独立防误关弹窗」100% 共享业务与交互）
 */
function createWorkspaceController(hostEl, { mode = 'inline', onClose = null } = {}) {
  hydrateSessionIfNeeded();
  const state = hubSession;
  const settings = getSettings();

  const curCharName = getCurrentCharacterName();
  if (curCharName !== state.lastSeenCharKey) {
    state.lastSeenCharKey = curCharName;
    state.boundWorldBooks = getContextBoundWorldBooks();
    const { activeSwipeIndex } = getCharacterGreetingsList();
    settings.weaver.selectedGreetingIdx = activeSwipeIndex;
  } else if (state.boundWorldBooks.length === 0) {
    state.boundWorldBooks = getContextBoundWorldBooks();
  }

  let tweakerInstance = null;
  let destroyed = false;

  function syncDomInputsBeforeUnmount() {
    if (!hostEl || !hostEl.isConnected) return;

    const newNameIn = hostEl.querySelector('#phub-new-persona-name');
    if (newNameIn) state.newPersonaName = newNameIn.value;
    const newNoteIn = hostEl.querySelector('#phub-new-persona-note');
    if (newNoteIn) state.newPersonaNote = newNoteIn.value;
    const newTagsIn = hostEl.querySelector('#phub-new-persona-tags');
    if (newTagsIn) state.newPersonaTags = newTagsIn.value;
    const newDescTa = hostEl.querySelector('#phub-new-persona-desc');
    if (newDescTa) state.newPersonaDesc = newDescTa.value;

    const renameIn = hostEl.querySelector('#phub-inline-rename-input');
    if (renameIn) state.renameDraftText = renameIn.value;
    const noteIn = hostEl.querySelector('#phub-inline-note-input');
    if (noteIn) state.noteDraftText = noteIn.value;
    const tagsIn = hostEl.querySelector('#phub-inline-tags-input');
    if (tagsIn) state.tagsDraftText = tagsIn.value;

    if (state.editingVariantDraft) {
      const varNameIn = hostEl.querySelector('#phub-var-name');
      if (varNameIn) state.editingVariantDraft.name = varNameIn.value;
      const varDescTa = hostEl.querySelector('#phub-var-desc');
      if (varDescTa) state.editingVariantDraft.description = varDescTa.value;
      const varEnabledChk = hostEl.querySelector('#phub-var-enabled');
      if (varEnabledChk) state.editingVariantDraft.enabled = varEnabledChk.checked;
      const varSkipChk = hostEl.querySelector('#phub-var-skip-patches');
      if (varSkipChk) state.editingVariantDraft.skipCharPatches = varSkipChk.checked;
      const varManualCharIn = hostEl.querySelector('#phub-var-manual-char');
      if (varManualCharIn) state.manualCharInput = varManualCharIn.value;
    }

    const promptTa = hostEl.querySelector('#phub-weaver-prompt');
    if (promptTa) state.weaverInput = promptTa.value;
    const baseTa = hostEl.querySelector('#phub-weaver-base');
    if (baseTa) state.weaverBaseForDiff = baseTa.value;
    const outTa = hostEl.querySelector('#phub-weaver-output');
    if (outTa && !state.weaverLoading) state.weaverOutput = outTa.value;
    const followTa = hostEl.querySelector('#phub-weaver-followup');
    if (followTa) state.weaverFollowUpInput = followTa.value;
    const tplTa = hostEl.querySelector('#phub-weaver-template');
    if (tplTa && tplTa.value.trim()) settings.weaver.template = tplTa.value;
    persistWeaverDraftState();
  }

  async function refreshWorldBooksAndEntries() {
    try {
      state.boundWorldBooks = getContextBoundWorldBooks();
      const info = await listAvailableWorldBooks();
      state.worldBooks = info.books;
      if (!state.selectedWorldBook) {
        state.selectedWorldBook = info.recommendedBook;
      }
      const refBooks = getActiveReferenceWorldBooks();
      await Promise.all(refBooks.map((b) => ensureWorldBookEntriesLoaded(b.name)));
      if (!destroyed && hostEl.isConnected && state.tab === 'weaver') {
        renderBodyOnly();
      }
    } catch {
      // ignore
    }
  }

  function renderHeaderBgTaskBadge() {
    if (state.weaverLoading) {
      const label =
        state.weaverTaskKind === 'followup'
          ? '正在追加调整...'
          : state.weaverTaskKind === 'refine'
            ? '正在润色扩写...'
            : '正在生成人设...';
      return `<span class="phub-bg-task-pill"><span class="fa-solid fa-spinner fa-spin"></span> ${escapeHtml(label)}</span>`;
    }
    if (isTweakerAiRunning()) {
      return `<span class="phub-bg-task-pill"><span class="fa-solid fa-spinner fa-spin"></span> 正在生成微调补丁...</span>`;
    }
    return '';
  }

  function renderNavTabsHtml(snap) {
    const mobileSub = state.mobilePersonasSub === 'current' ? 'current' : 'library';
    return `
      <nav class="phub-main-tabs" aria-label="人设工作台分页">
        <button type="button" class="phub-main-tab phub-tab-desk-only ${state.tab === 'personas' ? 'active' : ''}" data-tab="personas">
          <span>人设库与主控</span>
          <span class="phub-num">(${snap.items.length})</span>
        </button>

        <button type="button" class="phub-main-tab phub-tab-mob-only ${state.tab === 'personas' && mobileSub === 'current' ? 'active' : ''}" data-tab="personas" data-msub="current">
          <span>当前</span>
        </button>
        <button type="button" class="phub-main-tab phub-tab-mob-only ${state.tab === 'personas' && mobileSub !== 'current' ? 'active' : ''}" data-tab="personas" data-msub="library">
          <span>人设库</span>
        </button>

        <button type="button" class="phub-main-tab ${state.tab === 'weaver' ? 'active' : ''}" data-tab="weaver">
          ${state.weaverLoading ? '<span class="fa-solid fa-spinner fa-spin"></span>' : ''}
          <span class="phub-lbl-desk">AI 生成与润色</span>
          <span class="phub-lbl-mob">AI 润色</span>
        </button>

        <button type="button" class="phub-main-tab ${state.tab === 'tweaker' ? 'active' : ''}" data-tab="tweaker">
          ${isTweakerAiRunning() ? '<span class="fa-solid fa-spinner fa-spin"></span>' : ''}
          <span class="phub-lbl-desk">设定微调补丁</span>
          <span class="phub-lbl-mob">微调</span>
        </button>

        <button type="button" class="phub-main-tab ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">
          <span class="phub-lbl-desk">渠道与设置</span>
          <span class="phub-lbl-mob">设置</span>
        </button>
      </nav>
    `;
  }

  function render() {
    if (destroyed || !hostEl.isConnected) return;
    const curSettings = getSettings();
    hostEl.dataset.theme = curSettings.ui.theme || 'st';
    applyAdaptiveThemeVars(hostEl, curSettings.ui);

    const snap = getNativePersonasSnapshot();
    const activeVarState = resolvePersonaVariantState(snap.activeAvatar, snap);
    const isVariantLive = activeVarState.mode === 'variant' && Boolean(activeVarState.activeVariant);
    const apiSummary = resolveActiveApiSummary();

    if (mode === 'inline') {
      hostEl.innerHTML = `
        <div class="phub-inline-shell">
          <header class="phub-inline-header">
            <div class="phub-inline-title-wrap">
              <span class="phub-inline-title">用户设定</span>
              <span class="phub-inline-active-sub">
                当前生效：<strong>${escapeHtml(snap.activeName || 'User')}</strong>${
                  isVariantLive
                    ? ` · <span style="color:var(--phub-accent-ink);">${escapeHtml(activeVarState.activeVariant.name)}</span>`
                    : ''
                }
              </span>
              <span id="phub-header-bg-status">${renderHeaderBgTaskBadge()}</span>
            </div>
            <div class="phub-inline-actions">
              <button type="button" class="phub-top-quiet-btn" data-action="native-backup" title="导出酒馆原生人设备份">
                <span class="fa-solid fa-download"></span><span class="phub-hide-xs"> 备份</span>
              </button>
              <button type="button" class="phub-top-quiet-btn" data-action="native-restore" title="导入恢复酒馆原生人设备份">
                <span class="fa-solid fa-upload"></span><span class="phub-hide-xs"> 恢复</span>
              </button>
              <button type="button" class="phub-top-quiet-btn" data-action="popout-standalone-modal" title="以独立悬浮窗口打开人设管家">
                <span class="phub-hide-xs">独立窗 </span><span class="fa-solid fa-up-right-from-square"></span>
              </button>
              <span class="phub-vtick" aria-hidden="true"></span>
              <button type="button" class="phub-top-quiet-btn" data-action="switch-to-native-ui" title="临时切回查看酒馆原生用户设定面板">
                <span class="phub-lbl-desk">原生界面</span><span class="phub-lbl-mob">原生</span>
              </button>
              <span class="phub-vtick" aria-hidden="true"></span>
              <button type="button" class="phub-top-quiet-btn" data-action="disable-native-takeover" title="关闭接管原生面板，恢复酒馆原样并沿用单独入口打开人设管家">
                <span class="phub-lbl-desk">关闭接管</span><span class="phub-lbl-mob">关接管</span>
              </button>
            </div>
          </header>

          ${renderNavTabsHtml(snap)}

          <main class="phub-modal-body phub-inline-body" id="phub-modal-body"></main>
        </div>
      `;
    } else {
      hostEl.innerHTML = `
        <div class="phub-modal-dialog" role="dialog" aria-modal="true">
          <header class="phub-modal-header">
            <div class="phub-brand">
              <span class="fa-solid fa-id-card-clip phub-brand-icon"></span>
              <div>
                <div class="phub-brand-title">
                  ${escapeHtml(PLUGIN_DISPLAY_NAME)}
                  <span class="phub-ver-tag">v${escapeHtml(PLUGIN_VERSION)}</span>
                  <span id="phub-header-bg-status">${renderHeaderBgTaskBadge()}</span>
                </div>
                <div class="phub-brand-sub">${escapeHtml(apiSummary.label)}</div>
              </div>
            </div>
            <button type="button" class="phub-close-btn" data-action="close-modal" title="点击关闭（点击窗口外部不会误关；已填内容自动保留，后台生成不中断）">
              <span class="fa-solid fa-xmark"></span>
            </button>
          </header>

          ${renderNavTabsHtml(snap)}

          <main class="phub-modal-body" id="phub-modal-body"></main>
        </div>
      `;
    }

    hostEl.querySelector('[data-action="close-modal"]')?.addEventListener('click', () => {
      onClose?.();
    });

    hostEl.querySelector('[data-action="native-backup"]')?.addEventListener('click', () => {
      if (!triggerNativePersonasBackup()) {
        notify('warning', '当前环境未检测到酒馆原生人设备份按钮');
      }
    });

    hostEl.querySelector('[data-action="native-restore"]')?.addEventListener('click', () => {
      if (!triggerNativePersonasRestore()) {
        notify('warning', '当前环境未检测到酒馆原生人设恢复按钮');
      }
    });

    hostEl.querySelector('[data-action="popout-standalone-modal"]')?.addEventListener('click', () => {
      syncDomInputsBeforeUnmount();
      openPersonaHubModal(state.tab, '', { forceModal: true });
    });

    hostEl.querySelector('[data-action="switch-to-native-ui"]')?.addEventListener('click', () => {
      syncDomInputsBeforeUnmount();
      setTemporaryNativeFallback(true);
    });

    hostEl.querySelector('[data-action="disable-native-takeover"]')?.addEventListener('click', () => {
      syncDomInputsBeforeUnmount();
      curSettings.ui.takeoverNativePanel = false;
      state.temporaryNativeFallback = false;
      saveSettings('ui-takeover-native');
      window.dispatchEvent(
        new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'takeover-toggled' } })
      );
      notify(
        'info',
        '已关闭接管原生面板：酒馆原生界面已恢复，后续可通过面板内「人设管家」按钮或左下角魔棒菜单单独打开'
      );
    });

    hostEl.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncDomInputsBeforeUnmount();
        tweakerInstance?.unmount?.();
        tweakerInstance = null;
        state.tab = btn.getAttribute('data-tab') || 'personas';
        const msub = btn.getAttribute('data-msub');
        if (msub === 'current' || msub === 'library') {
          state.mobilePersonasSub = msub;
        }
        state.tweakerSubTab = '';
        curSettings.ui.lastTab = state.tab;
        saveSettings('ui-tab-switch');
        if (state.tab === 'weaver') refreshWorldBooksAndEntries();
        render();
      });
    });

    renderBodyOnly();
  }

  function renderBodyOnly() {
    const bodyEl = hostEl.querySelector('#phub-modal-body');
    if (!bodyEl) return;

    if (state.tab !== 'tweaker') {
      tweakerInstance?.unmount?.();
      tweakerInstance = null;
    }

    if (state.tab === 'personas') {
      renderPersonasStudioTab(bodyEl, {
        state,
        persistWeaverDraftState,
        refreshWorldBooksAndEntries,
        fullRender: render,
      });
    } else if (state.tab === 'weaver') {
      renderWeaverTab(bodyEl);
    } else if (state.tab === 'tweaker') {
      tweakerInstance = mountTweakerWorkbench(bodyEl, state.tweakerSubTab);
      state.tweakerSubTab = '';
    } else if (state.tab === 'settings') {
      renderSettingsTab(bodyEl);
    }
  }

  function handleExternalStateChange(e) {
    if (destroyed || !hostEl.isConnected) return;
    const reason = e?.detail?.reason;
    if ((reason === 'shared-channels-sync' || reason === 'takeover-toggled') && state.tab === 'settings') {
      if (mode === 'modal') render();
    } else if (reason === 'chat-changed' || reason === 'variant-avatar-switched') {
      state.boundWorldBooks = getContextBoundWorldBooks();
      const { activeSwipeIndex } = getCharacterGreetingsList();
      getSettings().weaver.selectedGreetingIdx = activeSwipeIndex;
      if (state.tab === 'tweaker' || state.tab === 'weaver' || state.tab === 'personas') {
        syncDomInputsBeforeUnmount();
        render();
      }
    } else if (reason === 'bg-task-status') {
      const badgeHost = hostEl.querySelector('#phub-header-bg-status');
      if (badgeHost) {
        badgeHost.innerHTML = renderHeaderBgTaskBadge();
      }
    } else if (reason === 'variant-applied' || reason === 'variant-reverted-base' || reason === 'variant-toggled') {
      // 若焦点不在当前工作台输入框内，同步刷新头部与状态
      const activeEl = document.activeElement;
      const focusedInsideInput =
        activeEl &&
        hostEl.contains(activeEl) &&
        (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT');
      if (!focusedInsideInput && state.tab === 'personas') {
        render();
      }
    }
  }
  window.addEventListener(PHUB_STATE_CHANGED_EVENT, handleExternalStateChange);

  // ==================== Tab 2: AI 生成与润色 ====================
  function renderContextReferencesPanel(curSettings, charName) {
    const w = curSettings.weaver;
    const { list: greetings, activeSwipeIndex } = getCharacterGreetingsList();
    const effectiveGreetingIdx =
      w.selectedGreetingIdx >= 0 && greetings.some((g) => g.index === w.selectedGreetingIdx)
        ? w.selectedGreetingIdx
        : activeSwipeIndex;
    const selectedGreetingObj =
      greetings.find((g) => g.index === effectiveGreetingIdx) || greetings[0] || null;

    const refBooks = getActiveReferenceWorldBooks();
    const availableExtraBooks = state.worldBooks.filter(
      (b) => !refBooks.some((rb) => rb.name === b)
    );

    const activeTags = [];
    if (w.includeCharContext && charName) activeTags.push(`角色卡:${charName}`);
    if (w.useGreeting && selectedGreetingObj) {
      activeTags.push(`开场白#${selectedGreetingObj.index + 1}`);
    }
    if (w.useWorldInfo && refBooks.length > 0) {
      activeTags.push(`世界书:${refBooks.length}本`);
    }
    if (w.useChatHistory) {
      activeTags.push(`最近聊天:${w.chatHistoryLimit}条`);
    }

    const charPreviewHtml =
      state.previewCharInfo && w.includeCharContext
        ? `<div class="phub-ctx-preview">${escapeHtml(getFullCharacterInfoText() || '（当前未打开角色卡或角色描述为空）')}</div>`
        : '';

    const greetingPreviewHtml =
      state.previewGreeting && w.useGreeting
        ? `<div class="phub-ctx-preview">${escapeHtml(selectedGreetingObj?.content || '（当前角色无开场白内容）')}</div>`
        : '';

    const wiBooksHtml = w.useWorldInfo
      ? `<div class="phub-wi-books-wrap">
          ${
            refBooks.length === 0
              ? `<div class="phub-muted" style="font-size:0.8rem;">当前角色/聊天尚未自动绑定世界书，可从下方下拉列表手动添加参考世界书。</div>`
              : refBooks
                  .map((book) => {
                    const entries = state.wiEntriesCache[book.name];
                    const isLoading = state.wiLoadingBooks.has(book.name);
                    const selectedArr = Array.isArray(w.wiSelectedUids[book.name])
                      ? w.wiSelectedUids[book.name]
                      : [];
                    const selectedSet = new Set(selectedArr);
                    const expanded = state.expandedWiBooks.has(book.name);
                    const totalCnt = Array.isArray(entries) ? entries.length : 0;

                    const entriesGridHtml =
                      expanded && Array.isArray(entries)
                        ? entries.length === 0
                          ? `<div class="phub-muted" style="margin-top:6px;font-size:0.79rem;">该世界书内暂无有效文本条目。</div>`
                          : `<div class="phub-wi-entries-grid">${entries
                              .map(
                                (entry) =>
                                  `<label class="phub-wi-entry-label" title="${escapeHtml(entry.content.slice(0, 220))}"><input type="checkbox" data-action="toggle-wi-entry" data-book="${escapeHtml(book.name)}" data-uid="${escapeHtml(entry.uid)}" ${selectedSet.has(entry.uid) ? 'checked' : ''} /><span class="phub-wi-entry-title">${escapeHtml(entry.title)}${entry.constant ? ' [常驻]' : ''}${!entry.enabled ? ' (未启用)' : ''}</span></label>`
                              )
                              .join('')}</div>`
                        : '';

                    return `<div class="phub-wi-book-card">
                      <div class="phub-wi-book-head">
                        <div class="phub-ctx-controls">
                          <strong>${escapeHtml(book.name)}</strong>
                          <span class="phub-mini-badge">${escapeHtml(book.source)}</span>
                          <span class="phub-muted">${isLoading ? '读取条目中...' : `已选 ${selectedSet.size}/${totalCnt} 条`}</span>
                        </div>
                        <div class="phub-ctx-controls">
                          <button type="button" class="phub-btn phub-btn-xs" data-action="toggle-wi-book-expand" data-book="${escapeHtml(book.name)}">${expanded ? '收起条目' : '展开勾选条目'}</button>
                          <button type="button" class="phub-btn phub-btn-xs" data-action="wi-select-preset" data-book="${escapeHtml(book.name)}" data-preset="enabled" title="仅勾选世界书中已启用的条目">仅启用项</button>
                          <button type="button" class="phub-btn phub-btn-xs" data-action="wi-select-preset" data-book="${escapeHtml(book.name)}" data-preset="all">全选</button>
                          <button type="button" class="phub-btn phub-btn-xs" data-action="wi-select-preset" data-book="${escapeHtml(book.name)}" data-preset="none">全不选</button>
                          ${book.isExtra ? `<button type="button" class="phub-icon-btn phub-danger-hover" title="移除此参考世界书" data-action="remove-extra-wibook" data-book="${escapeHtml(book.name)}"><span class="fa-solid fa-xmark"></span></button>` : ''}
                        </div>
                      </div>
                      ${entriesGridHtml}
                    </div>`;
                  })
                  .join('')
          }
          ${
            availableExtraBooks.length > 0
              ? `<div class="phub-ctx-controls">
                  <select class="phub-select phub-select-sm" id="phub-add-extra-wibook-select">
                    <option value="">+ 添加其他世界书作为参考...</option>
                    ${availableExtraBooks.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('')}
                  </select>
                </div>`
              : ''
          }
        </div>`
      : '';

    return `
      <div class="phub-ctx-panel">
        <div class="phub-ctx-header" data-action="toggle-ctx-panel">
          <div class="phub-ctx-controls">
            <span class="fa-solid fa-book-open-reader" style="color:var(--phub-accent);"></span>
            <strong>剧情与角色卡参考源</strong>
            <div class="phub-ctx-summary-tags">
              ${
                activeTags.length > 0
                  ? activeTags.map((t) => `<span class="phub-mini-badge">${escapeHtml(t)}</span>`).join('')
                  : `<span class="phub-muted">未勾选外部参考源（仅按输入要求生成）</span>`
              }
            </div>
          </div>
          <span class="phub-muted" style="font-size:0.79rem;">
            ${state.ctxPanelOpen ? '收起 ▲' : '展开配置 ▼'}
          </span>
        </div>
        ${
          state.ctxPanelOpen
            ? `<div class="phub-ctx-body">
                <div class="phub-ctx-row">
                  <label class="phub-checkbox-inline">
                    <input type="checkbox" id="phub-ctx-char" ${w.includeCharContext ? 'checked' : ''} />
                    <span>读取当前角色卡人设（<strong>${escapeHtml(charName || '当前未打开角色卡')}</strong>）</span>
                  </label>
                  ${
                    w.includeCharContext && charName
                      ? `<button type="button" class="phub-btn phub-btn-xs" data-action="toggle-preview-char">${state.previewCharInfo ? '收起角色预览' : '预览角色设定'}</button>`
                      : ''
                  }
                </div>
                ${charPreviewHtml}

                <div class="phub-ctx-row">
                  <label class="phub-checkbox-inline">
                    <input type="checkbox" id="phub-ctx-greeting" ${w.useGreeting ? 'checked' : ''} />
                    <span>读取角色开场白（提取开场中属于 User 的身份处境与关系）</span>
                  </label>
                  ${
                    w.useGreeting
                      ? `<div class="phub-ctx-controls">
                          <select class="phub-select phub-select-sm" id="phub-ctx-greeting-select" ${greetings.length === 0 ? 'disabled' : ''}>
                            ${
                              greetings.length === 0
                                ? `<option value="-1">当前角色无开场白</option>`
                                : greetings
                                    .map(
                                      (g) =>
                                        `<option value="${g.index}" ${g.index === effectiveGreetingIdx ? 'selected' : ''}>${escapeHtml(g.label)}${g.index === activeSwipeIndex ? ' [当前聊天使用]' : ''}</option>`
                                    )
                                    .join('')
                            }
                          </select>
                          ${
                            selectedGreetingObj
                              ? `<button type="button" class="phub-btn phub-btn-xs" data-action="toggle-preview-greeting">${state.previewGreeting ? '收起开场白' : '预览开场白'}</button>`
                              : ''
                          }
                        </div>`
                      : ''
                  }
                </div>
                ${greetingPreviewHtml}

                <div class="phub-ctx-row">
                  <label class="phub-checkbox-inline">
                    <input type="checkbox" id="phub-ctx-wi" ${w.useWorldInfo ? 'checked' : ''} />
                    <span>读取世界书（World Info）背景设定（可按条目精细勾选）</span>
                  </label>
                </div>
                ${wiBooksHtml}

                <div class="phub-ctx-row">
                  <label class="phub-checkbox-inline">
                    <input type="checkbox" id="phub-ctx-chat" ${w.useChatHistory ? 'checked' : ''} />
                    <span>读取当前聊天最近上下文</span>
                  </label>
                  ${
                    w.useChatHistory
                      ? `<div class="phub-ctx-controls">
                          <span class="phub-muted" style="font-size:0.8rem;">最近消息条数：</span>
                          <input type="number" min="1" max="100" class="phub-input" id="phub-ctx-chat-limit" style="width:72px;padding:3px 7px;" value="${escapeHtml(w.chatHistoryLimit)}" />
                        </div>`
                      : ''
                  }
                </div>
              </div>`
            : ''
        }
      </div>
    `;
  }

  function renderDiffSectionHtml() {
    if (!state.diffBlocks || state.diffBlocks.length === 0) return '';
    const changeBlocks = state.diffBlocks.filter((b) => b.kind === 'change');
    if (changeBlocks.length === 0) return '';

    const blocksHtml = state.diffBlocks
      .map((b, idx) => {
        if (b.kind === 'same') {
          if (b.collapsed) {
            return `<div class="phub-dblock-fold" data-action="toggle-diff-fold" data-idx="${idx}">··· 已折叠未改动内容（共 ${b.lines.length} 行，点击展开） ···</div>`;
          }
          const canFold = b.lines.length > 6;
          return `${canFold ? `<div class="phub-dblock-fold" data-action="toggle-diff-fold" data-idx="${idx}">▲ 收起下方未改动内容（${b.lines.length} 行）</div>` : ''}<div class="phub-dblock-same">${escapeHtml(b.lines.join('\n'))}</div>`;
        }
        const delHtml = b.removedLines.length
          ? `<div class="phub-dblock-code phub-diff-del">${escapeHtml(b.removedLines.map((l) => `- ${l}`).join('\n'))}</div>`
          : '';
        const addHtml = b.addedLines.length
          ? `<div class="phub-dblock-code phub-diff-add">${escapeHtml(b.addedLines.map((l) => `+ ${l}`).join('\n'))}</div>`
          : '';
        return `<div class="phub-dblock-change ${b.accepted ? 'is-accepted' : 'is-rejected'}" data-action="toggle-diff-block" data-idx="${idx}"><div class="phub-dblock-bar"><span>修改处 #${b.changeNo}：<strong>${b.accepted ? '已采纳新内容' : '已保留旧版原文'}</strong>（点击此块切换）</span></div>${delHtml}${addHtml}</div>`;
      })
      .join('');

    return `
      <div class="phub-subpanel">
        <div class="phub-between" style="margin-bottom:6px;">
          <div class="phub-subpanel-title">Diff 智能对比视图（${escapeHtml(state.diffLabel || '新旧版本对比')} · 共 ${changeBlocks.length} 处改动）</div>
          <div class="phub-toolbar-group">
            <button type="button" class="phub-btn phub-btn-xs" data-action="diff-accept-all">全部采纳新内容</button>
            <button type="button" class="phub-btn phub-btn-xs" data-action="diff-reject-all">全部保留旧版</button>
            <button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-action="accept-merged-diff">确认合并并收起对比</button>
          </div>
        </div>
        <div class="phub-diff-blocks">${blocksHtml}</div>
      </div>
    `;
  }

  function renderWeaverTab(bodyEl) {
    const curSettings = getSettings();
    const snap = getNativePersonasSnapshot();
    const charName = getCurrentCharacterName();
    const activeVarState = resolvePersonaVariantState(snap.activeAvatar, snap);

    if (state.weaverMode === 'refine' && !state.weaverBaseForDiff && !state.weaverLoading) {
      state.weaverBaseForDiff = snap.activeDescription || '';
    }

    const draftsHtml = state.showDrafts
      ? `
        <div class="phub-subpanel">
          <div class="phub-between">
            <div class="phub-subpanel-title">历史草稿箱 (${curSettings.weaver.drafts.length})</div>
            <button type="button" class="phub-btn phub-btn-xs" data-action="toggle-drafts">收起</button>
          </div>
          ${
            curSettings.weaver.drafts.length === 0
              ? `<div class="phub-muted">暂无历史草稿，每次 AI 生成、润色或追加调整完成后都会自动存入草稿箱。</div>`
              : `<div class="phub-draft-list">
                  ${curSettings.weaver.drafts
                    .map(
                      (d) => `
                    <div class="phub-draft-item">
                      <div>
                        <div class="phub-patch-title">${escapeHtml(d.title)}</div>
                        <div class="phub-muted">${new Date(d.createdAt).toLocaleString()} ${d.charName ? `· ${escapeHtml(d.charName)}` : ''} · ${d.content.length} 字</div>
                      </div>
                      <div class="phub-patch-btns">
                        <button type="button" class="phub-btn phub-btn-xs" data-action="load-draft" data-id="${escapeHtml(d.id)}">回填到结果框</button>
                        <button type="button" class="phub-icon-btn phub-danger-hover" data-action="delete-draft" data-id="${escapeHtml(d.id)}"><span class="fa-solid fa-trash-can"></span></button>
                      </div>
                    </div>`
                    )
                    .join('')}
                </div>`
          }
        </div>
      `
      : '';

    const followUpHtml = `
      <div class="phub-followup-box">
        <div class="phub-followup-title">
          <span><span class="fa-solid fa-comments"></span> 在当前结果基础上继续追加调整 / 重新生成</span>
          <span class="phub-muted" style="font-weight:400;font-size:0.79rem;">输入内容常驻保留（发完不自动清空）；以追加要求为最优先迭代上方结果，上一版自动备份至草稿箱</span>
        </div>
        <textarea class="phub-textarea" id="phub-weaver-followup" rows="2" placeholder="例如：同一处设定、细节、描写不要在不同板块重复出现；或把身高改成 168cm，其余已生成好的字段保持不变...">${escapeHtml(state.weaverFollowUpInput)}</textarea>
        <div class="phub-row-end">
          ${
            state.weaverLoading
              ? `<button type="button" class="phub-btn phub-btn-danger" data-action="abort-weaver"><span class="fa-solid fa-stop"></span> 停止生成</button>`
              : `<button type="button" class="phub-btn phub-btn-primary" data-action="run-weaver-followup">
                  <span class="fa-solid fa-arrows-rotate"></span> 追加调整并重新生成
                </button>`
          }
        </div>
      </div>
    `;

    bodyEl.innerHTML = `
      <div class="phub-toolbar-row phub-between">
        <div class="phub-subtabs" style="margin:0;">
          <button type="button" class="phub-subtab ${state.weaverMode === 'generate' ? 'active' : ''}" data-wmode="generate">
            <span class="fa-solid fa-sparkles"></span> 从零生成新设
          </button>
          <button type="button" class="phub-subtab ${state.weaverMode === 'refine' ? 'active' : ''}" data-wmode="refine">
            <span class="fa-solid fa-feather-pointed"></span> 深度润色与丰满扩写
          </button>
        </div>
        <div class="phub-toolbar-group">
          <button type="button" class="phub-btn" data-action="toggle-template">
            <span class="fa-solid fa-code"></span> ${state.weaverShowTemplate ? '收起 YAML 模板' : '查看/编辑内置模板'}
          </button>
          <button type="button" class="phub-btn" data-action="toggle-drafts">
            <span class="fa-solid fa-box-archive"></span> 草稿箱 (${curSettings.weaver.drafts.length})
          </button>
        </div>
      </div>

      ${draftsHtml}

      ${
        state.weaverShowTemplate
          ? `<div class="phub-subpanel">
              <div class="phub-between">
                <div class="phub-subpanel-title">内置 YAML 模板基石（严格锁定全部键名与年龄分段，严禁 AI 自创小标题或改键名）</div>
                <button type="button" class="phub-btn phub-btn-xs" data-action="reset-template">恢复默认内置模板</button>
              </div>
              <textarea class="phub-textarea phub-output-area" id="phub-weaver-template" rows="9">${escapeHtml(curSettings.weaver.template)}</textarea>
            </div>`
          : ''
      }

      ${renderContextReferencesPanel(curSettings, charName)}

      ${
        state.weaverMode === 'refine'
          ? `<div class="phub-field">
              <div class="phub-between" style="flex-wrap:wrap;gap:6px;">
                <label>待润色 / 扩写的原始人设底稿（简单或不系统化的设定将自动按模板丰满补全）</label>
                <div class="phub-toolbar-group">
                  ${
                    activeVarState.mode === 'variant' && activeVarState.activeVariant
                      ? `<button type="button" class="phub-btn phub-btn-xs" data-action="pull-active-persona">读取当前专属版 (${escapeHtml(activeVarState.activeVariant.name)})</button>
                         <button type="button" class="phub-btn phub-btn-xs" data-action="pull-universal-base">读取默认通用原版</button>`
                      : `<button type="button" class="phub-btn phub-btn-xs" data-action="pull-universal-base">重新读取当前通用原版</button>`
                  }
                </div>
              </div>
              <textarea class="phub-textarea" id="phub-weaver-base" rows="5" placeholder="粘贴或读取要润色扩写的原始人设...">${escapeHtml(state.weaverBaseForDiff)}</textarea>
            </div>`
          : ''
      }

      <div class="phub-field">
        <label>${
          state.weaverMode === 'generate'
            ? '输入你的核心人设要求 / 灵感关键词（最高优先级；未提及的模板字段将默认主动推演丰满，若不希望补充未提及字段请注明）'
            : '输入你的修改与扩写要求（最高优先级；留空则直接将上方简单底稿按内置模板全面扩写丰满；若不希望补充未提及字段请注明）'
        }</label>
        <textarea class="phub-textarea" id="phub-weaver-prompt" rows="3" placeholder="${
          state.weaverMode === 'generate'
            ? '例如：22岁表面温和疏离的古董修复师，擅长微表情观察与旧物鉴伪；直接写简单几句即可，插件会严格按内置模板为你丰满成完整人设...'
            : '可留空一键系统化扩写丰满；也可填写具体要求，例如：结合当前角色卡与开场白把人设改写成适配该角色的专属版本...'
        }">${escapeHtml(state.weaverInput)}</textarea>
      </div>

      <div class="phub-toolbar-row phub-between">
        <div>
          ${
            state.weaverMode === 'refine'
              ? `<label class="phub-checkbox-inline" title="开启后将严格按照内置 YAML 模板的标准键名重构并补全所有缺失板块；关闭则仅在原稿原有格式上自由润色">
                  <input type="checkbox" id="phub-weaver-align-schema" ${curSettings.weaver.alignSchemaInRefine ? 'checked' : ''} />
                  <span>以内置 YAML 模板为基础严格对齐键名并丰满缺失字段</span>
                </label>`
              : `<span class="phub-muted" style="font-size:0.8rem;">优先级：你的明确要求（最优先）➜ 严格锁定内置 YAML 模板并主动丰满 ➜ 已勾选参考源（后台可继续生成）</span>`
          }
        </div>
        <div class="phub-toolbar-group">
          ${
            state.weaverLoading
              ? `<button type="button" class="phub-btn phub-btn-danger" data-action="abort-weaver"><span class="fa-solid fa-stop"></span> 停止生成</button>`
              : `<button type="button" class="phub-btn phub-btn-primary" data-action="run-weaver">
                  <span class="fa-solid fa-wand-magic-sparkles"></span>
                  ${state.weaverMode === 'generate' ? '开始 AI 生成完整人设' : '开始 AI 润色与丰满扩写'}
                </button>`
          }
        </div>
      </div>

      ${renderDiffSectionHtml()}

      <div class="phub-field" style="margin-top:10px;">
        <div class="phub-between">
          <label>生成 / 合并结果编辑区（支持直接手动微调文字，也可在下方继续追加 AI 调整要求）</label>
          <span class="phub-muted phub-num" id="phub-weaver-charcount">${state.weaverOutput.length} 字</span>
        </div>
        <textarea class="phub-textarea phub-output-area" id="phub-weaver-output" rows="10" placeholder="AI 生成或润色后的完整人设将实时流式输出至此处（即使收起面板，也会在后台继续生成并自动保存）...">${escapeHtml(state.weaverOutput)}</textarea>
      </div>

      ${followUpHtml}

      <div class="phub-action-bar phub-between" style="margin-top:10px;">
        <div class="phub-toolbar-group">
          <button type="button" class="phub-btn phub-btn-primary" data-action="save-as-char-variant" title="存为当前人设下的角色关联专属覆盖版（保留原名字与原头像，切至其他角色自动恢复通用原版）">
            <span class="fa-solid fa-masks-theater"></span> ${charName ? `存为「${escapeHtml(charName)}」专属覆盖版` : '存为角色专属覆盖版...'}
          </button>
          <button type="button" class="phub-btn" data-action="apply-to-active" title="更新当前人设的默认通用原版（所有未关联专属版的角色均使用此原版）">
            <span class="fa-solid fa-check-double"></span> 覆盖通用原版 (${escapeHtml(snap.activeName)})
          </button>
          <button type="button" class="phub-btn" data-action="save-manual-draft">
            <span class="fa-solid fa-bookmark"></span> 存入草稿箱
          </button>
        </div>

        <div class="phub-wi-bar">
          <select class="phub-select phub-select-sm" id="phub-wi-select" title="选择要同步写入的世界书">
            ${
              state.worldBooks.length === 0
                ? `<option value="">未检测到世界书</option>`
                : state.worldBooks
                    .map(
                      (b) =>
                        `<option value="${escapeHtml(b)}" ${b === state.selectedWorldBook ? 'selected' : ''}>${escapeHtml(b)}</option>`
                    )
                    .join('')
            }
          </select>
          <button type="button" class="phub-btn" data-action="sync-worldinfo" title="将结果区人设写入所选世界书的 [User人设] 常驻条目">
            <span class="fa-solid fa-globe"></span> 同步至世界书
          </button>
        </div>
      </div>
    `;

    bodyEl.querySelectorAll('[data-wmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.weaverMode = btn.getAttribute('data-wmode') || 'generate';
        curSettings.weaver.lastMode = state.weaverMode;
        if (state.weaverMode === 'refine' && !state.weaverBaseForDiff) {
          state.weaverBaseForDiff = getNativePersonasSnapshot().activeDescription || '';
        }
        saveSettings('weaver-mode-switch');
        renderWeaverTab(bodyEl);
      });
    });

    bodyEl.querySelector('#phub-weaver-prompt')?.addEventListener('input', (e) => {
      state.weaverInput = e.target.value;
      curSettings.weaver.lastPrompt = state.weaverInput;
    });

    bodyEl.querySelector('#phub-weaver-base')?.addEventListener('input', (e) => {
      state.weaverBaseForDiff = e.target.value;
      curSettings.weaver.lastBase = state.weaverBaseForDiff;
    });

    bodyEl.querySelector('#phub-weaver-followup')?.addEventListener('input', (e) => {
      state.weaverFollowUpInput = e.target.value;
      curSettings.weaver.lastFollowUpPrompt = state.weaverFollowUpInput;
    });
    bodyEl.querySelector('#phub-weaver-followup')?.addEventListener('change', (e) => {
      state.weaverFollowUpInput = e.target.value;
      curSettings.weaver.lastFollowUpPrompt = state.weaverFollowUpInput;
      saveSettings('weaver-followup-input');
    });

    bodyEl.querySelector('#phub-weaver-output')?.addEventListener('input', (e) => {
      state.weaverOutput = e.target.value;
      curSettings.weaver.lastOutput = state.weaverOutput;
      const cnt = bodyEl.querySelector('#phub-weaver-charcount');
      if (cnt) cnt.textContent = `${state.weaverOutput.length} 字`;
    });

    bodyEl.querySelector('#phub-weaver-template')?.addEventListener('input', (e) => {
      curSettings.weaver.template = e.target.value;
    });
    bodyEl.querySelector('#phub-weaver-template')?.addEventListener('change', (e) => {
      curSettings.weaver.template = e.target.value;
      saveSettings('weaver-template');
    });

    bodyEl.querySelector('#phub-weaver-align-schema')?.addEventListener('change', (e) => {
      curSettings.weaver.alignSchemaInRefine = e.target.checked;
      saveSettings('weaver-align-schema');
    });

    bodyEl.querySelector('#phub-ctx-char')?.addEventListener('change', (e) => {
      curSettings.weaver.includeCharContext = e.target.checked;
      saveSettings('weaver-ctx-char');
      renderWeaverTab(bodyEl);
    });

    bodyEl.querySelector('#phub-ctx-greeting')?.addEventListener('change', (e) => {
      curSettings.weaver.useGreeting = e.target.checked;
      saveSettings('weaver-ctx-greeting');
      renderWeaverTab(bodyEl);
    });

    bodyEl.querySelector('#phub-ctx-greeting-select')?.addEventListener('change', (e) => {
      curSettings.weaver.selectedGreetingIdx = Number(e.target.value);
      saveSettings('weaver-ctx-greeting-idx');
      renderWeaverTab(bodyEl);
    });

    bodyEl.querySelector('#phub-ctx-wi')?.addEventListener('change', async (e) => {
      curSettings.weaver.useWorldInfo = e.target.checked;
      saveSettings('weaver-ctx-wi');
      if (e.target.checked) {
        await refreshWorldBooksAndEntries();
      } else {
        renderWeaverTab(bodyEl);
      }
    });

    bodyEl.querySelector('#phub-add-extra-wibook-select')?.addEventListener('change', async (e) => {
      const book = e.target.value;
      if (!book) return;
      if (!curSettings.weaver.extraWorldBooks.includes(book)) {
        curSettings.weaver.extraWorldBooks.push(book);
        saveSettings('weaver-add-extra-wibook');
      }
      await ensureWorldBookEntriesLoaded(book);
      state.expandedWiBooks.add(book);
      renderWeaverTab(bodyEl);
    });

    bodyEl.querySelector('#phub-ctx-chat')?.addEventListener('change', (e) => {
      curSettings.weaver.useChatHistory = e.target.checked;
      saveSettings('weaver-ctx-chat');
      renderWeaverTab(bodyEl);
    });

    bodyEl.querySelector('#phub-ctx-chat-limit')?.addEventListener('change', (e) => {
      curSettings.weaver.chatHistoryLimit = Math.max(
        1,
        Math.min(100, Math.floor(Number(e.target.value) || 15))
      );
      saveSettings('weaver-ctx-chat-limit');
    });

    bodyEl.querySelectorAll('[data-action="toggle-wi-entry"]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const book = chk.getAttribute('data-book') || '';
        const uid = chk.getAttribute('data-uid') || '';
        if (!book || !uid) return;
        const set = new Set(curSettings.weaver.wiSelectedUids[book] || []);
        if (chk.checked) set.add(uid);
        else set.delete(uid);
        curSettings.weaver.wiSelectedUids[book] = [...set];
        saveSettings('weaver-wi-entry-toggle');
        renderWeaverTab(bodyEl);
      });
    });

    bodyEl.querySelector('#phub-wi-select')?.addEventListener('change', (e) => {
      state.selectedWorldBook = e.target.value;
    });

    bodyEl.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
      if (action === 'toggle-wi-entry') return;

      el.addEventListener('click', async () => {
        if (action === 'toggle-ctx-panel') {
          state.ctxPanelOpen = !state.ctxPanelOpen;
          renderWeaverTab(bodyEl);
        } else if (action === 'toggle-preview-char') {
          state.previewCharInfo = !state.previewCharInfo;
          renderWeaverTab(bodyEl);
        } else if (action === 'toggle-preview-greeting') {
          state.previewGreeting = !state.previewGreeting;
          renderWeaverTab(bodyEl);
        } else if (action === 'toggle-wi-book-expand') {
          const book = el.getAttribute('data-book') || '';
          if (!book) return;
          if (state.expandedWiBooks.has(book)) {
            state.expandedWiBooks.delete(book);
          } else {
            await ensureWorldBookEntriesLoaded(book);
            state.expandedWiBooks.add(book);
          }
          renderWeaverTab(bodyEl);
        } else if (action === 'wi-select-preset') {
          const book = el.getAttribute('data-book') || '';
          const preset = el.getAttribute('data-preset') || 'enabled';
          const entries = await ensureWorldBookEntriesLoaded(book);
          if (preset === 'all') {
            curSettings.weaver.wiSelectedUids[book] = entries.map((x) => x.uid);
          } else if (preset === 'none') {
            curSettings.weaver.wiSelectedUids[book] = [];
          } else {
            curSettings.weaver.wiSelectedUids[book] = entries
              .filter((x) => x.enabled)
              .map((x) => x.uid);
          }
          saveSettings('weaver-wi-preset');
          renderWeaverTab(bodyEl);
        } else if (action === 'remove-extra-wibook') {
          const book = el.getAttribute('data-book') || '';
          curSettings.weaver.extraWorldBooks = curSettings.weaver.extraWorldBooks.filter(
            (b) => b !== book
          );
          state.expandedWiBooks.delete(book);
          saveSettings('weaver-remove-extra-wibook');
          renderWeaverTab(bodyEl);
        } else if (action === 'toggle-template') {
          state.weaverShowTemplate = !state.weaverShowTemplate;
          renderWeaverTab(bodyEl);
        } else if (action === 'reset-template') {
          curSettings.weaver.template = DEFAULT_USER_YAML_TEMPLATE;
          saveSettings('weaver-template-reset');
          notify('success', '已恢复默认内置 YAML 模板');
          renderWeaverTab(bodyEl);
        } else if (action === 'toggle-drafts') {
          state.showDrafts = !state.showDrafts;
          renderWeaverTab(bodyEl);
        } else if (action === 'pull-active-persona') {
          state.weaverBaseForDiff = getNativePersonasSnapshot().activeDescription || '';
          curSettings.weaver.lastBase = state.weaverBaseForDiff;
          saveSettings('weaver-pull-active');
          renderWeaverTab(bodyEl);
        } else if (action === 'pull-universal-base') {
          const curSnap = getNativePersonasSnapshot();
          state.weaverBaseForDiff = getUniversalBaseDescription(curSnap.activeAvatar, curSnap);
          curSettings.weaver.lastBase = state.weaverBaseForDiff;
          saveSettings('weaver-pull-base');
          renderWeaverTab(bodyEl);
        } else if (action === 'abort-weaver') {
          state.weaverAbort?.abort();
        } else if (action === 'run-weaver') {
          syncDomInputsBeforeUnmount();
          startWeaverBackgroundTask(state.weaverMode === 'refine' ? 'refine' : 'generate');
        } else if (action === 'run-weaver-followup') {
          syncDomInputsBeforeUnmount();
          startWeaverBackgroundTask('followup');
        } else if (action === 'toggle-diff-fold') {
          const idx = Number(el.getAttribute('data-idx'));
          const blk = state.diffBlocks?.[idx];
          if (blk && blk.kind === 'same') {
            blk.collapsed = !blk.collapsed;
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'toggle-diff-block') {
          const idx = Number(el.getAttribute('data-idx'));
          const blk = state.diffBlocks?.[idx];
          if (blk && blk.kind === 'change') {
            blk.accepted = !blk.accepted;
            state.weaverOutput = assembleMergedTextFromBlocks(state.diffBlocks);
            curSettings.weaver.lastOutput = state.weaverOutput;
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'diff-accept-all') {
          if (state.diffBlocks) {
            state.diffBlocks.forEach((b) => {
              if (b.kind === 'change') b.accepted = true;
            });
            state.weaverOutput = assembleMergedTextFromBlocks(state.diffBlocks);
            curSettings.weaver.lastOutput = state.weaverOutput;
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'diff-reject-all') {
          if (state.diffBlocks) {
            state.diffBlocks.forEach((b) => {
              if (b.kind === 'change') b.accepted = false;
            });
            state.weaverOutput = assembleMergedTextFromBlocks(state.diffBlocks);
            curSettings.weaver.lastOutput = state.weaverOutput;
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'accept-merged-diff') {
          if (state.diffBlocks) {
            state.weaverOutput = assembleMergedTextFromBlocks(state.diffBlocks);
            curSettings.weaver.lastOutput = state.weaverOutput;
            state.diffBlocks = null;
            saveSettings('weaver-diff-merged');
            notify('info', '已按所选状态合并至下方结果框，你可继续手动微调或追加调整');
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'save-as-char-variant') {
          if (!state.weaverOutput.trim()) {
            notify('warning', '结果编辑区为空，请先生成或填写人设内容');
            return;
          }
          if (charName) {
            try {
              const res = saveForCurrentCharacterVariant({
                description: state.weaverOutput,
                charName,
                avatarId: snap.activeAvatar,
              });
              notify(
                'success',
                res.updatedExisting
                  ? `已更新并启用「${res.variant.name}」（切至未关联角色将自动恢复默认通用原版）`
                  : `已存为「${res.variant.name}」并立即覆盖生效（切至未关联角色将自动恢复默认通用原版）`
              );
              render();
            } catch (err) {
              notify('error', err instanceof Error ? err.message : String(err));
            }
          } else {
            const key = normalizePersonaKey(snap.activeAvatar);
            state.tab = 'personas';
            state.mobilePersonasSub = 'current';
            curSettings.ui.lastTab = 'personas';
            state.managingVariantsKey = key;
            state.editingVariantDraft = {
              ...normalizePersonaVariant({
                name: '新角色专属版',
                description: state.weaverOutput,
                enabled: true,
                boundCharacters: [],
                skipCharPatches: true,
              }),
              isNew: true,
            };
            saveSettings('jump-to-variant-picker');
            notify('info', '当前未打开角色卡，请勾选要关联的角色并保存专属覆盖版本');
            render();
          }
        } else if (action === 'apply-to-active') {
          if (!state.weaverOutput.trim()) {
            notify('warning', '结果编辑区为空，无法覆盖通用原版');
            return;
          }
          updateUniversalBaseDescription(state.weaverOutput, snap.activeAvatar);
          const curVarState = resolvePersonaVariantState(snap.activeAvatar);
          if (curVarState.mode === 'variant' && curVarState.activeVariant) {
            notify(
              'success',
              `已更新「${snap.activeName}」的默认通用原版（当前角色仍保持专属版「${curVarState.activeVariant.name}」，切至其他角色即生效新原版）`
            );
          } else {
            notify('success', `已覆盖更新「${snap.activeName}」的默认通用原版`);
          }
          render();
        } else if (action === 'save-manual-draft') {
          if (!state.weaverOutput.trim()) {
            notify('warning', '当前结果为空');
            return;
          }
          addWeaverDraft(`手动保存：${snap.activeName}`, state.weaverOutput, charName);
          notify('success', '已保存至草稿箱');
          renderWeaverTab(bodyEl);
        } else if (action === 'load-draft') {
          const id = el.getAttribute('data-id');
          const d = curSettings.weaver.drafts.find((x) => x.id === id);
          if (d) {
            state.weaverOutput = d.content;
            curSettings.weaver.lastOutput = d.content;
            state.showDrafts = false;
            saveSettings('weaver-load-draft');
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'delete-draft') {
          removeWeaverDraft(el.getAttribute('data-id'));
          renderWeaverTab(bodyEl);
        } else if (action === 'sync-worldinfo') {
          if (!state.weaverOutput.trim()) {
            notify('warning', '请先生成或填写要同步的人设内容');
            return;
          }
          try {
            const res = await syncPersonaToWorldBook({
              bookName: state.selectedWorldBook,
              personaName: snap.activeName,
              content: state.weaverOutput,
              constant: state.wiConstant,
            });
            notify('success', `已写入世界书「${res.bookName}」条目：${res.entryComment}`);
          } catch (err) {
            notify('error', err instanceof Error ? err.message : String(err));
          }
        }
      });
    });
  }

  // ==================== Tab 4: 渠道与设置 ====================
  function renderSettingsTab(bodyEl) {
    const curSettings = getSettings();
    const sharedChannels = getSharedChannels();
    const sharedMode = getSharedChannelsMode();
    const builtin = curSettings.api.builtinChannel;

    if (curSettings.api.mode === 'shared' && !curSettings.api.sharedChannelId && sharedChannels[0]) {
      curSettings.api.sharedChannelId = sharedChannels[0].id;
    }

    const sharedSectionHtml =
      curSettings.api.mode === 'shared'
        ? `
          <div class="phub-subpanel">
            <div class="phub-between">
              <div class="phub-subpanel-title">柏宝箱 / 柏宝书共享渠道 (<code>baibai_api_channels</code>)</div>
              ${
                canEditSharedChannels()
                  ? `<button type="button" class="phub-btn phub-btn-xs" data-action="new-shared-channel"><span class="fa-solid fa-plus"></span> 新增共享渠道</button>`
                  : `<span class="phub-muted">只读兼容模式 (旧版柏宝书)</span>`
              }
            </div>
            ${
              sharedChannels.length === 0
                ? `<div class="phub-empty-box">当前尚未检测到柏宝箱或柏宝书已保存的共享渠道。你可以直接点击右上角「新增共享渠道」（保存后柏宝箱/柏宝书也会自动同步识别），或切换为「内置独立副 API」。</div>`
                : `<div class="phub-channel-list">
                    ${sharedChannels
                      .map(
                        (ch) => `
                      <label class="phub-patch-card phub-clickable ${curSettings.api.sharedChannelId === ch.id ? 'is-selected' : ''}">
                        <div class="phub-patch-main">
                          <input type="radio" name="phub-shared-ch" value="${escapeHtml(ch.id)}" ${curSettings.api.sharedChannelId === ch.id ? 'checked' : ''} />
                          <div class="phub-patch-texts">
                            <div class="phub-patch-title">${escapeHtml(ch.name)} <span class="phub-mini-badge">${escapeHtml(ch.model || '未设模型')}</span></div>
                            <div class="phub-muted">${escapeHtml(ch.url || '未填地址')} · ${ch.stream ? '流式开启' : '非流式'}${ch.reasoningEffort ? ` · 思考:${escapeHtml(ch.reasoningEffort)}` : ''}</div>
                          </div>
                          <div class="phub-patch-btns">
                            <button type="button" class="phub-btn phub-btn-xs" data-action="test-shared-ch" data-id="${escapeHtml(ch.id)}">测速/连通</button>
                            ${
                              canEditSharedChannels()
                                ? `<button type="button" class="phub-icon-btn" data-action="edit-shared-ch" data-id="${escapeHtml(ch.id)}"><span class="fa-solid fa-pen"></span></button>`
                                : ''
                            }
                          </div>
                        </div>
                      </label>`
                      )
                      .join('')}
                  </div>`
            }
            ${
              state.editingSharedDraft
                ? renderChannelForm('shared', state.editingSharedDraft)
                : ''
            }
          </div>
        `
        : '';

    const builtinSectionHtml =
      curSettings.api.mode === 'builtin'
        ? `<div class="phub-subpanel">
            <div class="phub-subpanel-title">本插件内置独立副 API 配置（仅本插件自用）</div>
            ${renderChannelForm('builtin', builtin)}
          </div>`
        : '';

    bodyEl.innerHTML = `
      <div class="phub-subpanel">
        <div class="phub-subpanel-title">AI 生成与补丁调用通道选择</div>
        <div class="phub-radio-cards">
          <label class="phub-radio-card ${curSettings.api.mode === 'main' ? 'active' : ''}">
            <input type="radio" name="phub-api-mode" value="main" ${curSettings.api.mode === 'main' ? 'checked' : ''} />
            <div>
              <div class="phub-patch-title">跟随酒馆主对话 API</div>
              <div class="phub-muted">零额外配置，直接使用当前聊天选中的模型与预设端点</div>
            </div>
          </label>
          <label class="phub-radio-card ${curSettings.api.mode === 'shared' ? 'active' : ''}">
            <input type="radio" name="phub-api-mode" value="shared" ${curSettings.api.mode === 'shared' ? 'checked' : ''} />
            <div>
              <div class="phub-patch-title">复用柏宝箱 / 柏宝书共享渠道 (${sharedChannels.length})</div>
              <div class="phub-muted">双向实时同步 <code>baibai_api_channels</code>（当前模式：${escapeHtml(sharedMode)}）</div>
            </div>
          </label>
          <label class="phub-radio-card ${curSettings.api.mode === 'builtin' ? 'active' : ''}">
            <input type="radio" name="phub-api-mode" value="builtin" ${curSettings.api.mode === 'builtin' ? 'checked' : ''} />
            <div>
              <div class="phub-patch-title">插件内置独立副 API</div>
              <div class="phub-muted">单独指定 OpenAI 兼容反代/中转接口，不占用主对话上下文</div>
            </div>
          </label>
        </div>
      </div>

      ${sharedSectionHtml}
      ${builtinSectionHtml}

      <div class="phub-subpanel">
        <div class="phub-subpanel-title">界面外观与原生面板接管</div>
        <div class="phub-form-grid">
          <label class="phub-checkbox-inline" style="font-weight:600;">
            <input type="checkbox" id="phub-ui-takeover-native" ${curSettings.ui.takeoverNativePanel ? 'checked' : ''} />
            <span>接管酒馆原生「用户设定」界面（可选项：关闭后保持酒馆原生面板不变，沿用独立入口弹窗打开人设管家）</span>
          </label>
          <div class="phub-field-row">
            <div class="phub-field">
              <label>工作台配色主题</label>
              <select class="phub-select" id="phub-ui-theme">
                <option value="st" ${curSettings.ui.theme === 'st' ? 'selected' : ''}>自适应跟随酒馆当前美化主题（推荐）</option>
                <option value="cozy" ${curSettings.ui.theme === 'cozy' ? 'selected' : ''}>暖棕羊皮纸 (Cozy Warm)</option>
                <option value="night" ${curSettings.ui.theme === 'night' ? 'selected' : ''}>静谧深夜蓝 (Deep Night)</option>
              </select>
            </div>
            <div class="phub-field">
              <label>背景不透明度兜底：<span id="phub-opacity-val">${escapeHtml(curSettings.ui.modalOpacity ?? 96)}%</span>（防透明 UI 透字）</label>
              <input type="range" min="80" max="100" step="1" id="phub-ui-opacity" value="${escapeHtml(curSettings.ui.modalOpacity ?? 96)}" />
            </div>
          </div>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-ui-enhance-native" ${curSettings.ui.enhanceNativePanel ? 'checked' : ''} />
            <span>未启用完整接管时，在原生用户面板顶部注入搜索与标签筛选栏</span>
          </label>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-ui-show-drawer" ${curSettings.ui.showTweakerDrawer ? 'checked' : ''} />
            <span>未启用完整接管时，在原生人设描述框下方显示「设定微调」状态抽屉</span>
          </label>
        </div>
      </div>

      <div class="phub-subpanel">
        <div class="phub-subpanel-title">全量数据备份与恢复</div>
        <div class="phub-action-bar">
          <button type="button" class="phub-btn" data-action="export-all-backup">
            <span class="fa-solid fa-file-export"></span> 导出插件配置（专属多版本/标签/草稿/微调补丁）
          </button>
          <label class="phub-btn phub-clickable">
            <span class="fa-solid fa-file-import"></span> 从插件备份恢复
            <input type="file" id="phub-import-all-file" accept=".json" style="display:none;" />
          </label>
          <button type="button" class="phub-btn" data-action="native-backup-settings">
            <span class="fa-solid fa-download"></span> 酒馆原生人设导出备份
          </button>
          <button type="button" class="phub-btn" data-action="native-restore-settings">
            <span class="fa-solid fa-upload"></span> 酒馆原生人设导入恢复
          </button>
        </div>
      </div>
    `;

    bodyEl.querySelectorAll('input[name="phub-api-mode"]').forEach((radio) => {
      radio.addEventListener('change', (e) => {
        curSettings.api.mode = e.target.value;
        state.editingSharedDraft = null;
        saveSettings('api-mode-changed');
        render();
      });
    });

    bodyEl.querySelectorAll('input[name="phub-shared-ch"]').forEach((radio) => {
      radio.addEventListener('change', (e) => {
        curSettings.api.sharedChannelId = e.target.value;
        saveSettings('shared-channel-selected');
        render();
      });
    });

    bodyEl.querySelector('#phub-ui-takeover-native')?.addEventListener('change', (e) => {
      const enabled = Boolean(e.target.checked);
      curSettings.ui.takeoverNativePanel = enabled;
      state.temporaryNativeFallback = false;
      saveSettings('ui-takeover-native');
      window.dispatchEvent(
        new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'takeover-toggled' } })
      );
      notify(
        'success',
        enabled
          ? '已开启原生面板接管：点击酒馆顶部「用户设定」图标将直接显示本工作台'
          : '已关闭原生面板接管：酒馆原生用户设定已恢复原样，将沿用单独入口打开本弹窗'
      );
      if (mode === 'modal') {
        render();
      }
    });

    bodyEl.querySelector('#phub-ui-theme')?.addEventListener('change', (e) => {
      curSettings.ui.theme = e.target.value;
      saveSettings('ui-theme');
      render();
    });

    bodyEl.querySelector('#phub-ui-opacity')?.addEventListener('input', (e) => {
      const val = Math.min(100, Math.max(80, Number(e.target.value) || 96));
      curSettings.ui.modalOpacity = val;
      const label = bodyEl.querySelector('#phub-opacity-val');
      if (label) label.textContent = `${val}%`;
      applyAdaptiveThemeVars(hostEl, curSettings.ui);
    });

    bodyEl.querySelector('#phub-ui-opacity')?.addEventListener('change', () => {
      saveSettings('ui-opacity');
    });

    bodyEl.querySelector('#phub-ui-enhance-native')?.addEventListener('change', (e) => {
      curSettings.ui.enhanceNativePanel = e.target.checked;
      saveSettings('ui-enhance-native');
    });

    bodyEl.querySelector('#phub-ui-show-drawer')?.addEventListener('change', (e) => {
      curSettings.ui.showTweakerDrawer = e.target.checked;
      saveSettings('ui-show-drawer');
    });

    bodyEl.querySelector('#phub-import-all-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const normalized = normalizeSettings(parsed);
        Object.assign(curSettings, deepClone(normalized));
        saveSettings('full-backup-restored');
        notify('success', '全量备份配置已恢复');
        window.dispatchEvent(
          new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'takeover-toggled' } })
        );
        render();
      } catch (err) {
        notify('error', `备份文件解析失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });

    bindChannelFormEvents(bodyEl);
  }

  function renderChannelForm(scope, ch) {
    const modelOptionsHtml =
      state.fetchedModels.length > 0
        ? `<datalist id="phub-model-datalist">
            ${state.fetchedModels.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('')}
          </datalist>`
        : '';

    return `
      <div class="phub-form-grid" data-ch-scope="${scope}" style="margin-top:10px;">
        ${
          scope === 'shared'
            ? `<div class="phub-field">
                <label>共享渠道名称</label>
                <input type="text" class="phub-input" id="phub-ch-name" value="${escapeHtml(ch.name)}" placeholder="如：DeepSeek V3 / Gemini Flash" />
              </div>`
            : ''
        }
        <div class="phub-field-row">
          <div class="phub-field">
            <label>API 地址（支持填域名或 /v1）</label>
            <input type="text" class="phub-input" id="phub-ch-url" value="${escapeHtml(ch.url)}" placeholder="https://api.example.com/v1" />
          </div>
          <div class="phub-field">
            <label>API Key</label>
            <input type="password" class="phub-input" id="phub-ch-key" value="${escapeHtml(ch.key)}" placeholder="sk-..." />
          </div>
        </div>
        <div class="phub-field-row">
          <div class="phub-field">
            <label>模型名称</label>
            <div class="phub-input-group">
              <input type="text" class="phub-input" id="phub-ch-model" list="phub-model-datalist" value="${escapeHtml(ch.model)}" placeholder="填写或点击右侧拉取模型" />
              <button type="button" class="phub-btn" data-action="fetch-ch-models">拉取模型</button>
            </div>
            ${modelOptionsHtml}
          </div>
          <div class="phub-field">
            <label>思考强度 reasoning_effort（留空=默认不传）</label>
            <input type="text" class="phub-input" id="phub-ch-effort" value="${escapeHtml(ch.reasoningEffort || '')}" placeholder="留空 / low / medium / high" />
          </div>
        </div>
        <div class="phub-field-row">
          <div class="phub-field">
            <label>温度 Temperature</label>
            <input type="number" step="0.1" min="0" max="2" class="phub-input" id="phub-ch-temp" value="${escapeHtml(ch.temperature)}" />
          </div>
          <div class="phub-field">
            <label>最大回复 Token</label>
            <input type="number" step="256" min="256" class="phub-input" id="phub-ch-max" value="${escapeHtml(ch.maxTokens)}" />
          </div>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-ch-stream" ${ch.stream ? 'checked' : ''} />
            <span>启用 SSE 流式输出</span>
          </label>
        </div>
        <div class="phub-row-end">
          ${scope === 'shared' ? `<button type="button" class="phub-btn" data-action="cancel-shared-form">取消</button>` : ''}
          <button type="button" class="phub-btn" data-action="test-form-channel" ${state.testingApi ? 'disabled' : ''}>
            ${state.testingApi ? '测试中...' : '测试连通性'}
          </button>
          <button type="button" class="phub-btn phub-btn-primary" data-action="save-form-channel" data-scope="${scope}">
            ${scope === 'shared' ? '保存并同步至共享渠道' : '保存内置副 API'}
          </button>
        </div>
      </div>
    `;
  }

  function collectFormChannel(bodyEl, baseObj) {
    return {
      ...baseObj,
      name: bodyEl.querySelector('#phub-ch-name')?.value?.trim() || baseObj.name || '副 API 渠道',
      url: bodyEl.querySelector('#phub-ch-url')?.value?.trim() || '',
      key: bodyEl.querySelector('#phub-ch-key')?.value?.trim() || '',
      model: bodyEl.querySelector('#phub-ch-model')?.value?.trim() || '',
      reasoningEffort: bodyEl.querySelector('#phub-ch-effort')?.value?.trim() || '',
      temperature: Number(bodyEl.querySelector('#phub-ch-temp')?.value ?? 0.8),
      maxTokens: Number(bodyEl.querySelector('#phub-ch-max')?.value ?? 65535),
      stream: Boolean(bodyEl.querySelector('#phub-ch-stream')?.checked),
    };
  }

  function bindChannelFormEvents(bodyEl) {
    bodyEl.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
      el.addEventListener('click', async (e) => {
        e.stopPropagation();
        const curSettings = getSettings();

        if (action === 'new-shared-channel') {
          state.editingSharedDraft = normalizeSharedChannel({ name: '新共享渠道', stream: true });
          renderSettingsTab(bodyEl);
        } else if (action === 'edit-shared-ch') {
          const id = el.getAttribute('data-id');
          const found = getSharedChannels().find((c) => c.id === id);
          if (found) {
            state.editingSharedDraft = found;
            renderSettingsTab(bodyEl);
          }
        } else if (action === 'cancel-shared-form') {
          state.editingSharedDraft = null;
          renderSettingsTab(bodyEl);
        } else if (action === 'test-shared-ch') {
          const id = el.getAttribute('data-id');
          const found = getSharedChannels().find((c) => c.id === id);
          if (!found) return;
          notify('info', `正在测试共享渠道「${found.name}」...`);
          const res = await testApiChannel(found);
          notify(res.ok ? 'success' : 'error', res.message);
        } else if (action === 'fetch-ch-models') {
          const base = state.editingSharedDraft || curSettings.api.builtinChannel;
          const draft = collectFormChannel(bodyEl, base);
          try {
            const models = await fetchChannelModels(draft);
            state.fetchedModels = models;
            if (state.editingSharedDraft) Object.assign(state.editingSharedDraft, draft);
            else Object.assign(curSettings.api.builtinChannel, draft);
            notify('success', `成功拉取 ${models.length} 个模型，可在模型输入框下拉选择`);
            renderSettingsTab(bodyEl);
          } catch (err) {
            notify('error', err instanceof Error ? err.message : String(err));
          }
        } else if (action === 'test-form-channel') {
          const base = state.editingSharedDraft || curSettings.api.builtinChannel;
          const draft = collectFormChannel(bodyEl, base);
          state.testingApi = true;
          renderSettingsTab(bodyEl);
          const res = await testApiChannel(draft);
          state.testingApi = false;
          if (res.ok && res.normalizedUrl) {
            draft.url = res.normalizedUrl;
          }
          if (state.editingSharedDraft) Object.assign(state.editingSharedDraft, draft);
          else Object.assign(curSettings.api.builtinChannel, draft);
          notify(res.ok ? 'success' : 'error', res.message);
          renderSettingsTab(bodyEl);
        } else if (action === 'save-form-channel') {
          const scope = el.getAttribute('data-scope');
          if (scope === 'shared' && state.editingSharedDraft) {
            const draft = collectFormChannel(bodyEl, state.editingSharedDraft);
            try {
              const saved = upsertSharedChannel(draft);
              curSettings.api.sharedChannelId = saved.id;
              state.editingSharedDraft = null;
              saveSettings('shared-ch-saved');
              notify('success', `共享渠道「${saved.name}」已保存并同步至柏宝箱/柏宝书`);
              render();
            } catch (err) {
              notify('error', err instanceof Error ? err.message : String(err));
            }
          } else {
            const draft = collectFormChannel(bodyEl, curSettings.api.builtinChannel);
            Object.assign(curSettings.api.builtinChannel, draft);
            saveSettings('builtin-ch-saved');
            notify('success', '内置独立副 API 配置已保存');
            render();
          }
        } else if (action === 'export-all-backup') {
          const blob = new Blob([JSON.stringify(getSettings(), null, 2)], {
            type: 'application/json',
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `st-persona-hub-backup-${new Date().toISOString().slice(0, 10)}.json`;
          a.click();
          URL.revokeObjectURL(url);
        } else if (action === 'native-backup-settings') {
          if (!triggerNativePersonasBackup()) {
            notify('warning', '未检测到酒馆原生人设备份按钮');
          }
        } else if (action === 'native-restore-settings') {
          if (!triggerNativePersonasRestore()) {
            notify('warning', '未检测到酒馆原生人设恢复按钮');
          }
        }
      });
    });
  }

  const hooks = {
    onFullRender: () => {
      if (!destroyed && hostEl.isConnected) {
        syncDomInputsBeforeUnmount();
        render();
      }
    },
    onSafeRefresh: () => {
      if (destroyed || !hostEl.isConnected) return;
      const activeEl = document.activeElement;
      const focusedInsideInput =
        activeEl &&
        hostEl.contains(activeEl) &&
        (activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'SELECT');
      if (focusedInsideInput) return;
      render();
    },
    onRefreshWorldBooks: () => {
      if (!destroyed && hostEl.isConnected) {
        refreshWorldBooksAndEntries();
      }
    },
    onStreamDelta: (fullText) => {
      if (destroyed || !hostEl.isConnected || state.tab !== 'weaver') return;
      const ta = hostEl.querySelector('#phub-weaver-output');
      if (ta) {
        ta.value = fullText;
        ta.scrollTop = ta.scrollHeight;
      }
      const cnt = hostEl.querySelector('#phub-weaver-charcount');
      if (cnt) cnt.textContent = `${fullText.length} 字`;
    },
    unmount: () => {
      if (destroyed) return;
      destroyed = true;
      syncDomInputsBeforeUnmount();
      saveSettings(`${mode}-unmount-autosave`);
      tweakerInstance?.unmount?.();
      tweakerInstance = null;
      window.removeEventListener(PHUB_STATE_CHANGED_EVENT, handleExternalStateChange);
    },
  };

  if (state.tab === 'weaver') {
    refreshWorldBooksAndEntries();
  }
  render();

  return hooks;
}

/**
 * 将 Persona Hub 工作台直接内嵌挂载到酒馆原生 `#persona-management-block` 容器内
 */
export function mountInlinePersonaHubWorkspace(hostEl) {
  if (typeof document === 'undefined' || !hostEl) return null;
  if (activeInlineEl === hostEl && activeInlineHooks && hostEl.childElementCount > 0) {
    activeInlineHooks.onSafeRefresh();
    return activeInlineHooks;
  }

  if (activeInlineHooks) {
    activeInlineHooks.unmount();
    activeInlineHooks = null;
    activeInlineEl = null;
  }

  activeInlineEl = hostEl;
  activeInlineHooks = createWorkspaceController(hostEl, { mode: 'inline' });
  return activeInlineHooks;
}

export function refreshInlinePersonaHubWorkspace() {
  activeInlineHooks?.onSafeRefresh?.();
}

export function unmountInlinePersonaHubWorkspace() {
  if (activeInlineHooks) {
    activeInlineHooks.unmount();
    activeInlineHooks = null;
  }
  if (activeInlineEl) {
    activeInlineEl.innerHTML = '';
    activeInlineEl = null;
  }
}

/**
 * 打开 Persona Hub 工作台：
 * - 若未开启原生接管、处于临时原生界面、点击了单独入口（forceModal=true）或原生抽屉当前未展开，均以独立防误关弹窗打开；
 * - 仅当原生接管抽屉已处于当前可见状态且未指定 forceModal 时，直接在已展开的内嵌工作台中切换分页。
 */
export function openPersonaHubModal(initialTab = '', subOption = '', options = {}) {
  if (typeof document === 'undefined') return;
  applyNavigationIntent(initialTab, subOption);

  const settings = getSettings();
  const forceModal = Boolean(options?.forceModal);
  const canReuseOpenInline =
    !forceModal &&
    settings.ui.takeoverNativePanel &&
    !hubSession.temporaryNativeFallback &&
    isInlineWorkspaceVisible();

  if (canReuseOpenInline) {
    if (hubSession.tab === 'weaver') {
      activeInlineHooks?.onRefreshWorldBooks?.();
    }
    activeInlineHooks?.onFullRender?.();
    return;
  }

  // 独立防误关弹窗模式（点击外部遮罩绝不关闭，仅点右上角 × 关闭）
  if (activeModalHooks) {
    activeModalHooks.unmount();
    activeModalHooks = null;
  }
  if (activeModalEl) {
    activeModalEl.remove();
    activeModalEl = null;
  }

  const overlay = document.createElement('div');
  overlay.className = 'phub-modal-overlay';
  overlay.dataset.theme = settings.ui.theme || 'st';
  activeModalEl = overlay;

  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) e.stopPropagation();
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) e.stopPropagation();
  });

  function closeModal() {
    if (activeModalHooks) {
      activeModalHooks.unmount();
      activeModalHooks = null;
    }
    if (activeModalEl === overlay) {
      activeModalEl = null;
    }
    overlay.remove();
    if (hubSession.weaverLoading || isTweakerAiRunning()) {
      notify('info', 'AI 任务正在后台继续生成，完成后会自动通知并保存结果');
    }
  }

  document.body.appendChild(overlay);
  activeModalHooks = createWorkspaceController(overlay, {
    mode: 'modal',
    onClose: closeModal,
  });
}
