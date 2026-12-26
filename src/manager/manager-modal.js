/**
 * Persona Hub (User人设管家) 统一四合一工作台弹窗
 * 页签：
 * 1. 人设库管理（单人设多版本·角色关联专属覆盖管理、分组标签、搜索、大卡片/紧凑视图、角色/聊天绑定角标、快速切换与编辑）
 * 2. AI 生成与润色（剧情/角色卡/开场白/世界书参考源勾选 + 从零生成 / 深度润色扩写 + 分块 Diff 对比合并 + 结果多轮追加调整 + 存为角色专属覆盖版 + 后台继续生成 + 草稿箱 + 世界书同步）
 * 3. 设定微调补丁（角色级/聊天级无损补丁 + 专属版自动防冲突跳过提示 + 常用条目库 + AI 角色世界观适配补丁）
 * 4. 渠道与设置（跟随主 API / 柏宝箱·柏宝书共享渠道 baibai_api_channels / 内置独立副 API）
 */

import {
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
  PHUB_STATE_CHANGED_EVENT,
  DEFAULT_USER_YAML_TEMPLATE,
} from '../constants.js';
import {
  getNativePersonasSnapshot,
  selectNativePersona,
  createOrDuplicateNativePersona,
  getCurrentCharacterName,
  getCurrentChatCompositeKey,
  listAllCharacterNames,
  getFullCharacterInfoText,
  getCharacterGreetingsList,
  getRecentChatHistoryText,
  notify,
} from '../core/tavern-adapter.js';
import {
  getSettings,
  saveSettings,
  getPersonaMeta,
  setPersonaMeta,
  getAllPersonaTags,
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
  CHAT_OVERRIDE_FORCE_BASE,
  normalizePersonaKey,
  getUniversalBaseDescription,
  getChatVariantOverrideValue,
  setChatVariantOverride,
  resolvePersonaVariantState,
  updateUniversalBaseDescription,
  upsertPersonaVariant,
  saveForCurrentCharacterVariant,
  togglePersonaVariantEnabled,
  deletePersonaVariant,
  promoteVariantToUniversalBase,
} from './persona-variants.js';
import { applyAdaptiveThemeVars } from '../core/theme-sync.js';

let activeModalEl = null;
let activeModalHooks = null;
let sessionHydrated = false;

/**
 * 模块级常驻工作台会话状态（关闭弹窗不丢失编辑内容，不中断后台流式生成任务）
 */
const hubSession = {
  tab: 'personas', // 'personas' | 'weaver' | 'tweaker' | 'settings'
  tweakerSubTab: '',
  // Personas tab & Variant Manager
  searchQuery: '',
  editingAvatarId: null,
  editingDescText: '',
  editingTagsText: '',
  editingNoteText: '',
  creatingPersona: false,
  newPersonaName: '',
  newPersonaDesc: '',
  managingVariantsKey: '',
  editingVariantDraft: null,
  variantCharSearch: '',
  manualCharInput: '',
  confirmVariantActionKey: '',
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
 * 模块级后台 AI 生成 / 润色 / 追加调整执行器（关闭弹窗不会中断请求）
 */
function startWeaverBackgroundTask(taskKind) {
  if (hubSession.weaverLoading) return;

  const settings = getSettings();
  const charName = getCurrentCharacterName();
  const prevOutputSnapshot = hubSession.weaverOutput;

  // 先做前置校验，避免进入 loading 后立即报错清空已有结果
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
    // 追加调整前先将上一版结果固化为对比基准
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
  activeModalHooks?.onFullRender?.();

  (async () => {
    let streamedAny = false;
    try {
      const contextSources = await collectSelectedContextSources();

      const onDelta = (_delta, full) => {
        streamedAny = true;
        hubSession.weaverOutput = full;
        settings.weaver.lastOutput = full;
        activeModalHooks?.onStreamDelta?.(full);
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

      const modalOpen = Boolean(activeModalEl);
      if (!modalOpen) {
        notify(
          'success',
          `后台 AI 人设${draftTag}已完成（已自动备份至草稿箱），打开「人设管家」即可查看`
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
      activeModalHooks?.onFullRender?.();
    }
  })();
}

export function openPersonaHubModal(initialTab = '', subOption = '') {
  if (typeof document === 'undefined') return;
  hydrateSessionIfNeeded();

  if (activeModalEl) {
    activeModalEl.remove();
    activeModalEl = null;
    activeModalHooks = null;
  }

  const state = hubSession;
  const settings = getSettings();

  if (initialTab) {
    state.tab = initialTab;
    settings.ui.lastTab = initialTab;
  }

  if (initialTab === 'tweaker' && subOption) {
    state.tweakerSubTab = subOption;
  } else {
    state.tweakerSubTab = '';
  }

  if (initialTab === 'personas' && typeof subOption === 'string' && subOption.startsWith('variants:')) {
    const rawKey = subOption.slice('variants:'.length);
    state.managingVariantsKey = normalizePersonaKey(
      rawKey || getNativePersonasSnapshot().activeAvatar
    );
    state.editingVariantDraft = null;
    state.confirmVariantActionKey = '';
    state.editingAvatarId = null;
    state.creatingPersona = false;
  }

  if (initialTab === 'weaver' && subOption === 'refine') {
    state.weaverMode = 'refine';
    settings.weaver.lastMode = 'refine';
    // 若当前不在生成中且底稿为空，自动载入当前激活人设文本
    if (!state.weaverLoading && !state.weaverBaseForDiff.trim()) {
      state.weaverBaseForDiff = getNativePersonasSnapshot().activeDescription || '';
    }
  } else if (initialTab === 'weaver' && subOption === 'generate') {
    state.weaverMode = 'generate';
    settings.weaver.lastMode = 'generate';
  }

  // 检测角色是否切换，若切换了角色则刷新当前绑定世界书与默认开场白匹配
  const curCharName = getCurrentCharacterName();
  if (curCharName !== state.lastSeenCharKey) {
    state.lastSeenCharKey = curCharName;
    state.boundWorldBooks = getContextBoundWorldBooks();
    const { activeSwipeIndex } = getCharacterGreetingsList();
    settings.weaver.selectedGreetingIdx = activeSwipeIndex;
  } else if (state.boundWorldBooks.length === 0) {
    state.boundWorldBooks = getContextBoundWorldBooks();
  }

  const overlay = document.createElement('div');
  overlay.className = 'phub-modal-overlay';
  overlay.dataset.theme = settings.ui.theme || 'st';
  activeModalEl = overlay;

  // 防误触保护：点击弹窗外部遮罩区域绝不关闭窗口（仅允许点击右上角 × 关闭），同时阻止事件冒泡以免误收起酒馆底层抽屉
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) {
      e.stopPropagation();
    }
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      e.stopPropagation();
    }
  });

  let tweakerInstance = null;

  function syncDomInputsBeforeUnmount() {
    // Personas & Variant Manager 输入状态保护
    const newNameIn = overlay.querySelector('#phub-new-persona-name');
    if (newNameIn) state.newPersonaName = newNameIn.value;
    const newDescTa = overlay.querySelector('#phub-new-persona-desc');
    if (newDescTa) state.newPersonaDesc = newDescTa.value;
    const editTagsIn = overlay.querySelector('#phub-edit-tags');
    if (editTagsIn) state.editingTagsText = editTagsIn.value;
    const editNoteIn = overlay.querySelector('#phub-edit-note');
    if (editNoteIn) state.editingNoteText = editNoteIn.value;
    const editDescTa = overlay.querySelector('#phub-edit-desc');
    if (editDescTa) state.editingDescText = editDescTa.value;

    if (state.editingVariantDraft) {
      const varNameIn = overlay.querySelector('#phub-var-name');
      if (varNameIn) state.editingVariantDraft.name = varNameIn.value;
      const varDescTa = overlay.querySelector('#phub-var-desc');
      if (varDescTa) state.editingVariantDraft.description = varDescTa.value;
      const varEnabledChk = overlay.querySelector('#phub-var-enabled');
      if (varEnabledChk) state.editingVariantDraft.enabled = varEnabledChk.checked;
      const varSkipChk = overlay.querySelector('#phub-var-skip-patches');
      if (varSkipChk) state.editingVariantDraft.skipCharPatches = varSkipChk.checked;
      const varManualCharIn = overlay.querySelector('#phub-var-manual-char');
      if (varManualCharIn) state.manualCharInput = varManualCharIn.value;
    }

    // Weaver 输入状态保护
    const promptTa = overlay.querySelector('#phub-weaver-prompt');
    if (promptTa) state.weaverInput = promptTa.value;
    const baseTa = overlay.querySelector('#phub-weaver-base');
    if (baseTa) state.weaverBaseForDiff = baseTa.value;
    const outTa = overlay.querySelector('#phub-weaver-output');
    if (outTa && !state.weaverLoading) state.weaverOutput = outTa.value;
    const followTa = overlay.querySelector('#phub-weaver-followup');
    if (followTa) state.weaverFollowUpInput = followTa.value;
    const tplTa = overlay.querySelector('#phub-weaver-template');
    if (tplTa && tplTa.value.trim()) settings.weaver.template = tplTa.value;
    persistWeaverDraftState();
  }

  function closeModal() {
    // 重要：关闭弹窗仅自动保存输入状态并卸载视图，绝不中断后台正在运行的 AI 生成任务！
    syncDomInputsBeforeUnmount();
    saveSettings('modal-close-autosave');
    tweakerInstance?.unmount?.();
    tweakerInstance = null;
    window.removeEventListener(PHUB_STATE_CHANGED_EVENT, handleExternalStateChange);
    if (activeModalEl === overlay) {
      activeModalEl = null;
      activeModalHooks = null;
    }
    overlay.remove();
    if (state.weaverLoading || isTweakerAiRunning()) {
      notify('info', 'AI 任务正在后台继续生成，完成后会自动通知并保存结果');
    }
  }

  activeModalHooks = {
    onFullRender: () => {
      if (activeModalEl === overlay) render();
    },
    onStreamDelta: (fullText) => {
      if (activeModalEl !== overlay || state.tab !== 'weaver') return;
      const ta = overlay.querySelector('#phub-weaver-output');
      if (ta) {
        ta.value = fullText;
        ta.scrollTop = ta.scrollHeight;
      }
      const cnt = overlay.querySelector('#phub-weaver-charcount');
      if (cnt) cnt.textContent = `${fullText.length} 字`;
    },
  };

  function handleExternalStateChange(e) {
    const reason = e?.detail?.reason;
    if (reason === 'shared-channels-sync' && state.tab === 'settings') {
      render();
    } else if (reason === 'chat-changed' || reason === 'variant-avatar-switched') {
      state.boundWorldBooks = getContextBoundWorldBooks();
      const { activeSwipeIndex } = getCharacterGreetingsList();
      getSettings().weaver.selectedGreetingIdx = activeSwipeIndex;
      if (state.tab === 'tweaker' || state.tab === 'weaver' || state.tab === 'personas') {
        syncDomInputsBeforeUnmount();
        render();
      }
    } else if (reason === 'bg-task-status') {
      const badgeHost = overlay.querySelector('#phub-header-bg-status');
      if (badgeHost) {
        badgeHost.innerHTML = renderHeaderBgTaskBadge();
      }
    }
  }
  window.addEventListener(PHUB_STATE_CHANGED_EVENT, handleExternalStateChange);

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
      if (activeModalEl === overlay && state.tab === 'weaver') {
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
          ? '后台正在追加调整人设...'
          : state.weaverTaskKind === 'refine'
            ? '后台正在润色扩写人设...'
            : '后台正在生成人设...';
      return `<span class="phub-bg-task-pill"><span class="fa-solid fa-spinner fa-spin"></span> ${escapeHtml(label)}</span>`;
    }
    if (isTweakerAiRunning()) {
      return `<span class="phub-bg-task-pill"><span class="fa-solid fa-spinner fa-spin"></span> 后台正在生成世界观微调补丁...</span>`;
    }
    return '';
  }

  function render() {
    const curSettings = getSettings();
    applyAdaptiveThemeVars(overlay, curSettings.ui);
    const apiSummary = resolveActiveApiSummary();

    overlay.innerHTML = `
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

        <nav class="phub-main-tabs">
          <button type="button" class="phub-main-tab ${state.tab === 'personas' ? 'active' : ''}" data-tab="personas">
            <span class="fa-solid fa-users-viewfinder"></span> 人设库与专属版本
          </button>
          <button type="button" class="phub-main-tab ${state.tab === 'weaver' ? 'active' : ''}" data-tab="weaver">
            <span class="fa-solid ${state.weaverLoading ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></span> AI 生成与润色
          </button>
          <button type="button" class="phub-main-tab ${state.tab === 'tweaker' ? 'active' : ''}" data-tab="tweaker">
            <span class="fa-solid ${isTweakerAiRunning() ? 'fa-spinner fa-spin' : 'fa-sliders'}"></span> 设定微调补丁
          </button>
          <button type="button" class="phub-main-tab ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">
            <span class="fa-solid fa-plug"></span> 渠道与设置
          </button>
        </nav>

        <main class="phub-modal-body" id="phub-modal-body"></main>
      </div>
    `;

    overlay.querySelector('[data-action="close-modal"]')?.addEventListener('click', closeModal);

    overlay.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncDomInputsBeforeUnmount();
        tweakerInstance?.unmount?.();
        tweakerInstance = null;
        state.tab = btn.getAttribute('data-tab') || 'personas';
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
    const bodyEl = overlay.querySelector('#phub-modal-body');
    if (!bodyEl) return;

    if (state.tab !== 'tweaker') {
      tweakerInstance?.unmount?.();
      tweakerInstance = null;
    }

    if (state.tab === 'personas') {
      renderPersonasTab(bodyEl);
    } else if (state.tab === 'weaver') {
      renderWeaverTab(bodyEl);
    } else if (state.tab === 'tweaker') {
      tweakerInstance = mountTweakerWorkbench(bodyEl, state.tweakerSubTab);
      state.tweakerSubTab = '';
    } else if (state.tab === 'settings') {
      renderSettingsTab(bodyEl);
    }
  }

  // ==================== Tab 1: 人设库与单人设多版本专属覆盖管理 ====================
  function renderVariantManagerSubpanel(snap) {
    if (!state.managingVariantsKey) return '';

    const targetKey = normalizePersonaKey(state.managingVariantsKey);
    const activeKey = normalizePersonaKey(snap.activeAvatar);
    const isTargetActive = targetKey === activeKey;
    const matchedItem = snap.items.find((x) => normalizePersonaKey(x.avatarId) === targetKey);
    const personaDisplayName = matchedItem?.name || snap.activeName || '当前默认人设';

    const vState = resolvePersonaVariantState(targetKey, snap);
    const chatCompositeKey = getCurrentChatCompositeKey();
    const curChatOverride = chatCompositeKey
      ? getChatVariantOverrideValue(targetKey, chatCompositeKey)
      : '';

    const chatOverrideBarHtml =
      isTargetActive && chatCompositeKey && vState.variants.length > 0
        ? `
          <div class="phub-toolbar-row phub-between" style="padding:7px 10px;border:1px solid var(--phub-border);border-radius:8px;background:var(--phub-bg-elevated);margin-bottom:8px;">
            <span class="phub-muted" style="font-size:0.8rem;">
              <span class="fa-solid fa-comments" style="color:var(--phub-accent);"></span>
              当前聊天（<strong>${escapeHtml(vState.charName || '未命名角色')}</strong>）临时版本策略：
            </span>
            <select class="phub-select phub-select-sm" id="phub-chat-var-override" style="min-width:240px;">
              <option value="" ${curChatOverride === '' ? 'selected' : ''}>自动按角色关联匹配（默认）</option>
              <option value="${CHAT_OVERRIDE_FORCE_BASE}" ${curChatOverride === CHAT_OVERRIDE_FORCE_BASE ? 'selected' : ''}>在此聊天强制使用【默认通用原版】</option>
              ${vState.variants
                .map(
                  (v) =>
                    `<option value="${escapeHtml(v.id)}" ${curChatOverride === v.id ? 'selected' : ''}>在此聊天临时指定专属版：${escapeHtml(v.name)}</option>`
                )
                .join('')}
            </select>
          </div>
        `
        : '';

    // 专属版本新建/编辑表单
    let variantEditorHtml = '';
    if (state.editingVariantDraft) {
      const draft = state.editingVariantDraft;
      const allKnownChars = listAllCharacterNames();
      const mergedChars = [];
      const seenChars = new Set();
      for (const c of [...(draft.boundCharacters || []), ...allKnownChars]) {
        const clean = typeof c === 'string' ? c.trim() : '';
        if (clean && !seenChars.has(clean)) {
          seenChars.add(clean);
          mergedChars.push(clean);
        }
      }
      const charQ = state.variantCharSearch.trim().toLowerCase();
      const visibleChars = charQ
        ? mergedChars.filter((c) => c.toLowerCase().includes(charQ))
        : mergedChars;
      const boundSet = new Set(draft.boundCharacters || []);

      variantEditorHtml = `
        <div class="phub-subpanel" style="border-color:var(--phub-accent);margin-bottom:10px;">
          <div class="phub-between">
            <div class="phub-subpanel-title">
              <span class="fa-solid fa-masks-theater" style="color:var(--phub-accent);"></span>
              ${draft.isNew ? '新建角色关联专属覆盖版本' : `编辑专属覆盖版本：${escapeHtml(draft.name)}`}
            </div>
            <label class="phub-checkbox-inline">
              <input type="checkbox" id="phub-var-enabled" ${draft.enabled !== false ? 'checked' : ''} />
              <span>启用此专属覆盖版</span>
            </label>
          </div>
          <div class="phub-form-grid">
            <div class="phub-field">
              <label>专属版本名称（仅用于区分版本，聊天时仍保留「${escapeHtml(personaDisplayName)}」的原名字与原头像）</label>
              <input type="text" class="phub-input" id="phub-var-name" value="${escapeHtml(draft.name)}" placeholder="例如：梁既明 (2010) 专属版 / 赛博世界线版" />
            </div>

            <div class="phub-field">
              <label>选择要触发覆盖的关联角色（可多选；仅在进入已勾选角色时覆盖原版，切到其他角色自动恢复通用原版）</label>
              <div class="phub-char-picker-box">
                <div class="phub-toolbar-row phub-between">
                  <div class="phub-toolbar-group" style="flex:1;">
                    <input type="search" class="phub-input" id="phub-var-char-search" style="max-width:190px;padding:4px 9px;" value="${escapeHtml(state.variantCharSearch)}" placeholder="筛选角色卡名称..." />
                    <input type="text" class="phub-input" id="phub-var-manual-char" style="max-width:175px;padding:4px 9px;" value="${escapeHtml(state.manualCharInput)}" placeholder="或手动输入角色名..." />
                    <button type="button" class="phub-btn phub-btn-xs" data-action="add-manual-bound-char">添加关联</button>
                  </div>
                  <div class="phub-toolbar-group">
                    ${
                      vState.charName
                        ? `<button type="button" class="phub-btn phub-btn-xs ${boundSet.has(vState.charName) ? 'phub-btn-active' : ''}" data-action="bind-current-char">
                            <span class="fa-solid fa-user-check"></span> ${boundSet.has(vState.charName) ? '已关联当前角色' : `关联当前角色 (${escapeHtml(vState.charName)})`}
                          </button>`
                        : ''
                    }
                    ${
                      boundSet.size > 0
                        ? `<button type="button" class="phub-btn phub-btn-xs" data-action="clear-bound-chars">清空已选 (${boundSet.size})</button>`
                        : ''
                    }
                  </div>
                </div>
                ${
                  visibleChars.length === 0
                    ? `<div class="phub-muted" style="font-size:0.79rem;padding:4px 2px;">未读取到匹配的角色列表，可在上方「手动输入角色名」中填写角色卡名字并点击添加关联。</div>`
                    : `<div class="phub-char-chips-scroll">
                        ${visibleChars
                          .map((cName) => {
                            const isBound = boundSet.has(cName);
                            return `<button type="button" class="phub-char-pick-chip ${isBound ? 'is-bound' : ''}" data-action="toggle-bound-char" data-char="${escapeHtml(cName)}">
                              <span class="fa-solid ${isBound ? 'fa-check' : 'fa-plus'}" style="font-size:0.7rem;"></span>
                              <span>${escapeHtml(cName)}${cName === vState.charName ? ' [当前]' : ''}</span>
                            </button>`;
                          })
                          .join('')}
                      </div>`
                }
              </div>
            </div>

            <label class="phub-checkbox-inline">
              <input type="checkbox" id="phub-var-skip-patches" ${draft.skipCharPatches !== false ? 'checked' : ''} />
              <span>启用此专属版时自动跳过该角色的「角色级微调补丁」（推荐，防止给通用原版写的旧补丁误伤专属全文；聊天级补丁仍保留）</span>
            </label>

            <div class="phub-field">
              <div class="phub-between">
                <label>专属版本完整人设正文（启用后将整体覆盖人设框内容）</label>
                <div class="phub-toolbar-group">
                  <button type="button" class="phub-btn phub-btn-xs" data-action="fill-var-from-base">填入【默认通用原版】作为底稿</button>
                  ${
                    state.weaverOutput.trim()
                      ? `<button type="button" class="phub-btn phub-btn-xs" data-action="fill-var-from-weaver">填入【AI 生成结果框】内容</button>`
                      : ''
                  }
                </div>
              </div>
              <textarea class="phub-textarea phub-output-area" id="phub-var-desc" rows="9" placeholder="输入或从通用原版/AI生成结果填入该角色专属的完整人设...">${escapeHtml(draft.description)}</textarea>
            </div>

            <div class="phub-row-end">
              <button type="button" class="phub-btn" data-action="cancel-variant-edit">取消</button>
              <button type="button" class="phub-btn phub-btn-primary" data-action="save-variant-edit">
                <span class="fa-solid fa-floppy-disk"></span> 保存专属覆盖版本
              </button>
            </div>
          </div>
        </div>
      `;
    }

    const variantsListHtml =
      vState.variants.length === 0
        ? `<div class="phub-empty-box" style="padding:16px 12px;">
            该人设下尚未创建角色专属覆盖版本。你可以点击右上角「+ 新建角色专属版本」，或在「AI 生成与润色」生成完成后直接点击「存为角色专属覆盖版」。
          </div>`
        : `<div class="phub-variant-list">
            ${vState.variants
              .map((v) => {
                const isLiveNow =
                  isTargetActive && vState.mode === 'variant' && vState.activeVariant?.id === v.id;
                const askPromoteKey = `promote:${v.id}`;
                const askDelKey = `del:${v.id}`;

                let statusBadge = '';
                if (isLiveNow) {
                  statusBadge = `<span class="phub-mini-badge phub-badge-variant-on">当前覆盖生效中${vState.reason === 'chat-pinned' ? ' (聊天临时指定)' : ''}</span>`;
                } else if (!v.enabled) {
                  statusBadge = `<span class="phub-mini-badge">已暂停</span>`;
                } else if (v.boundCharacters.length === 0) {
                  statusBadge = `<span class="phub-mini-badge phub-badge-lock">未选关联角色（暂不触发）</span>`;
                } else {
                  statusBadge = `<span class="phub-mini-badge">已启用待命（切入关联角色自动覆盖）</span>`;
                }

                return `
                  <div class="phub-variant-card ${isLiveNow ? 'is-live' : ''} ${!v.enabled ? 'is-paused' : ''}">
                    <div class="phub-between" style="gap:8px;flex-wrap:wrap;">
                      <div class="phub-toolbar-group">
                        <input type="checkbox" title="启用/暂停此角色专属版本" data-action="toggle-variant-enabled" data-vid="${escapeHtml(v.id)}" ${v.enabled ? 'checked' : ''} />
                        <strong style="font-size:0.9rem;">${escapeHtml(v.name)}</strong>
                        ${statusBadge}
                        <span class="phub-muted" style="font-size:0.78rem;">${v.description.length} 字</span>
                      </div>
                      <div class="phub-toolbar-group">
                        <button type="button" class="phub-btn phub-btn-xs" data-action="edit-variant" data-vid="${escapeHtml(v.id)}">
                          <span class="fa-solid fa-pen-to-square"></span> 编辑 / 关联角色
                        </button>
                        <button type="button" class="phub-btn phub-btn-xs" data-action="diff-variant-vs-base" data-vid="${escapeHtml(v.id)}" title="在 Diff 对比视图中对比通用原版与该专属版的差异">
                          对比原版
                        </button>
                        <button type="button" class="phub-btn phub-btn-xs" data-action="refine-variant" data-vid="${escapeHtml(v.id)}" title="将此专属版载入 AI 润色扩写页">
                          AI 润色
                        </button>
                        ${
                          state.confirmVariantActionKey === askPromoteKey
                            ? `<button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-action="confirm-promote-variant" data-vid="${escapeHtml(v.id)}">确认覆盖原版？</button>`
                            : `<button type="button" class="phub-btn phub-btn-xs" data-action="ask-promote-variant" data-vid="${escapeHtml(v.id)}" title="将此专属版本内容提升设为新的默认通用原版">设为通用原版</button>`
                        }
                        <button type="button" class="phub-btn phub-btn-xs" data-action="fork-variant-persona" data-vid="${escapeHtml(v.id)}" title="将此专属版另存为一张全新的独立 User 人设卡片">
                          拆为独立人设
                        </button>
                        ${
                          state.confirmVariantActionKey === askDelKey
                            ? `<button type="button" class="phub-btn phub-btn-danger phub-btn-xs" data-action="confirm-del-variant" data-vid="${escapeHtml(v.id)}">确认删除</button>`
                            : `<button type="button" class="phub-icon-btn phub-danger-hover" title="删除此专属版本" data-action="ask-del-variant" data-vid="${escapeHtml(v.id)}"><span class="fa-solid fa-trash-can"></span></button>`
                        }
                      </div>
                    </div>

                    <div class="phub-tag-row" style="align-items:center;">
                      <span class="phub-muted" style="font-size:0.78rem;">关联角色：</span>
                      ${
                        v.boundCharacters.length === 0
                          ? `<span class="phub-muted" style="font-size:0.78rem;">尚未勾选关联角色（请点击「编辑 / 关联角色」选择角色卡）</span>`
                          : v.boundCharacters
                              .map(
                                (c) =>
                                  `<span class="phub-mini-badge ${c === vState.charName ? 'phub-badge-char' : ''}">${escapeHtml(c)}${c === vState.charName ? ' · 当前角色' : ''}</span>`
                              )
                              .join('')
                      }
                    </div>

                    <div class="phub-persona-excerpt" style="margin-top:0;">${escapeHtml(v.description.slice(0, 130) || '(暂无专属人设正文)')}</div>
                  </div>
                `;
              })
              .join('')}
          </div>`;

    return `
      <div class="phub-subpanel" style="border-color:color-mix(in srgb, var(--phub-accent) 48%, var(--phub-border));">
        <div class="phub-between" style="flex-wrap:wrap;gap:8px;margin-bottom:6px;">
          <div>
            <div class="phub-subpanel-title" style="margin-bottom:2px;">
              <span class="fa-solid fa-layer-group" style="color:var(--phub-accent);"></span>
              「${escapeHtml(personaDisplayName)}」单人设多版本 · 角色关联专属覆盖管理
            </div>
            <div class="phub-muted" style="font-size:0.79rem;">
              保留原人设名字与头像不变；勾选关联角色并启用后，进入对应角色将自动整体覆盖人设内容，切到未关联角色 0 刷新恢复【默认通用原版】。
            </div>
          </div>
          <div class="phub-toolbar-group">
            <button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-action="open-new-variant">
              <span class="fa-solid fa-plus"></span> 新建角色专属版本
            </button>
            <button type="button" class="phub-btn phub-btn-xs" data-action="close-variant-manager">收起版本面板</button>
          </div>
        </div>

        ${chatOverrideBarHtml}

        <div class="phub-variant-card ${isTargetActive && vState.mode === 'base' ? 'is-live' : ''}" style="margin-bottom:10px;">
          <div class="phub-between" style="flex-wrap:wrap;gap:8px;">
            <div class="phub-toolbar-group">
              <span class="fa-solid fa-shield-heart" style="color:var(--phub-accent);"></span>
              <strong style="font-size:0.9rem;">【默认通用原版】（基础底稿）</strong>
              ${
                isTargetActive && vState.mode === 'base'
                  ? `<span class="phub-mini-badge phub-badge-active">当前生效中</span>`
                  : isTargetActive
                    ? `<span class="phub-mini-badge">已安全保护（切至未关联角色自动恢复）</span>`
                    : `<span class="phub-mini-badge">通用底稿</span>`
              }
              <span class="phub-muted" style="font-size:0.78rem;">${vState.baseText.length} 字</span>
            </div>
            <div class="phub-toolbar-group">
              <button type="button" class="phub-btn phub-btn-xs" data-action="edit-base-from-variants">
                <span class="fa-solid fa-pen"></span> 编辑通用原版
              </button>
              <button type="button" class="phub-btn phub-btn-xs" data-action="refine-base-from-variants">
                <span class="fa-solid fa-wand-magic-sparkles"></span> 送去 AI 润色
              </button>
            </div>
          </div>
          <div class="phub-persona-excerpt" style="margin-top:0;">${escapeHtml(vState.baseText.slice(0, 130) || '(暂无默认通用原版正文)')}</div>
        </div>

        ${variantEditorHtml}
        ${variantsListHtml}
      </div>
    `;
  }

  function renderPersonasTab(bodyEl) {
    const curSettings = getSettings();
    const snap = getNativePersonasSnapshot();
    const allTags = getAllPersonaTags();
    const activeTag = curSettings.ui.activeTag || 'all';
    const q = state.searchQuery.trim().toLowerCase();
    const activeVariantState = resolvePersonaVariantState(snap.activeAvatar, snap);

    const enriched = snap.items.map((item) => {
      const meta = getPersonaMeta(item.avatarId);
      const vState = resolvePersonaVariantState(item.avatarId, snap);
      return { ...item, meta, vState };
    });

    enriched.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      if (a.meta.pinned !== b.meta.pinned) return a.meta.pinned ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    const filtered = enriched.filter((item) => {
      if (activeTag !== 'all' && !item.meta.tags.includes(activeTag)) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.vState.baseText.toLowerCase().includes(q) ||
        item.meta.note.toLowerCase().includes(q) ||
        item.meta.tags.some((t) => t.toLowerCase().includes(q)) ||
        item.vState.variants.some(
          (v) =>
            v.name.toLowerCase().includes(q) ||
            v.boundCharacters.some((c) => c.toLowerCase().includes(q))
        )
      );
    });

    const cardsHtml =
      filtered.length === 0
        ? `<div class="phub-empty-box">
            ${
              snap.items.length === 0
                ? '当前客户端处于单默认 Persona 模式。你可直接点击上方「当前人设专属版本」为不同角色管理专属覆盖版本，或点击「新建人设」创建多套独立头像人设。'
                : '没有匹配当前搜索词或分组标签的人设。'
            }
          </div>`
        : `<div class="phub-persona-grid ${curSettings.ui.viewMode === 'compact' ? 'is-compact' : 'is-card'}">
            ${filtered
              .map((p) => {
                const vs = p.vState;
                const isLiveOverride = p.isActive && vs.mode === 'variant' && vs.activeVariant;
                const excerptText = isLiveOverride
                  ? `[当前生效专属版：${vs.activeVariant.name}] ${vs.effectiveText.slice(0, 125)}`
                  : vs.baseText.slice(0, 140) || '(暂无设定正文)';

                return `
              <div class="phub-persona-item ${p.isActive ? 'is-active' : ''}">
                <div class="phub-persona-top">
                  <img class="phub-avatar" src="${escapeHtml(p.thumbnailUrl)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'" />
                  <div class="phub-persona-meta">
                    <div class="phub-persona-name-row">
                      <span class="phub-persona-name">${escapeHtml(p.name)}</span>
                      ${p.meta.pinned ? `<span class="phub-mini-badge phub-badge-pin" title="已置顶">置顶</span>` : ''}
                      ${p.isActive ? `<span class="phub-mini-badge phub-badge-active">当前使用</span>` : ''}
                      ${
                        isLiveOverride
                          ? `<span class="phub-mini-badge phub-badge-variant-on" title="当前角色已启用专属覆盖版">专属覆盖: ${escapeHtml(vs.activeVariant.name)}</span>`
                          : vs.variants.length > 0
                            ? `<span class="phub-mini-badge">专属版 ${vs.variants.length}</span>`
                            : ''
                      }
                      ${p.isDefault ? `<span class="phub-mini-badge">默认</span>` : ''}
                      ${p.isChatLocked ? `<span class="phub-mini-badge phub-badge-lock">聊天锁定</span>` : ''}
                      ${p.isBoundToCurrentChar ? `<span class="phub-mini-badge phub-badge-char">当前角色绑定</span>` : ''}
                      ${p.connectionsCount > 0 ? `<span class="phub-mini-badge">绑定 ${p.connectionsCount}</span>` : ''}
                    </div>
                    <div class="phub-persona-sub">
                      <span>原版 ${vs.baseText.length} 字${isLiveOverride ? ` · 专属版 ${vs.effectiveText.length} 字` : ''}</span>
                      ${p.lorebook ? `<span>· 世界书: ${escapeHtml(p.lorebook)}</span>` : ''}
                      ${p.meta.note ? `<span>· ${escapeHtml(p.meta.note)}</span>` : ''}
                    </div>
                    ${
                      p.meta.tags.length > 0
                        ? `<div class="phub-tag-row">${p.meta.tags.map((t) => `<span class="phub-tag-chip">${escapeHtml(t)}</span>`).join('')}</div>`
                        : ''
                    }
                  </div>
                  <div class="phub-persona-actions">
                    ${
                      !p.isActive
                        ? `<button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-action="activate-persona" data-id="${escapeHtml(p.avatarId)}">启用</button>`
                        : ''
                    }
                    <button type="button" class="phub-btn phub-btn-xs ${state.managingVariantsKey === normalizePersonaKey(p.avatarId) ? 'phub-btn-active' : ''}" data-action="manage-variants" data-id="${escapeHtml(p.avatarId)}" title="管理该人设的默认通用原版与角色关联专属覆盖版本">
                      <span class="fa-solid fa-layer-group"></span> 专属版${vs.variants.length > 0 ? ` (${vs.variants.length})` : ''}
                    </button>
                    <button type="button" class="phub-icon-btn" title="${p.meta.pinned ? '取消置顶' : '置顶'}" data-action="pin-persona" data-id="${escapeHtml(p.avatarId)}">
                      <span class="fa-solid fa-thumbtack"></span>
                    </button>
                    <button type="button" class="phub-icon-btn" title="编辑默认通用原版与分组标签" data-action="edit-persona" data-id="${escapeHtml(p.avatarId)}">
                      <span class="fa-solid fa-pen"></span>
                    </button>
                  </div>
                </div>
                ${
                  curSettings.ui.viewMode === 'card'
                    ? `<div class="phub-persona-excerpt">${escapeHtml(excerptText)}</div>`
                    : ''
                }
              </div>
            `;
              })
              .join('')}
          </div>`;

    const createPanelHtml = state.creatingPersona
      ? `
        <div class="phub-subpanel">
          <div class="phub-subpanel-title">新建 / 复制独立 User 人设</div>
          <div class="phub-form-grid">
            <div class="phub-field">
              <label>人设显示名称</label>
              <input type="text" class="phub-input" id="phub-new-persona-name" value="${escapeHtml(state.newPersonaName)}" placeholder="例如：苏砚（古风医女）" />
            </div>
            <div class="phub-field">
              <label>人设描述正文</label>
              <textarea class="phub-textarea" id="phub-new-persona-desc" rows="6" placeholder="输入设定正文，或留空后去 AI 生成页编写...">${escapeHtml(state.newPersonaDesc)}</textarea>
            </div>
            <div class="phub-row-end">
              <button type="button" class="phub-btn" data-action="cancel-create-persona">取消</button>
              <button type="button" class="phub-btn phub-btn-primary" data-action="confirm-create-persona">创建人设</button>
            </div>
          </div>
        </div>
      `
      : '';

    const editPanelHtml =
      state.editingAvatarId !== null
        ? `
          <div class="phub-subpanel">
            <div class="phub-subpanel-title">编辑「默认通用原版」与分组标签（不会冲掉已保存的角色专属覆盖版本）</div>
            <div class="phub-form-grid">
              <div class="phub-field-row">
                <div class="phub-field">
                  <label>分组标签（多个标签用逗号分隔）</label>
                  <input type="text" class="phub-input" id="phub-edit-tags" value="${escapeHtml(state.editingTagsText)}" placeholder="如：现代, 赛博, 常用主设" />
                </div>
                <div class="phub-field">
                  <label>简短备注</label>
                  <input type="text" class="phub-input" id="phub-edit-note" value="${escapeHtml(state.editingNoteText)}" placeholder="一句话区分用途" />
                </div>
              </div>
              <div class="phub-field">
                <label>默认通用原版描述正文</label>
                <textarea class="phub-textarea" id="phub-edit-desc" rows="8">${escapeHtml(state.editingDescText)}</textarea>
              </div>
              <div class="phub-row-end">
                <button type="button" class="phub-btn" data-action="cancel-edit-persona">取消</button>
                <button type="button" class="phub-btn" data-action="send-to-weaver-refine">送去 AI 润色扩写</button>
                <button type="button" class="phub-btn phub-btn-primary" data-action="save-edit-persona">保存通用原版修改</button>
              </div>
            </div>
          </div>
        `
        : '';

    const variantPanelHtml = renderVariantManagerSubpanel(snap);

    bodyEl.innerHTML = `
      <div class="phub-toolbar-row phub-between">
        <div class="phub-search-wrap">
          <span class="fa-solid fa-magnifying-glass"></span>
          <input type="search" class="phub-input phub-search-input" id="phub-persona-search" value="${escapeHtml(state.searchQuery)}" placeholder="搜索人设名称、标签、关联角色或正文关键词..." />
        </div>
        <div class="phub-toolbar-group">
          <button type="button" class="phub-btn ${state.managingVariantsKey === activeVariantState.personaKey ? 'phub-btn-active' : ''}" data-action="manage-active-variants" title="为当前激活人设管理多个角色关联专属覆盖版本">
            <span class="fa-solid fa-masks-theater"></span> 当前人设专属版本${activeVariantState.variants.length > 0 ? ` (${activeVariantState.variants.length})` : ''}
          </button>
          <button type="button" class="phub-btn ${curSettings.ui.viewMode === 'card' ? 'phub-btn-active' : ''}" data-action="set-view" data-view="card" title="大卡片视图">
            <span class="fa-solid fa-grip"></span> 大卡片
          </button>
          <button type="button" class="phub-btn ${curSettings.ui.viewMode === 'compact' ? 'phub-btn-active' : ''}" data-action="set-view" data-view="compact" title="紧凑列表视图">
            <span class="fa-solid fa-list"></span> 紧凑
          </button>
          <button type="button" class="phub-btn phub-btn-primary" data-action="open-create-persona">
            <span class="fa-solid fa-plus"></span> 新建人设
          </button>
        </div>
      </div>

      <div class="phub-filter-tags">
        <button type="button" class="phub-filter-chip ${activeTag === 'all' ? 'active' : ''}" data-tag="all">全部 (${snap.items.length})</button>
        ${allTags
          .map(
            (tag) =>
              `<button type="button" class="phub-filter-chip ${activeTag === tag ? 'active' : ''}" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`
          )
          .join('')}
      </div>

      ${variantPanelHtml}
      ${createPanelHtml}
      ${editPanelHtml}
      ${cardsHtml}
    `;

    const searchInput = bodyEl.querySelector('#phub-persona-search');
    searchInput?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderPersonasTab(bodyEl);
      const nextInput = bodyEl.querySelector('#phub-persona-search');
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(state.searchQuery.length, state.searchQuery.length);
      }
    });

    bodyEl.querySelector('#phub-new-persona-name')?.addEventListener('input', (e) => {
      state.newPersonaName = e.target.value;
    });
    bodyEl.querySelector('#phub-new-persona-desc')?.addEventListener('input', (e) => {
      state.newPersonaDesc = e.target.value;
    });
    bodyEl.querySelector('#phub-edit-tags')?.addEventListener('input', (e) => {
      state.editingTagsText = e.target.value;
    });
    bodyEl.querySelector('#phub-edit-note')?.addEventListener('input', (e) => {
      state.editingNoteText = e.target.value;
    });
    bodyEl.querySelector('#phub-edit-desc')?.addEventListener('input', (e) => {
      state.editingDescText = e.target.value;
    });

    // 绑定专属版本编辑器实时输入与聊天级临时选择
    bodyEl.querySelector('#phub-chat-var-override')?.addEventListener('change', (e) => {
      setChatVariantOverride(state.managingVariantsKey, e.target.value);
      notify('success', '已更新当前聊天的专属版本策略');
      renderPersonasTab(bodyEl);
    });

    bodyEl.querySelector('#phub-var-name')?.addEventListener('input', (e) => {
      if (state.editingVariantDraft) state.editingVariantDraft.name = e.target.value;
    });
    bodyEl.querySelector('#phub-var-desc')?.addEventListener('input', (e) => {
      if (state.editingVariantDraft) state.editingVariantDraft.description = e.target.value;
    });
    bodyEl.querySelector('#phub-var-enabled')?.addEventListener('change', (e) => {
      if (state.editingVariantDraft) state.editingVariantDraft.enabled = e.target.checked;
    });
    bodyEl.querySelector('#phub-var-skip-patches')?.addEventListener('change', (e) => {
      if (state.editingVariantDraft) state.editingVariantDraft.skipCharPatches = e.target.checked;
    });
    bodyEl.querySelector('#phub-var-manual-char')?.addEventListener('input', (e) => {
      state.manualCharInput = e.target.value;
    });
    bodyEl.querySelector('#phub-var-char-search')?.addEventListener('input', (e) => {
      state.variantCharSearch = e.target.value;
      renderPersonasTab(bodyEl);
      const nextCharSearch = bodyEl.querySelector('#phub-var-char-search');
      if (nextCharSearch) {
        nextCharSearch.focus();
        nextCharSearch.setSelectionRange(
          state.variantCharSearch.length,
          state.variantCharSearch.length
        );
      }
    });

    bodyEl.querySelectorAll('[data-action="toggle-variant-enabled"]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const vid = chk.getAttribute('data-vid') || '';
        if (!vid) return;
        const updated = togglePersonaVariantEnabled(state.managingVariantsKey, vid, chk.checked);
        if (updated) {
          notify(
            'info',
            updated.enabled
              ? `已启用专属版本「${updated.name}」`
              : `已暂停专属版本「${updated.name}」（关联角色将自动回退通用原版）`
          );
        }
        renderPersonasTab(bodyEl);
      });
    });

    bodyEl.querySelectorAll('[data-tag]').forEach((chip) => {
      chip.addEventListener('click', () => {
        curSettings.ui.activeTag = chip.getAttribute('data-tag') || 'all';
        saveSettings('ui-tag-filter');
        renderPersonasTab(bodyEl);
      });
    });

    bodyEl.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
      if (action === 'toggle-variant-enabled') return;

      el.addEventListener('click', async () => {
        if (action === 'set-view') {
          curSettings.ui.viewMode = el.getAttribute('data-view') === 'compact' ? 'compact' : 'card';
          saveSettings('ui-view-mode');
          renderPersonasTab(bodyEl);
        } else if (action === 'activate-persona') {
          const id = el.getAttribute('data-id');
          await selectNativePersona(id);
          notify('success', '已切换当前激活 User 人设');
          setTimeout(() => renderPersonasTab(bodyEl), 80);
        } else if (action === 'pin-persona') {
          const id = el.getAttribute('data-id');
          const cur = getPersonaMeta(id);
          setPersonaMeta(id, { pinned: !cur.pinned });
          renderPersonasTab(bodyEl);
        } else if (action === 'manage-active-variants') {
          const key = normalizePersonaKey(getNativePersonasSnapshot().activeAvatar);
          state.managingVariantsKey = state.managingVariantsKey === key ? '' : key;
          state.editingVariantDraft = null;
          state.confirmVariantActionKey = '';
          renderPersonasTab(bodyEl);
        } else if (action === 'manage-variants') {
          const id = normalizePersonaKey(el.getAttribute('data-id'));
          state.managingVariantsKey = state.managingVariantsKey === id ? '' : id;
          state.editingVariantDraft = null;
          state.confirmVariantActionKey = '';
          state.creatingPersona = false;
          renderPersonasTab(bodyEl);
        } else if (action === 'close-variant-manager') {
          state.managingVariantsKey = '';
          state.editingVariantDraft = null;
          state.confirmVariantActionKey = '';
          renderPersonasTab(bodyEl);
        } else if (action === 'open-new-variant') {
          const curSnap = getNativePersonasSnapshot();
          const curChar = getCurrentCharacterName();
          const baseText = getUniversalBaseDescription(state.managingVariantsKey, curSnap);
          state.editingVariantDraft = {
            ...normalizePersonaVariant({
              name: curChar ? `${curChar} 专属版` : '新角色专属版',
              description: baseText,
              enabled: true,
              boundCharacters: curChar ? [curChar] : [],
              skipCharPatches: true,
            }),
            isNew: true,
          };
          state.variantCharSearch = '';
          state.manualCharInput = '';
          state.confirmVariantActionKey = '';
          renderPersonasTab(bodyEl);
        } else if (action === 'edit-variant') {
          const vid = el.getAttribute('data-vid') || '';
          const meta = getPersonaMeta(state.managingVariantsKey);
          const found = meta.variants.find((v) => v.id === vid);
          if (found) {
            state.editingVariantDraft = { ...deepClone(found), isNew: false };
            state.variantCharSearch = '';
            state.manualCharInput = '';
            state.confirmVariantActionKey = '';
            renderPersonasTab(bodyEl);
          }
        } else if (action === 'cancel-variant-edit') {
          state.editingVariantDraft = null;
          renderPersonasTab(bodyEl);
        } else if (action === 'toggle-bound-char') {
          if (!state.editingVariantDraft) return;
          const cName = (el.getAttribute('data-char') || '').trim();
          if (!cName) return;
          const set = new Set(state.editingVariantDraft.boundCharacters || []);
          if (set.has(cName)) set.delete(cName);
          else set.add(cName);
          state.editingVariantDraft.boundCharacters = [...set];
          renderPersonasTab(bodyEl);
        } else if (action === 'bind-current-char') {
          if (!state.editingVariantDraft) return;
          const curChar = getCurrentCharacterName();
          if (!curChar) return;
          const set = new Set(state.editingVariantDraft.boundCharacters || []);
          if (set.has(curChar)) set.delete(curChar);
          else set.add(curChar);
          state.editingVariantDraft.boundCharacters = [...set];
          renderPersonasTab(bodyEl);
        } else if (action === 'add-manual-bound-char') {
          if (!state.editingVariantDraft) return;
          const raw = (bodyEl.querySelector('#phub-var-manual-char')?.value || '').trim();
          if (!raw) {
            notify('warning', '请先输入要关联的角色卡名称');
            return;
          }
          const set = new Set(state.editingVariantDraft.boundCharacters || []);
          set.add(raw);
          state.editingVariantDraft.boundCharacters = [...set];
          state.manualCharInput = '';
          renderPersonasTab(bodyEl);
        } else if (action === 'clear-bound-chars') {
          if (!state.editingVariantDraft) return;
          state.editingVariantDraft.boundCharacters = [];
          renderPersonasTab(bodyEl);
        } else if (action === 'fill-var-from-base') {
          if (!state.editingVariantDraft) return;
          state.editingVariantDraft.description = getUniversalBaseDescription(
            state.managingVariantsKey
          );
          renderPersonasTab(bodyEl);
        } else if (action === 'fill-var-from-weaver') {
          if (!state.editingVariantDraft) return;
          state.editingVariantDraft.description = state.weaverOutput;
          renderPersonasTab(bodyEl);
        } else if (action === 'save-variant-edit') {
          if (!state.editingVariantDraft) return;
          const draft = state.editingVariantDraft;
          const nameVal = (bodyEl.querySelector('#phub-var-name')?.value || draft.name || '').trim();
          const descVal = bodyEl.querySelector('#phub-var-desc')?.value ?? draft.description ?? '';
          const enabledVal = bodyEl.querySelector('#phub-var-enabled')?.checked ?? true;
          const skipPatchesVal = bodyEl.querySelector('#phub-var-skip-patches')?.checked ?? true;

          if (!nameVal) {
            notify('warning', '请填写专属版本名称');
            return;
          }
          const saved = upsertPersonaVariant(state.managingVariantsKey, {
            ...draft,
            name: nameVal,
            description: descVal,
            enabled: enabledVal,
            skipCharPatches: skipPatchesVal,
          });
          state.editingVariantDraft = null;
          notify(
            'success',
            saved.boundCharacters.length > 0
              ? `已保存专属版本「${saved.name}」（关联角色：${saved.boundCharacters.join('、')}）`
              : `已保存专属版本「${saved.name}」（提示：尚未选择关联角色，选择后才会自动触发覆盖）`
          );
          renderPersonasTab(bodyEl);
        } else if (action === 'diff-variant-vs-base') {
          const vid = el.getAttribute('data-vid') || '';
          const meta = getPersonaMeta(state.managingVariantsKey);
          const found = meta.variants.find((v) => v.id === vid);
          if (found) {
            const baseText = getUniversalBaseDescription(state.managingVariantsKey);
            state.tab = 'weaver';
            state.weaverMode = 'refine';
            state.weaverBaseForDiff = baseText;
            state.weaverOutput = found.description;
            state.diffBlocks = buildInteractiveDiffBlocks(baseText, found.description);
            state.diffLabel = `默认通用原版 vs 专属版「${found.name}」`;
            persistWeaverDraftState();
            saveSettings('diff-variant-vs-base');
            refreshWorldBooksAndEntries();
            render();
          }
        } else if (action === 'refine-variant') {
          const vid = el.getAttribute('data-vid') || '';
          const meta = getPersonaMeta(state.managingVariantsKey);
          const found = meta.variants.find((v) => v.id === vid);
          if (found) {
            state.tab = 'weaver';
            state.weaverMode = 'refine';
            state.weaverBaseForDiff = found.description;
            persistWeaverDraftState();
            saveSettings('send-variant-to-refine');
            refreshWorldBooksAndEntries();
            render();
          }
        } else if (action === 'ask-promote-variant') {
          const vid = el.getAttribute('data-vid') || '';
          state.confirmVariantActionKey = `promote:${vid}`;
          renderPersonasTab(bodyEl);
        } else if (action === 'confirm-promote-variant') {
          const vid = el.getAttribute('data-vid') || '';
          if (promoteVariantToUniversalBase(state.managingVariantsKey, vid)) {
            notify('success', '已将该专属版本提升设为新的【默认通用原版】');
          }
          state.confirmVariantActionKey = '';
          renderPersonasTab(bodyEl);
        } else if (action === 'fork-variant-persona') {
          const vid = el.getAttribute('data-vid') || '';
          const curSnap = getNativePersonasSnapshot();
          const meta = getPersonaMeta(state.managingVariantsKey);
          const found = meta.variants.find((v) => v.id === vid);
          const basePersonaName =
            curSnap.items.find(
              (x) => normalizePersonaKey(x.avatarId) === state.managingVariantsKey
            )?.name ||
            curSnap.activeName ||
            'User';
          if (found) {
            try {
              const newName = `${basePersonaName} - ${found.name}`;
              await createOrDuplicateNativePersona(newName, found.description);
              notify('success', `已拆分为新的独立人设「${newName}」`);
              renderPersonasTab(bodyEl);
            } catch (err) {
              notify('error', err instanceof Error ? err.message : String(err));
            }
          }
        } else if (action === 'ask-del-variant') {
          const vid = el.getAttribute('data-vid') || '';
          state.confirmVariantActionKey = `del:${vid}`;
          renderPersonasTab(bodyEl);
        } else if (action === 'confirm-del-variant') {
          const vid = el.getAttribute('data-vid') || '';
          deletePersonaVariant(state.managingVariantsKey, vid);
          if (state.editingVariantDraft?.id === vid) {
            state.editingVariantDraft = null;
          }
          state.confirmVariantActionKey = '';
          notify('info', '已删除该专属覆盖版本（通用原版完好保留）');
          renderPersonasTab(bodyEl);
        } else if (action === 'edit-base-from-variants') {
          const curSnap = getNativePersonasSnapshot();
          const meta = getPersonaMeta(state.managingVariantsKey);
          state.editingAvatarId = state.managingVariantsKey;
          state.editingDescText = getUniversalBaseDescription(state.managingVariantsKey, curSnap);
          state.editingTagsText = meta.tags.join(', ');
          state.editingNoteText = meta.note;
          state.creatingPersona = false;
          renderPersonasTab(bodyEl);
        } else if (action === 'refine-base-from-variants') {
          const baseText = getUniversalBaseDescription(state.managingVariantsKey);
          state.tab = 'weaver';
          state.weaverMode = 'refine';
          state.weaverBaseForDiff = baseText;
          persistWeaverDraftState();
          saveSettings('refine-base-from-variants');
          refreshWorldBooksAndEntries();
          render();
        } else if (action === 'edit-persona') {
          const id = el.getAttribute('data-id');
          const curSnap = getNativePersonasSnapshot();
          const found = curSnap.items.find((x) => x.avatarId === id);
          if (found) {
            const meta = getPersonaMeta(id);
            state.editingAvatarId = id;
            state.editingDescText = getUniversalBaseDescription(id, curSnap);
            state.editingTagsText = meta.tags.join(', ');
            state.editingNoteText = meta.note;
            state.creatingPersona = false;
            renderPersonasTab(bodyEl);
          }
        } else if (action === 'cancel-edit-persona') {
          state.editingAvatarId = null;
          renderPersonasTab(bodyEl);
        } else if (action === 'save-edit-persona') {
          const tagsVal = bodyEl.querySelector('#phub-edit-tags')?.value || '';
          const noteVal = bodyEl.querySelector('#phub-edit-note')?.value || '';
          const descVal = bodyEl.querySelector('#phub-edit-desc')?.value ?? '';
          setPersonaMeta(state.editingAvatarId, {
            tags: tagsVal.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
            note: noteVal.trim(),
          });
          updateUniversalBaseDescription(descVal, state.editingAvatarId);
          state.editingAvatarId = null;
          notify('success', '默认通用原版正文与标签已保存');
          renderPersonasTab(bodyEl);
        } else if (action === 'send-to-weaver-refine') {
          const descVal = bodyEl.querySelector('#phub-edit-desc')?.value ?? state.editingDescText;
          state.tab = 'weaver';
          state.weaverMode = 'refine';
          state.weaverBaseForDiff = descVal;
          state.editingAvatarId = null;
          persistWeaverDraftState();
          saveSettings('send-to-weaver-refine');
          refreshWorldBooksAndEntries();
          render();
        } else if (action === 'open-create-persona') {
          state.creatingPersona = true;
          state.editingAvatarId = null;
          state.newPersonaName = '';
          state.newPersonaDesc = getUniversalBaseDescription(
            getNativePersonasSnapshot().activeAvatar
          );
          renderPersonasTab(bodyEl);
        } else if (action === 'cancel-create-persona') {
          state.creatingPersona = false;
          renderPersonasTab(bodyEl);
        } else if (action === 'confirm-create-persona') {
          const name = (bodyEl.querySelector('#phub-new-persona-name')?.value || '').trim();
          const desc = bodyEl.querySelector('#phub-new-persona-desc')?.value || '';
          if (!name) {
            notify('warning', '请输入新人设名称');
            return;
          }
          try {
            await createOrDuplicateNativePersona(name, desc);
            state.creatingPersona = false;
            notify('success', `已创建人设「${name}」`);
            renderPersonasTab(bodyEl);
          } catch (err) {
            notify('error', err instanceof Error ? err.message : String(err));
          }
        }
      });
    });
  }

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
              : `<span class="phub-muted" style="font-size:0.8rem;">优先级：你的明确要求（最优先）➜ 严格锁定内置 YAML 模板并主动丰满 ➜ 已勾选参考源（关窗后后台继续生成）</span>`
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
          <span class="phub-muted" id="phub-weaver-charcount">${state.weaverOutput.length} 字</span>
        </div>
        <textarea class="phub-textarea phub-output-area" id="phub-weaver-output" rows="10" placeholder="AI 生成或润色后的完整人设将实时流式输出至此处（即使关闭窗口，也会在后台继续生成并自动保存）...">${escapeHtml(state.weaverOutput)}</textarea>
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

    // 绑定模式切换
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

    // 绑定输入实时缓存（防误关丢失）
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

    // 绑定剧情与角色参考源控件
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

    // 绑定所有点击按钮动作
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
              renderWeaverTab(bodyEl);
            } catch (err) {
              notify('error', err instanceof Error ? err.message : String(err));
            }
          } else {
            // 当前未打开角色卡时，跳转至版本管理面板并预填结果，供用户手动勾选关联角色
            const key = normalizePersonaKey(snap.activeAvatar);
            state.tab = 'personas';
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
          renderWeaverTab(bodyEl);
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
        <div class="phub-subpanel-title">界面外观与原生面板增强</div>
        <div class="phub-form-grid">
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
              <label>弹窗背景不透明度兜底：<span id="phub-opacity-val">${escapeHtml(curSettings.ui.modalOpacity ?? 96)}%</span>（防透明 UI 透字）</label>
              <input type="range" min="80" max="100" step="1" id="phub-ui-opacity" value="${escapeHtml(curSettings.ui.modalOpacity ?? 96)}" />
            </div>
          </div>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-ui-enhance-native" ${curSettings.ui.enhanceNativePanel ? 'checked' : ''} />
            <span>在酒馆原生 User Persona 面板顶部注入快捷搜索与标签筛选栏</span>
          </label>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-ui-show-drawer" ${curSettings.ui.showTweakerDrawer ? 'checked' : ''} />
            <span>在酒馆原生人设描述框下方显示「Persona 设定微调」快捷状态抽屉</span>
          </label>
        </div>
      </div>

      <div class="phub-subpanel">
        <div class="phub-subpanel-title">全量数据备份与恢复</div>
        <div class="phub-action-bar">
          <button type="button" class="phub-btn" data-action="export-all-backup">
            <span class="fa-solid fa-file-export"></span> 导出全部插件配置（多版本/标签/草稿/微调补丁）
          </button>
          <label class="phub-btn phub-clickable">
            <span class="fa-solid fa-file-import"></span> 从备份文件恢复
            <input type="file" id="phub-import-all-file" accept=".json" style="display:none;" />
          </label>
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
      applyAdaptiveThemeVars(overlay, curSettings.ui);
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
        }
      });
    });
  }

  document.body.appendChild(overlay);
  if (state.tab === 'weaver') refreshWorldBooksAndEntries();
  render();
}
