/**
 * Persona Hub (User人设管家) 统一四合一工作台弹窗
 * 页签：
 * 1. 人设库管理（分组标签、搜索、大卡片/紧凑视图、角色/聊天绑定角标、快速切换与编辑）
 * 2. AI 生成与润色（剧情/角色卡/开场白/世界书参考源勾选 + 从零生成 / 深度润色扩写 + 分块 Diff 对比合并 + 结果多轮追加调整 + 后台继续生成 + 草稿箱 + 世界书同步）
 * 3. 设定微调补丁（角色级/聊天级无损补丁 + 常用条目库 + AI 角色世界观适配补丁）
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
  writeActivePersonaDescription,
  createOrDuplicateNativePersona,
  getCurrentCharacterName,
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
  // Personas tab
  searchQuery: '',
  editingAvatarId: null,
  editingDescText: '',
  editingTagsText: '',
  editingNoteText: '',
  creatingPersona: false,
  newPersonaName: '',
  newPersonaDesc: '',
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
    notify('warning', '待润色的原始人设底稿为空，请先填写或点击「重新读取当前激活人设」');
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
        hubSession.weaverFollowUpInput = '';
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
            ? 'AI 人设生成完成（可在下方继续追加调整，已自动备份至草稿箱）'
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

  if (initialTab === 'weaver' && subOption === 'refine') {
    state.weaverMode = 'refine';
    settings.weaver.lastMode = 'refine';
    // 若当前不在生成中且底稿为空，自动载入当前激活人设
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

  let tweakerInstance = null;

  function syncDomInputsBeforeUnmount() {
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
    } else if (reason === 'chat-changed') {
      state.boundWorldBooks = getContextBoundWorldBooks();
      const { activeSwipeIndex } = getCharacterGreetingsList();
      getSettings().weaver.selectedGreetingIdx = activeSwipeIndex;
      if (state.tab === 'tweaker' || state.tab === 'weaver') {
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
          <button type="button" class="phub-close-btn" data-action="close-modal" title="关闭（已填写内容自动保留，后台生成不中断）">
            <span class="fa-solid fa-xmark"></span>
          </button>
        </header>

        <nav class="phub-main-tabs">
          <button type="button" class="phub-main-tab ${state.tab === 'personas' ? 'active' : ''}" data-tab="personas">
            <span class="fa-solid fa-users-viewfinder"></span> 人设库管理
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
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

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

  // ==================== Tab 1: 人设库管理 ====================
  function renderPersonasTab(bodyEl) {
    const curSettings = getSettings();
    const snap = getNativePersonasSnapshot();
    const allTags = getAllPersonaTags();
    const activeTag = curSettings.ui.activeTag || 'all';
    const q = state.searchQuery.trim().toLowerCase();

    const enriched = snap.items.map((item) => {
      const meta = getPersonaMeta(item.avatarId);
      return { ...item, meta };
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
        item.description.toLowerCase().includes(q) ||
        item.meta.note.toLowerCase().includes(q) ||
        item.meta.tags.some((t) => t.toLowerCase().includes(q))
      );
    });

    const cardsHtml =
      filtered.length === 0
        ? `<div class="phub-empty-box">
            ${
              snap.items.length === 0
                ? '当前客户端尚未建立多套原生 Persona 头像条目，你可以点击右上角「新建人设」或直接在「AI 生成与润色」中写入当前激活人设。'
                : '没有匹配当前搜索词或分组标签的人设。'
            }
          </div>`
        : `<div class="phub-persona-grid ${curSettings.ui.viewMode === 'compact' ? 'is-compact' : 'is-card'}">
            ${filtered
              .map(
                (p) => `
              <div class="phub-persona-item ${p.isActive ? 'is-active' : ''}">
                <div class="phub-persona-top">
                  <img class="phub-avatar" src="${escapeHtml(p.thumbnailUrl)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'" />
                  <div class="phub-persona-meta">
                    <div class="phub-persona-name-row">
                      <span class="phub-persona-name">${escapeHtml(p.name)}</span>
                      ${p.meta.pinned ? `<span class="phub-mini-badge phub-badge-pin" title="已置顶">置顶</span>` : ''}
                      ${p.isActive ? `<span class="phub-mini-badge phub-badge-active">当前使用</span>` : ''}
                      ${p.isDefault ? `<span class="phub-mini-badge">默认</span>` : ''}
                      ${p.isChatLocked ? `<span class="phub-mini-badge phub-badge-lock">聊天锁定</span>` : ''}
                      ${p.isBoundToCurrentChar ? `<span class="phub-mini-badge phub-badge-char">当前角色绑定</span>` : ''}
                      ${p.connectionsCount > 0 ? `<span class="phub-mini-badge">绑定 ${p.connectionsCount}</span>` : ''}
                    </div>
                    <div class="phub-persona-sub">
                      <span>${p.description.length} 字</span>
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
                    <button type="button" class="phub-icon-btn" title="${p.meta.pinned ? '取消置顶' : '置顶'}" data-action="pin-persona" data-id="${escapeHtml(p.avatarId)}">
                      <span class="fa-solid fa-thumbtack"></span>
                    </button>
                    <button type="button" class="phub-icon-btn" title="编辑描述与标签" data-action="edit-persona" data-id="${escapeHtml(p.avatarId)}">
                      <span class="fa-solid fa-pen"></span>
                    </button>
                  </div>
                </div>
                ${
                  curSettings.ui.viewMode === 'card'
                    ? `<div class="phub-persona-excerpt">${escapeHtml(p.description.slice(0, 140) || '(暂无设定正文)')}</div>`
                    : ''
                }
              </div>
            `
              )
              .join('')}
          </div>`;

    const createPanelHtml = state.creatingPersona
      ? `
        <div class="phub-subpanel">
          <div class="phub-subpanel-title">新建 / 复制 User 人设</div>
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
            <div class="phub-subpanel-title">编辑人设与分组标签</div>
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
                <label>人设描述正文</label>
                <textarea class="phub-textarea" id="phub-edit-desc" rows="8">${escapeHtml(state.editingDescText)}</textarea>
              </div>
              <div class="phub-row-end">
                <button type="button" class="phub-btn" data-action="cancel-edit-persona">取消</button>
                <button type="button" class="phub-btn" data-action="send-to-weaver-refine">送去 AI 润色扩写</button>
                <button type="button" class="phub-btn phub-btn-primary" data-action="save-edit-persona">保存修改</button>
              </div>
            </div>
          </div>
        `
        : '';

    bodyEl.innerHTML = `
      <div class="phub-toolbar-row phub-between">
        <div class="phub-search-wrap">
          <span class="fa-solid fa-magnifying-glass"></span>
          <input type="search" class="phub-input phub-search-input" id="phub-persona-search" value="${escapeHtml(state.searchQuery)}" placeholder="搜索人设名称、标签、备注或正文关键词..." />
        </div>
        <div class="phub-toolbar-group">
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

    bodyEl.querySelectorAll('[data-tag]').forEach((chip) => {
      chip.addEventListener('click', () => {
        curSettings.ui.activeTag = chip.getAttribute('data-tag') || 'all';
        saveSettings('ui-tag-filter');
        renderPersonasTab(bodyEl);
      });
    });

    bodyEl.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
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
        } else if (action === 'edit-persona') {
          const id = el.getAttribute('data-id');
          const found = getNativePersonasSnapshot().items.find((x) => x.avatarId === id);
          if (found) {
            const meta = getPersonaMeta(id);
            state.editingAvatarId = id;
            state.editingDescText = found.description;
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
          writeActivePersonaDescription(descVal, state.editingAvatarId);
          state.editingAvatarId = null;
          notify('success', '人设正文与标签已保存');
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
          state.newPersonaDesc = getNativePersonasSnapshot().activeDescription || '';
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

    const showFollowUpArea =
      state.weaverOutput.trim().length > 0 || state.weaverTaskKind === 'followup';

    const followUpHtml = showFollowUpArea
      ? `
        <div class="phub-followup-box">
          <div class="phub-followup-title">
            <span><span class="fa-solid fa-comments"></span> 在当前结果基础上继续追加调整 / 重新生成</span>
            <span class="phub-muted" style="font-weight:400;font-size:0.79rem;">以你的追加要求为最优先迭代上方结果（上一版自动备份至草稿箱并生成增量对比）</span>
          </div>
          <textarea class="phub-textarea" id="phub-weaver-followup" rows="2" placeholder="例如：把身高改成 168cm，青年阶段补充一段海外留学经历，性格再偏外冷内热一点，其余已生成好的字段保持不变...">${escapeHtml(state.weaverFollowUpInput)}</textarea>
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
      `
      : '';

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
              <div class="phub-between">
                <label>待润色 / 扩写的原始人设底稿（简单或不系统化的设定将自动按模板丰满补全）</label>
                <button type="button" class="phub-btn phub-btn-xs" data-action="pull-active-persona">重新读取当前激活人设</button>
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
            : '可留空一键系统化扩写丰满；也可填写具体要求，例如：结合当前角色卡与开场白把人设补全丰满，性格改得更傲娇毒舌一些...'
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
        <textarea class="phub-textarea phub-output-area" id="phub-weaver-output" rows="10" placeholder="AI 生成或润色后的完整人设将实时流式输出至此处（即使不小心关闭窗口，也会在后台继续生成并自动保存）...">${escapeHtml(state.weaverOutput)}</textarea>
      </div>

      ${followUpHtml}

      <div class="phub-action-bar phub-between" style="margin-top:10px;">
        <div class="phub-toolbar-group">
          <button type="button" class="phub-btn phub-btn-primary" data-action="apply-to-active">
            <span class="fa-solid fa-check-double"></span> 覆盖应用到当前人设 (${escapeHtml(snap.activeName)})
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

    bodyEl.querySelector('#phub-weaver-output')?.addEventListener('input', (e) => {
      const prevEmpty = state.weaverOutput.trim().length === 0;
      state.weaverOutput = e.target.value;
      curSettings.weaver.lastOutput = state.weaverOutput;
      const cnt = bodyEl.querySelector('#phub-weaver-charcount');
      if (cnt) cnt.textContent = `${state.weaverOutput.length} 字`;
      const nowEmpty = state.weaverOutput.trim().length === 0;
      if (prevEmpty !== nowEmpty && !state.weaverLoading) {
        renderWeaverTab(bodyEl);
        const nextOut = bodyEl.querySelector('#phub-weaver-output');
        if (nextOut) {
          nextOut.focus();
          nextOut.setSelectionRange(state.weaverOutput.length, state.weaverOutput.length);
        }
      }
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
        } else if (action === 'apply-to-active') {
          if (!state.weaverOutput.trim()) {
            notify('warning', '结果编辑区为空，无法覆盖当前人设');
            return;
          }
          writeActivePersonaDescription(state.weaverOutput);
          notify('success', `已覆盖应用至当前人设「${snap.activeName}」`);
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
            <span class="fa-solid fa-file-export"></span> 导出全部插件配置（标签/草稿/微调补丁）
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
