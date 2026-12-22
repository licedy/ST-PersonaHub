/**
 * Persona Hub (User人设管家) 统一四合一工作台弹窗
 * 页签：
 * 1. 人设库管理（分组标签、搜索、大卡片/紧凑视图、角色/聊天绑定角标、快速切换与编辑）
 * 2. AI 生成与润色（从零生成 / 深度润色 + 分块 Diff 对比合并 + 草稿箱 + 世界书一键同步）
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
} from '../weaver/generator.js';
import {
  buildInteractiveDiffBlocks,
  assembleMergedTextFromBlocks,
} from '../weaver/diff-viewer.js';
import {
  listAvailableWorldBooks,
  syncPersonaToWorldBook,
} from '../weaver/worldinfo-sync.js';
import { mountTweakerWorkbench, escapeHtml } from '../tweaker/tweaker-ui.js';
import { applyAdaptiveThemeVars } from '../core/theme-sync.js';

let activeModalEl = null;

export function openPersonaHubModal(initialTab = 'personas', subOption = 'character') {
  if (typeof document === 'undefined') return;
  if (activeModalEl) {
    activeModalEl.remove();
    activeModalEl = null;
  }

  const startInRefine = initialTab === 'weaver' && subOption === 'refine';

  const state = {
    tab: initialTab, // 'personas' | 'weaver' | 'tweaker' | 'settings'
    tweakerSubTab: initialTab === 'tweaker' && subOption ? subOption : 'character',
    // Personas tab state
    searchQuery: '',
    editingAvatarId: null,
    editingDescText: '',
    editingTagsText: '',
    editingNoteText: '',
    creatingPersona: false,
    newPersonaName: '',
    newPersonaDesc: '',
    // Weaver tab state
    weaverMode: startInRefine ? 'refine' : 'generate', // 'generate' | 'refine'
    weaverInput: getSettings().weaver.lastPrompt || '',
    weaverShowTemplate: false,
    weaverLoading: false,
    weaverAbort: null,
    weaverOutput: '',
    weaverBaseForDiff: startInRefine ? getNativePersonasSnapshot().activeDescription || '' : '',
    diffBlocks: null,
    showDrafts: false,
    worldBooks: [],
    selectedWorldBook: '',
    wiConstant: true,
    // Settings tab state
    fetchedModels: [],
    testingApi: false,
    editingSharedDraft: null,
  };

  const overlay = document.createElement('div');
  overlay.className = 'phub-modal-overlay';
  overlay.dataset.theme = getSettings().ui.theme || 'st';
  activeModalEl = overlay;

  function closeModal() {
    if (state.weaverAbort) {
      state.weaverAbort.abort();
      state.weaverAbort = null;
    }
    window.removeEventListener(PHUB_STATE_CHANGED_EVENT, handleExternalStateChange);
    overlay.remove();
    if (activeModalEl === overlay) activeModalEl = null;
  }

  function handleExternalStateChange(e) {
    if (e?.detail?.reason === 'shared-channels-sync' && state.tab === 'settings') {
      render();
    } else if (e?.detail?.reason === 'chat-changed' && state.tab === 'tweaker') {
      render();
    }
  }
  window.addEventListener(PHUB_STATE_CHANGED_EVENT, handleExternalStateChange);

  async function loadWorldBooksIfNeeded() {
    if (state.worldBooks.length > 0) return;
    try {
      const info = await listAvailableWorldBooks();
      state.worldBooks = info.books;
      if (!state.selectedWorldBook) {
        state.selectedWorldBook = info.recommendedBook;
      }
      if (state.tab === 'weaver') renderBodyOnly();
    } catch {
      // ignore
    }
  }

  function render() {
    const settings = getSettings();
    applyAdaptiveThemeVars(overlay, settings.ui);
    const apiSummary = resolveActiveApiSummary();

    overlay.innerHTML = `
      <div class="phub-modal-dialog" role="dialog" aria-modal="true">
        <header class="phub-modal-header">
          <div class="phub-brand">
            <span class="fa-solid fa-id-card-clip phub-brand-icon"></span>
            <div>
              <div class="phub-brand-title">${escapeHtml(PLUGIN_DISPLAY_NAME)} <span class="phub-ver-tag">v${escapeHtml(PLUGIN_VERSION)}</span></div>
              <div class="phub-brand-sub">${escapeHtml(apiSummary.label)}</div>
            </div>
          </div>
          <button type="button" class="phub-close-btn" data-action="close-modal" title="关闭">
            <span class="fa-solid fa-xmark"></span>
          </button>
        </header>

        <nav class="phub-main-tabs">
          <button type="button" class="phub-main-tab ${state.tab === 'personas' ? 'active' : ''}" data-tab="personas">
            <span class="fa-solid fa-users-viewfinder"></span> 人设库管理
          </button>
          <button type="button" class="phub-main-tab ${state.tab === 'weaver' ? 'active' : ''}" data-tab="weaver">
            <span class="fa-solid fa-wand-magic-sparkles"></span> AI 生成与润色
          </button>
          <button type="button" class="phub-main-tab ${state.tab === 'tweaker' ? 'active' : ''}" data-tab="tweaker">
            <span class="fa-solid fa-sliders"></span> 设定微调补丁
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
        state.tab = btn.getAttribute('data-tab') || 'personas';
        if (state.tab === 'weaver') loadWorldBooksIfNeeded();
        render();
      });
    });

    renderBodyOnly();
  }

  function renderBodyOnly() {
    const bodyEl = overlay.querySelector('#phub-modal-body');
    if (!bodyEl) return;

    if (state.tab === 'personas') {
      renderPersonasTab(bodyEl);
    } else if (state.tab === 'weaver') {
      renderWeaverTab(bodyEl);
    } else if (state.tab === 'tweaker') {
      mountTweakerWorkbench(bodyEl, state.tweakerSubTab);
    } else if (state.tab === 'settings') {
      renderSettingsTab(bodyEl);
    }
  }

  // ==================== Tab 1: 人设库管理 ====================
  function renderPersonasTab(bodyEl) {
    const settings = getSettings();
    const snap = getNativePersonasSnapshot();
    const allTags = getAllPersonaTags();
    const activeTag = settings.ui.activeTag || 'all';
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
        : `<div class="phub-persona-grid ${settings.ui.viewMode === 'compact' ? 'is-compact' : 'is-card'}">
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
                  settings.ui.viewMode === 'card'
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
                <button type="button" class="phub-btn" data-action="send-to-weaver-refine">送去 AI 润色</button>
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
          <button type="button" class="phub-btn ${settings.ui.viewMode === 'card' ? 'phub-btn-active' : ''}" data-action="set-view" data-view="card" title="大卡片视图">
            <span class="fa-solid fa-grip"></span> 大卡片
          </button>
          <button type="button" class="phub-btn ${settings.ui.viewMode === 'compact' ? 'phub-btn-active' : ''}" data-action="set-view" data-view="compact" title="紧凑列表视图">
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

    bodyEl.querySelectorAll('[data-tag]').forEach((chip) => {
      chip.addEventListener('click', () => {
        settings.ui.activeTag = chip.getAttribute('data-tag') || 'all';
        saveSettings('ui-tag-filter');
        renderPersonasTab(bodyEl);
      });
    });

    bodyEl.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
      el.addEventListener('click', async () => {
        if (action === 'set-view') {
          settings.ui.viewMode = el.getAttribute('data-view') === 'compact' ? 'compact' : 'card';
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
          state.weaverOutput = descVal;
          state.editingAvatarId = null;
          loadWorldBooksIfNeeded();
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
  function renderWeaverTab(bodyEl) {
    const settings = getSettings();
    const snap = getNativePersonasSnapshot();
    const charName = getCurrentCharacterName();

    if (state.weaverMode === 'refine' && !state.weaverBaseForDiff) {
      state.weaverBaseForDiff = snap.activeDescription || '';
    }

    const diffHtml =
      state.diffBlocks && state.diffBlocks.length > 0
        ? `
          <div class="phub-subpanel">
            <div class="phub-between">
              <div class="phub-subpanel-title">Diff 智能对比视图（点击变更块可单独切换「采纳新内容 / 保留原文」）</div>
              <button type="button" class="phub-btn phub-btn-xs" data-action="accept-merged-diff">完成对比并填入结果框</button>
            </div>
            <div class="phub-diff-blocks">
              ${state.diffBlocks
                .map((b, idx) => {
                  if (b.kind === 'same') {
                    return `<div class="phub-dblock-same">${escapeHtml(b.lines.join('\n'))}</div>`;
                  }
                  return `
                    <div class="phub-dblock-change ${b.accepted ? 'is-accepted' : 'is-rejected'}" data-action="toggle-diff-block" data-idx="${idx}">
                      <div class="phub-dblock-bar">
                        <span>变更段落 #${idx + 1}：<strong>${b.accepted ? '已采纳 AI 修改' : '已保留原始段落'}</strong>（点击切换）</span>
                      </div>
                      ${b.removedLines.length ? `<div class="phub-diff-del">- ${escapeHtml(b.removedLines.join('\n- '))}</div>` : ''}
                      ${b.addedLines.length ? `<div class="phub-diff-add">+ ${escapeHtml(b.addedLines.join('\n+ '))}</div>` : ''}
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    const draftsHtml = state.showDrafts
      ? `
        <div class="phub-subpanel">
          <div class="phub-between">
            <div class="phub-subpanel-title">历史草稿箱 (${settings.weaver.drafts.length})</div>
            <button type="button" class="phub-btn phub-btn-xs" data-action="toggle-drafts">收起</button>
          </div>
          ${
            settings.weaver.drafts.length === 0
              ? `<div class="phub-muted">暂无历史草稿，每次 AI 生成或润色完成后会自动存入草稿箱。</div>`
              : `<div class="phub-draft-list">
                  ${settings.weaver.drafts
                    .map(
                      (d) => `
                    <div class="phub-draft-item">
                      <div>
                        <div class="phub-patch-title">${escapeHtml(d.title)}</div>
                        <div class="phub-muted">${new Date(d.createdAt).toLocaleString()} ${d.charName ? `· ${escapeHtml(d.charName)}` : ''} · ${d.content.length} 字</div>
                      </div>
                      <div class="phub-patch-btns">
                        <button type="button" class="phub-btn phub-btn-xs" data-action="load-draft" data-id="${escapeHtml(d.id)}">回填</button>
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

    bodyEl.innerHTML = `
      <div class="phub-toolbar-row phub-between">
        <div class="phub-subtabs" style="margin:0;">
          <button type="button" class="phub-subtab ${state.weaverMode === 'generate' ? 'active' : ''}" data-wmode="generate">
            <span class="fa-solid fa-sparkles"></span> 从零生成新设
          </button>
          <button type="button" class="phub-subtab ${state.weaverMode === 'refine' ? 'active' : ''}" data-wmode="refine">
            <span class="fa-solid fa-feather-pointed"></span> 深度润色与对比
          </button>
        </div>
        <div class="phub-toolbar-group">
          <button type="button" class="phub-btn" data-action="toggle-template">
            <span class="fa-solid fa-code"></span> ${state.weaverShowTemplate ? '收起 YAML 模板' : '编辑生成模板'}
          </button>
          <button type="button" class="phub-btn" data-action="toggle-drafts">
            <span class="fa-solid fa-box-archive"></span> 草稿箱 (${settings.weaver.drafts.length})
          </button>
        </div>
      </div>

      ${draftsHtml}

      ${
        state.weaverShowTemplate
          ? `<div class="phub-subpanel">
              <div class="phub-between">
                <div class="phub-subpanel-title">结构化生成参考模板</div>
                <button type="button" class="phub-btn phub-btn-xs" data-action="reset-template">恢复默认 YAML 模板</button>
              </div>
              <textarea class="phub-textarea" id="phub-weaver-template" rows="7">${escapeHtml(settings.weaver.template)}</textarea>
            </div>`
          : ''
      }

      ${
        state.weaverMode === 'refine'
          ? `<div class="phub-field">
              <div class="phub-between">
                <label>待润色的原始人设底稿</label>
                <button type="button" class="phub-btn phub-btn-xs" data-action="pull-active-persona">重新读取当前激活人设</button>
              </div>
              <textarea class="phub-textarea" id="phub-weaver-base" rows="5" placeholder="粘贴或读取要润色的原始人设...">${escapeHtml(state.weaverBaseForDiff)}</textarea>
            </div>`
          : ''
      }

      <div class="phub-field">
        <label>${state.weaverMode === 'generate' ? '输入人设核心灵感 / 关键词描述' : '输入修改与润色意见（未提及的字段将严格保持原样）'}</label>
        <textarea class="phub-textarea" id="phub-weaver-prompt" rows="3" placeholder="${
          state.weaverMode === 'generate'
            ? '例如：表面温和疏离的古董修复师，24岁，擅长微表情观察与旧物鉴伪，右手腕有一道旧伤...'
            : '例如：将外貌描写润色得更有清冷电影感，补充两条符合性格的日常小怪癖，其余家庭背景保持不变...'
        }">${escapeHtml(state.weaverInput)}</textarea>
      </div>

      <div class="phub-toolbar-row phub-between">
        <label class="phub-checkbox-inline">
          <input type="checkbox" id="phub-weaver-charctx" ${settings.weaver.includeCharContext ? 'checked' : ''} />
          <span>参考当前角色卡世界观（${escapeHtml(charName || '当前未选角色')}）</span>
        </label>
        <div class="phub-toolbar-group">
          ${
            state.weaverLoading
              ? `<button type="button" class="phub-btn phub-btn-danger" data-action="abort-weaver"><span class="fa-solid fa-stop"></span> 停止生成</button>`
              : `<button type="button" class="phub-btn phub-btn-primary" data-action="run-weaver">
                  <span class="fa-solid fa-wand-magic-sparkles"></span>
                  ${state.weaverMode === 'generate' ? '开始 AI 生成人设' : '开始 AI 润色并对比'}
                </button>`
          }
        </div>
      </div>

      ${diffHtml}

      <div class="phub-field" style="margin-top:10px;">
        <div class="phub-between">
          <label>生成 / 合并结果编辑区（可直接微调文字）</label>
          <span class="phub-muted" id="phub-weaver-charcount">${state.weaverOutput.length} 字</span>
        </div>
        <textarea class="phub-textarea phub-output-area" id="phub-weaver-output" rows="9" placeholder="AI 生成或润色后的人设将实时流式输出至此处...">${escapeHtml(state.weaverOutput)}</textarea>
      </div>

      <div class="phub-action-bar phub-between">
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

    bodyEl.querySelectorAll('[data-wmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.weaverMode = btn.getAttribute('data-wmode') || 'generate';
        state.diffBlocks = null;
        if (state.weaverMode === 'refine' && !state.weaverBaseForDiff) {
          state.weaverBaseForDiff = getNativePersonasSnapshot().activeDescription || '';
        }
        renderWeaverTab(bodyEl);
      });
    });

    bodyEl.querySelector('#phub-weaver-prompt')?.addEventListener('input', (e) => {
      state.weaverInput = e.target.value;
      settings.weaver.lastPrompt = state.weaverInput;
    });

    bodyEl.querySelector('#phub-weaver-base')?.addEventListener('input', (e) => {
      state.weaverBaseForDiff = e.target.value;
    });

    bodyEl.querySelector('#phub-weaver-output')?.addEventListener('input', (e) => {
      state.weaverOutput = e.target.value;
      const cnt = bodyEl.querySelector('#phub-weaver-charcount');
      if (cnt) cnt.textContent = `${state.weaverOutput.length} 字`;
    });

    bodyEl.querySelector('#phub-weaver-template')?.addEventListener('change', (e) => {
      settings.weaver.template = e.target.value;
      saveSettings('weaver-template');
    });

    bodyEl.querySelector('#phub-weaver-charctx')?.addEventListener('change', (e) => {
      settings.weaver.includeCharContext = e.target.checked;
      saveSettings('weaver-charctx');
    });

    bodyEl.querySelector('#phub-wi-select')?.addEventListener('change', (e) => {
      state.selectedWorldBook = e.target.value;
    });

    bodyEl.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
      el.addEventListener('click', async () => {
        if (action === 'toggle-template') {
          state.weaverShowTemplate = !state.weaverShowTemplate;
          renderWeaverTab(bodyEl);
        } else if (action === 'reset-template') {
          settings.weaver.template = DEFAULT_USER_YAML_TEMPLATE;
          saveSettings('weaver-template-reset');
          renderWeaverTab(bodyEl);
        } else if (action === 'toggle-drafts') {
          state.showDrafts = !state.showDrafts;
          renderWeaverTab(bodyEl);
        } else if (action === 'pull-active-persona') {
          state.weaverBaseForDiff = getNativePersonasSnapshot().activeDescription || '';
          renderWeaverTab(bodyEl);
        } else if (action === 'abort-weaver') {
          state.weaverAbort?.abort();
          state.weaverLoading = false;
          renderWeaverTab(bodyEl);
        } else if (action === 'run-weaver') {
          const controller = new AbortController();
          state.weaverAbort = controller;
          state.weaverLoading = true;
          state.weaverOutput = '';
          state.diffBlocks = null;
          saveSettings('weaver-prompt-cache');
          renderWeaverTab(bodyEl);

          const outTa = () => overlay.querySelector('#phub-weaver-output');
          const outCnt = () => overlay.querySelector('#phub-weaver-charcount');

          try {
            const onDelta = (_delta, full) => {
              state.weaverOutput = full;
              const ta = outTa();
              if (ta) ta.value = full;
              const c = outCnt();
              if (c) c.textContent = `${full.length} 字`;
            };

            const result =
              state.weaverMode === 'generate'
                ? await generatePersonaWithAi({
                    prompt: state.weaverInput,
                    template: settings.weaver.template,
                    includeCharContext: settings.weaver.includeCharContext,
                    signal: controller.signal,
                    onDelta,
                  })
                : await refinePersonaWithAi({
                    originalText: state.weaverBaseForDiff,
                    instruction: state.weaverInput,
                    includeCharContext: settings.weaver.includeCharContext,
                    signal: controller.signal,
                    onDelta,
                  });

            state.weaverOutput = result;
            addWeaverDraft(
              `${state.weaverMode === 'generate' ? '生成' : '润色'}：${state.weaverInput.slice(0, 18) || '人设草稿'}`,
              result,
              charName
            );

            if (state.weaverMode === 'refine' && state.weaverBaseForDiff.trim()) {
              state.diffBlocks = buildInteractiveDiffBlocks(state.weaverBaseForDiff, result);
            }
            notify('success', state.weaverMode === 'generate' ? 'AI 人设生成完成（已自动备份至草稿箱）' : 'AI 润色完成，可在上方对比视图逐段确认');
          } catch (err) {
            if (err?.name !== 'AbortError') {
              notify('error', err instanceof Error ? err.message : String(err));
            }
          } finally {
            state.weaverLoading = false;
            state.weaverAbort = null;
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'toggle-diff-block') {
          const idx = Number(el.getAttribute('data-idx'));
          const blk = state.diffBlocks?.[idx];
          if (blk && blk.kind === 'change') {
            blk.accepted = !blk.accepted;
            state.weaverOutput = assembleMergedTextFromBlocks(state.diffBlocks);
            renderWeaverTab(bodyEl);
          }
        } else if (action === 'accept-merged-diff') {
          if (state.diffBlocks) {
            state.weaverOutput = assembleMergedTextFromBlocks(state.diffBlocks);
            state.diffBlocks = null;
            notify('info', '已将对比合并结果填入下方编辑框');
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
          const d = settings.weaver.drafts.find((x) => x.id === id);
          if (d) {
            state.weaverOutput = d.content;
            state.showDrafts = false;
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
    const settings = getSettings();
    const sharedChannels = getSharedChannels();
    const sharedMode = getSharedChannelsMode();
    const builtin = settings.api.builtinChannel;

    if (settings.api.mode === 'shared' && !settings.api.sharedChannelId && sharedChannels[0]) {
      settings.api.sharedChannelId = sharedChannels[0].id;
    }

    const sharedSectionHtml =
      settings.api.mode === 'shared'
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
                      <label class="phub-patch-card phub-clickable ${settings.api.sharedChannelId === ch.id ? 'is-selected' : ''}">
                        <div class="phub-patch-main">
                          <input type="radio" name="phub-shared-ch" value="${escapeHtml(ch.id)}" ${settings.api.sharedChannelId === ch.id ? 'checked' : ''} />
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
      settings.api.mode === 'builtin'
        ? `<div class="phub-subpanel">
            <div class="phub-subpanel-title">本插件内置独立副 API 配置（仅本插件自用）</div>
            ${renderChannelForm('builtin', builtin)}
          </div>`
        : '';

    bodyEl.innerHTML = `
      <div class="phub-subpanel">
        <div class="phub-subpanel-title">AI 生成与补丁调用通道选择</div>
        <div class="phub-radio-cards">
          <label class="phub-radio-card ${settings.api.mode === 'main' ? 'active' : ''}">
            <input type="radio" name="phub-api-mode" value="main" ${settings.api.mode === 'main' ? 'checked' : ''} />
            <div>
              <div class="phub-patch-title">跟随酒馆主对话 API</div>
              <div class="phub-muted">零额外配置，直接使用当前聊天选中的模型与预设端点</div>
            </div>
          </label>
          <label class="phub-radio-card ${settings.api.mode === 'shared' ? 'active' : ''}">
            <input type="radio" name="phub-api-mode" value="shared" ${settings.api.mode === 'shared' ? 'checked' : ''} />
            <div>
              <div class="phub-patch-title">复用柏宝箱 / 柏宝书共享渠道 (${sharedChannels.length})</div>
              <div class="phub-muted">双向实时同步 <code>baibai_api_channels</code>（当前模式：${escapeHtml(sharedMode)}）</div>
            </div>
          </label>
          <label class="phub-radio-card ${settings.api.mode === 'builtin' ? 'active' : ''}">
            <input type="radio" name="phub-api-mode" value="builtin" ${settings.api.mode === 'builtin' ? 'checked' : ''} />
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
                <option value="st" ${settings.ui.theme === 'st' ? 'selected' : ''}>自适应跟随酒馆当前美化主题（推荐）</option>
                <option value="cozy" ${settings.ui.theme === 'cozy' ? 'selected' : ''}>暖棕羊皮纸 (Cozy Warm)</option>
                <option value="night" ${settings.ui.theme === 'night' ? 'selected' : ''}>静谧深夜蓝 (Deep Night)</option>
              </select>
            </div>
            <div class="phub-field">
              <label>弹窗背景不透明度兜底：<span id="phub-opacity-val">${escapeHtml(settings.ui.modalOpacity ?? 96)}%</span>（防透明 UI 透字）</label>
              <input type="range" min="80" max="100" step="1" id="phub-ui-opacity" value="${escapeHtml(settings.ui.modalOpacity ?? 96)}" />
            </div>
          </div>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-ui-enhance-native" ${settings.ui.enhanceNativePanel ? 'checked' : ''} />
            <span>在酒馆原生 User Persona 面板顶部注入快捷搜索与标签筛选栏</span>
          </label>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-ui-show-drawer" ${settings.ui.showTweakerDrawer ? 'checked' : ''} />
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
        settings.api.mode = e.target.value;
        state.editingSharedDraft = null;
        saveSettings('api-mode-changed');
        render();
      });
    });

    bodyEl.querySelectorAll('input[name="phub-shared-ch"]').forEach((radio) => {
      radio.addEventListener('change', (e) => {
        settings.api.sharedChannelId = e.target.value;
        saveSettings('shared-channel-selected');
        render();
      });
    });

    bodyEl.querySelector('#phub-ui-theme')?.addEventListener('change', (e) => {
      settings.ui.theme = e.target.value;
      saveSettings('ui-theme');
      render();
    });

    bodyEl.querySelector('#phub-ui-opacity')?.addEventListener('input', (e) => {
      const val = Math.min(100, Math.max(80, Number(e.target.value) || 96));
      settings.ui.modalOpacity = val;
      const label = bodyEl.querySelector('#phub-opacity-val');
      if (label) label.textContent = `${val}%`;
      applyAdaptiveThemeVars(overlay, settings.ui);
    });

    bodyEl.querySelector('#phub-ui-opacity')?.addEventListener('change', () => {
      saveSettings('ui-opacity');
    });

    bodyEl.querySelector('#phub-ui-enhance-native')?.addEventListener('change', (e) => {
      settings.ui.enhanceNativePanel = e.target.checked;
      saveSettings('ui-enhance-native');
    });

    bodyEl.querySelector('#phub-ui-show-drawer')?.addEventListener('change', (e) => {
      settings.ui.showTweakerDrawer = e.target.checked;
      saveSettings('ui-show-drawer');
    });

    bodyEl.querySelector('#phub-import-all-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const normalized = normalizeSettings(parsed);
        Object.assign(settings, deepClone(normalized));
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
      maxTokens: Number(bodyEl.querySelector('#phub-ch-max')?.value ?? 8192),
      stream: Boolean(bodyEl.querySelector('#phub-ch-stream')?.checked),
    };
  }

  function bindChannelFormEvents(bodyEl) {
    bodyEl.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
      el.addEventListener('click', async (e) => {
        e.stopPropagation();
        const settings = getSettings();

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
          const base = state.editingSharedDraft || settings.api.builtinChannel;
          const draft = collectFormChannel(bodyEl, base);
          try {
            const models = await fetchChannelModels(draft);
            state.fetchedModels = models;
            if (state.editingSharedDraft) Object.assign(state.editingSharedDraft, draft);
            else Object.assign(settings.api.builtinChannel, draft);
            notify('success', `成功拉取 ${models.length} 个模型，可在模型输入框下拉选择`);
            renderSettingsTab(bodyEl);
          } catch (err) {
            notify('error', err instanceof Error ? err.message : String(err));
          }
        } else if (action === 'test-form-channel') {
          const base = state.editingSharedDraft || settings.api.builtinChannel;
          const draft = collectFormChannel(bodyEl, base);
          state.testingApi = true;
          renderSettingsTab(bodyEl);
          const res = await testApiChannel(draft);
          state.testingApi = false;
          if (res.ok && res.normalizedUrl) {
            draft.url = res.normalizedUrl;
          }
          if (state.editingSharedDraft) Object.assign(state.editingSharedDraft, draft);
          else Object.assign(settings.api.builtinChannel, draft);
          notify(res.ok ? 'success' : 'error', res.message);
          renderSettingsTab(bodyEl);
        } else if (action === 'save-form-channel') {
          const scope = el.getAttribute('data-scope');
          if (scope === 'shared' && state.editingSharedDraft) {
            const draft = collectFormChannel(bodyEl, state.editingSharedDraft);
            try {
              const saved = upsertSharedChannel(draft);
              settings.api.sharedChannelId = saved.id;
              state.editingSharedDraft = null;
              saveSettings('shared-ch-saved');
              notify('success', `共享渠道「${saved.name}」已保存并同步至柏宝箱/柏宝书`);
              render();
            } catch (err) {
              notify('error', err instanceof Error ? err.message : String(err));
            }
          } else {
            const draft = collectFormChannel(bodyEl, settings.api.builtinChannel);
            Object.assign(settings.api.builtinChannel, draft);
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
  if (state.tab === 'weaver') loadWorldBooksIfNeeded();
  render();
}
