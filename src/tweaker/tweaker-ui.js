/**
 * 设定微调（Tweaker）原生交互视图模块
 * 包含：
 * 1. 工作台「设定微调补丁」完整管理页（角色级 / 聊天级 / 常用条目库 / AI 世界观补丁生成 / LCS 差异预览 / 旧数据迁移）
 * 2. 原生 User 面板 #persona_description 下方的响应式「设定微调」内嵌抽屉（切换聊天 0 刷新实时更新条数）
 */

import { PHUB_STATE_CHANGED_EVENT } from '../constants.js';
import {
  getCurrentCharacterName,
  getCurrentChatId,
  getNativePersonasSnapshot,
  expandMacros,
  notify,
  readLegacyTavernHelperTweakerData,
} from '../core/tavern-adapter.js';
import {
  getSettings,
  saveSettings,
  normalizePatchOperation,
  normalizeLibraryEntry,
  importTweakerData,
} from '../core/storage.js';
import { resolveActiveApiSummary } from '../core/api-client.js';
import {
  computePatchedPersona,
  countEnabledPatches,
  computeLineDiff,
} from './patch-engine.js';
import { generateWorldviewPatchesWithAi } from '../weaver/generator.js';
import {
  resolvePersonaVariantState,
  shouldSkipCharPatchesDueToVariant,
} from '../manager/persona-variants.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const PATCH_TYPE_LABELS = {
  append: '追加',
  prepend: '前置',
  delete: '删除',
  replace: '替换',
};

function ensureBinding(level) {
  const settings = getSettings();
  const charName = getCurrentCharacterName();
  if (!charName) return null;

  if (level === 'character') {
    if (!settings.tweaker.characters[charName]) {
      settings.tweaker.characters[charName] = { patches: [] };
    }
    return settings.tweaker.characters[charName];
  }

  const chatId = getCurrentChatId();
  if (!chatId) return null;
  const chatKey = `${charName}::${chatId}`;
  if (!settings.tweaker.chats[chatKey]) {
    settings.tweaker.chats[chatKey] = { patches: [] };
  }
  return settings.tweaker.chats[chatKey];
}

function getBindingReadonly(level) {
  const settings = getSettings();
  const charName = getCurrentCharacterName();
  if (!charName) return null;
  if (level === 'character') {
    return settings.tweaker.characters[charName] || null;
  }
  const chatId = getCurrentChatId();
  if (!chatId) return null;
  return settings.tweaker.chats[`${charName}::${chatId}`] || null;
}

const tweakerSession = {
  subTab: 'character', // 'character' | 'chat' | 'ai-gen' | 'library' | 'preview' | 'migrate'
  editingIndex: -1,
  editingDraft: null,
  pickingFromLib: false,
  libEditingId: null,
  libDraft: null,
  aiHint: '',
  aiTargetLevel: 'character',
  aiLoading: false,
  aiAbort: null,
  aiCandidates: [],
  aiSelectedIdx: new Set(),
  migrateJsonText: '',
  confirmDeleteKey: '',
};

let activeTweakerRefresh = null;

export function isTweakerAiRunning() {
  return tweakerSession.aiLoading;
}

function runTweakerAiPatchBackgroundTask() {
  if (tweakerSession.aiLoading) return;
  const controller = new AbortController();
  tweakerSession.aiAbort = controller;
  tweakerSession.aiLoading = true;
  window.dispatchEvent(
    new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'bg-task-status' } })
  );
  activeTweakerRefresh?.();

  (async () => {
    try {
      const patches = await generateWorldviewPatchesWithAi({
        hint: tweakerSession.aiHint,
        signal: controller.signal,
      });
      tweakerSession.aiCandidates = patches;
      tweakerSession.aiSelectedIdx = new Set(patches.map((_, i) => i));
      notify(
        'success',
        activeTweakerRefresh
          ? `已生成 ${patches.length} 条世界观适配微调补丁`
          : `后台已生成 ${patches.length} 条世界观适配微调补丁，打开人设管家即可勾选挂载`
      );
    } catch (err) {
      if (err?.name !== 'AbortError') {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      tweakerSession.aiLoading = false;
      tweakerSession.aiAbort = null;
      window.dispatchEvent(
        new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'bg-task-status' } })
      );
      activeTweakerRefresh?.();
    }
  })();
}

/**
 * 在容器内渲染完整的「设定微调补丁」工作台面板
 */
export function mountTweakerWorkbench(container, initialSubTab = '') {
  const state = tweakerSession;
  if (initialSubTab) {
    state.subTab = initialSubTab;
  }

  function render() {
    if (!container.isConnected) return;
    const settings = getSettings();
    const charName = getCurrentCharacterName();
    const chatId = getCurrentChatId();
    const shortChat = chatId ? chatId.replace(/\.jsonl$/i, '').split('/').pop() : '';
    const charCount = countEnabledPatches(getBindingReadonly('character'), settings.tweaker.library);
    const chatCount = countEnabledPatches(getBindingReadonly('chat'), settings.tweaker.library);
    const libCount = settings.tweaker.library.length;

    container.innerHTML = `
      <div class="phub-tweaker-wrap">
        <div class="phub-toolbar-row phub-between">
          <div class="phub-context-pill">
            <span class="fa-solid fa-sliders"></span>
            <span>当前角色：<strong>${escapeHtml(charName || '未选择角色')}</strong></span>
            ${shortChat ? `<span class="phub-sep">|</span><span>聊天：<strong>${escapeHtml(shortChat)}</strong></span>` : ''}
          </div>
          <label class="phub-switch-label" title="关闭后所有微调补丁暂停注入，不影响已保存配置">
            <input type="checkbox" data-action="toggle-tweaker-master" ${settings.tweaker.enabled ? 'checked' : ''} />
            <span>启用微调注入</span>
          </label>
        </div>

        <div class="phub-subtabs">
          <button type="button" class="phub-subtab ${state.subTab === 'character' ? 'active' : ''}" data-subtab="character">
            角色级补丁 <span class="phub-count-badge">${charCount}</span>
          </button>
          <button type="button" class="phub-subtab ${state.subTab === 'chat' ? 'active' : ''}" data-subtab="chat">
            聊天级补丁 <span class="phub-count-badge">${chatCount}</span>
          </button>
          <button type="button" class="phub-subtab phub-subtab-accent ${state.subTab === 'ai-gen' ? 'active' : ''}" data-subtab="ai-gen">
            <span class="fa-solid fa-wand-magic-sparkles"></span> AI 世界观适配补丁
          </button>
          <button type="button" class="phub-subtab ${state.subTab === 'library' ? 'active' : ''}" data-subtab="library">
            常用条目库 <span class="phub-count-badge">${libCount}</span>
          </button>
          <button type="button" class="phub-subtab ${state.subTab === 'preview' ? 'active' : ''}" data-subtab="preview">
            差异预览
          </button>
          <button type="button" class="phub-subtab ${state.subTab === 'migrate' ? 'active' : ''}" data-subtab="migrate">
            导入/迁移
          </button>
        </div>

        <div class="phub-tweaker-body">
          ${renderActiveSubTab(settings, charName, shortChat)}
        </div>
      </div>
    `;

    bindEvents();
  }

  function renderActiveSubTab(settings, charName, shortChat) {
    if (state.subTab === 'character' || state.subTab === 'chat') {
      return renderPatchLevelView(state.subTab, settings, charName, shortChat);
    }
    if (state.subTab === 'ai-gen') {
      return renderAiPatchGeneratorView(charName);
    }
    if (state.subTab === 'library') {
      return renderLibraryView(settings);
    }
    if (state.subTab === 'preview') {
      return renderDiffPreviewView(settings, charName);
    }
    return renderMigrateView();
  }

  function renderPatchLevelView(level, settings, charName, shortChat) {
    if (!charName) {
      return `<div class="phub-empty-box">请先进入任意角色聊天，再配置角色级或聊天级微调补丁（切换角色/聊天自动 0 刷新同步）。</div>`;
    }
    if (level === 'chat' && !shortChat) {
      return `<div class="phub-empty-box">当前未检测到活跃聊天文件，请先打开具体聊天记录。</div>`;
    }

    const binding = getBindingReadonly(level);
    const patches = binding?.patches || [];
    const hintText =
      level === 'character'
        ? `对角色「${escapeHtml(charName)}」的所有聊天生效，生成时动态替换提示词，不污染主设底稿。`
        : `仅对当前聊天「${escapeHtml(shortChat)}」生效，在角色级补丁之后叠加执行。`;

    const listHtml =
      patches.length === 0
        ? `<div class="phub-empty-box">当前暂无补丁。你可以手动添加、从常用条目库引入，或点击上方「AI 世界观适配补丁」一键生成。</div>`
        : patches
            .map((bound, idx) => {
              const isLib = bound.source === 'library';
              const libEntry = isLib
                ? settings.tweaker.library.find((e) => e.id === bound.entry_id)
                : null;
              const enabled = isLib ? bound.enabled !== false : bound.patch?.enabled !== false;
              const pType = isLib ? libEntry?.patch?.type || 'append' : bound.patch?.type || 'append';
              const title = isLib
                ? `[库] ${libEntry?.name || '已失效条目'}`
                : bound.patch?.label || (bound.patch?.value || '').slice(0, 56) || '空补丁';
              const detail = isLib
                ? libEntry?.patch?.value || ''
                : bound.patch?.type === 'replace'
                  ? `${bound.patch.value}  ➜  ${bound.patch.replacement || '(空)'}`
                  : bound.patch?.value || '';

              return `
                <div class="phub-patch-card ${enabled ? '' : 'is-disabled'}">
                  <div class="phub-patch-main">
                    <input type="checkbox" class="phub-checkbox" data-action="toggle-patch" data-idx="${idx}" ${enabled ? 'checked' : ''} />
                    <span class="phub-type-tag phub-type-${escapeHtml(pType)}">${escapeHtml(PATCH_TYPE_LABELS[pType] || pType)}</span>
                    <div class="phub-patch-texts">
                      <div class="phub-patch-title">${escapeHtml(title)}</div>
                      ${detail ? `<div class="phub-patch-preview">${escapeHtml(detail.slice(0, 110))}</div>` : ''}
                    </div>
                    <div class="phub-patch-btns">
                      ${idx > 0 ? `<button type="button" class="phub-icon-btn" title="上移" data-action="move-patch" data-idx="${idx}" data-dir="-1"><span class="fa-solid fa-chevron-up"></span></button>` : ''}
                      ${idx < patches.length - 1 ? `<button type="button" class="phub-icon-btn" title="下移" data-action="move-patch" data-idx="${idx}" data-dir="1"><span class="fa-solid fa-chevron-down"></span></button>` : ''}
                      ${!isLib ? `<button type="button" class="phub-icon-btn" title="编辑" data-action="edit-patch" data-idx="${idx}"><span class="fa-solid fa-pen"></span></button>` : ''}
                      <button type="button" class="phub-icon-btn phub-danger-hover" title="移除" data-action="delete-patch" data-idx="${idx}"><span class="fa-solid fa-trash-can"></span></button>
                    </div>
                  </div>
                </div>
              `;
            })
            .join('');

    const editorHtml =
      state.editingDraft !== null
        ? renderInlinePatchEditor(state.editingDraft, state.editingIndex === -1 ? '新建微调补丁' : '编辑微调补丁')
        : '';

    const pickerHtml = state.pickingFromLib
      ? `
        <div class="phub-subpanel">
          <div class="phub-subpanel-title">从常用条目库选择引入</div>
          ${
            settings.tweaker.library.length === 0
              ? `<div class="phub-muted">常用条目库为空，请先在「常用条目库」页签添加。</div>`
              : `<div class="phub-chip-grid">
                  ${settings.tweaker.library
                    .map(
                      (entry) => `
                    <button type="button" class="phub-btn phub-btn-ghost" data-action="pick-lib-entry" data-entry-id="${escapeHtml(entry.id)}">
                      <span class="phub-type-tag phub-type-${escapeHtml(entry.patch.type)}">${escapeHtml(PATCH_TYPE_LABELS[entry.patch.type] || entry.patch.type)}</span>
                      <span>${escapeHtml(entry.name || '未命名条目')}</span>
                    </button>`
                    )
                    .join('')}
                </div>`
          }
          <div class="phub-row-end"><button type="button" class="phub-btn" data-action="close-lib-picker">取消</button></div>
        </div>
      `
      : '';

    const variantState = resolvePersonaVariantState();
    const skipNoticeHtml =
      level === 'character' &&
      variantState.mode === 'variant' &&
      variantState.activeVariant?.skipCharPatches !== false
        ? `<div class="phub-info-banner" style="margin-bottom:8px;">
            <div>当前角色正在生效专属覆盖人设版「<strong>${escapeHtml(variantState.activeVariant.name)}</strong>」，已自动跳过下方的角色级旧补丁以防冲突（聊天级补丁仍可叠加；如需同时生效可在人设库版本管理中关闭跳过开关）。</div>
          </div>`
        : '';

    return `
      ${skipNoticeHtml}
      <p class="phub-hint-line">${hintText}</p>
      <div class="phub-patch-list">${listHtml}</div>
      <div class="phub-action-bar">
        <button type="button" class="phub-btn phub-btn-primary" data-action="new-inline-patch">
          <span class="fa-solid fa-plus"></span> 手动添加补丁
        </button>
        <button type="button" class="phub-btn" data-action="open-lib-picker">
          <span class="fa-solid fa-book-bookmark"></span> 从条目库引入
        </button>
        <button type="button" class="phub-btn" data-subtab="ai-gen">
          <span class="fa-solid fa-wand-magic-sparkles"></span> AI 生成适配补丁
        </button>
      </div>
      ${editorHtml}
      ${pickerHtml}
    `;
  }

  function renderInlinePatchEditor(draft, heading) {
    const showRegex = draft.type === 'delete' || draft.type === 'replace';
    const valLabel =
      draft.type === 'replace'
        ? '要在原人设中查找的文本 / 正则'
        : draft.type === 'delete'
          ? '要从原人设中剔除的文本 / 正则'
          : '要注入的设定文本（支持 {{user}} / {{char}} 宏）';

    return `
      <div class="phub-subpanel">
        <div class="phub-subpanel-title">${escapeHtml(heading)}</div>
        <div class="phub-form-grid">
          <div class="phub-field">
            <label>补丁备注标签</label>
            <input type="text" class="phub-input" id="phub-patch-label" value="${escapeHtml(draft.label)}" placeholder="例如：古风服饰替换 / 隐瞒现代身份" />
          </div>
          <div class="phub-field-row">
            <div class="phub-field">
              <label>操作类型</label>
              <select class="phub-select" id="phub-patch-type">
                <option value="append" ${draft.type === 'append' ? 'selected' : ''}>追加到末尾 (append)</option>
                <option value="prepend" ${draft.type === 'prepend' ? 'selected' : ''}>前置到开头 (prepend)</option>
                <option value="replace" ${draft.type === 'replace' ? 'selected' : ''}>查找并替换 (replace)</option>
                <option value="delete" ${draft.type === 'delete' ? 'selected' : ''}>查找并删除 (delete)</option>
              </select>
            </div>
            ${
              showRegex
                ? `<label class="phub-checkbox-inline">
                    <input type="checkbox" id="phub-patch-regex" ${draft.use_regex ? 'checked' : ''} />
                    <span>启用正则表达式（如 <code>/现代装.*/g</code>）</span>
                  </label>`
                : ''
            }
          </div>
          <div class="phub-field">
            <label>${escapeHtml(valLabel)}</label>
            <textarea class="phub-textarea" id="phub-patch-value" rows="3" placeholder="填写文本内容...">${escapeHtml(draft.value)}</textarea>
          </div>
          ${
            draft.type === 'replace'
              ? `<div class="phub-field">
                  <label>替换为新文本</label>
                  <textarea class="phub-textarea" id="phub-patch-replacement" rows="3" placeholder="填写替换后的文本...">${escapeHtml(draft.replacement || '')}</textarea>
                </div>`
              : ''
          }
          <div class="phub-row-end">
            <button type="button" class="phub-btn" data-action="cancel-patch-edit">取消</button>
            <button type="button" class="phub-btn phub-btn-primary" data-action="save-patch-edit">保存补丁</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderAiPatchGeneratorView(charName) {
    const apiSummary = resolveActiveApiSummary();
    const candidatesHtml =
      state.aiCandidates.length > 0
        ? `
          <div class="phub-subpanel">
            <div class="phub-between">
              <div class="phub-subpanel-title">AI 生成的候选补丁（勾选后一键挂载）</div>
              <div class="phub-field-inline">
                <span>挂载层级：</span>
                <select class="phub-select phub-select-sm" id="phub-ai-target-level">
                  <option value="character" ${state.aiTargetLevel === 'character' ? 'selected' : ''}>角色级（该角色所有聊天）</option>
                  <option value="chat" ${state.aiTargetLevel === 'chat' ? 'selected' : ''}>聊天级（仅当前聊天）</option>
                </select>
              </div>
            </div>
            <div class="phub-patch-list">
              ${state.aiCandidates
                .map(
                  (cand, idx) => `
                  <label class="phub-patch-card phub-clickable">
                    <div class="phub-patch-main">
                      <input type="checkbox" class="phub-checkbox" data-action="toggle-ai-cand" data-idx="${idx}" ${state.aiSelectedIdx.has(idx) ? 'checked' : ''} />
                      <span class="phub-type-tag phub-type-${escapeHtml(cand.type)}">${escapeHtml(PATCH_TYPE_LABELS[cand.type] || cand.type)}</span>
                      <div class="phub-patch-texts">
                        <div class="phub-patch-title">${escapeHtml(cand.label)}</div>
                        <div class="phub-patch-preview">${cand.type === 'replace' ? `查找：${escapeHtml(cand.value)}\n替换：${escapeHtml(cand.replacement)}` : escapeHtml(cand.value)}</div>
                      </div>
                    </div>
                  </label>
                `
                )
                .join('')}
            </div>
            <div class="phub-row-end">
              <button type="button" class="phub-btn phub-btn-primary" data-action="apply-ai-candidates">
                <span class="fa-solid fa-check"></span> 挂载所选补丁 (${state.aiSelectedIdx.size})
              </button>
            </div>
          </div>
        `
        : '';

    return `
      <div class="phub-info-banner">
        <div><strong>跨世界观无损适配</strong>：自动读取当前激活主设 + 角色「<strong>${escapeHtml(charName || '未打开角色卡')}</strong>」的世界观与开场白，生成服饰/表面身份/时代背景微调补丁，完全不污染主设原稿（关闭窗口也会在后台继续生成）。</div>
        <div class="phub-muted">当前调用通道：${escapeHtml(apiSummary.label)}</div>
      </div>
      <div class="phub-field">
        <label>适配方向补充说明（可选）</label>
        <textarea class="phub-textarea" id="phub-ai-patch-hint" rows="3" placeholder="例如：把现代西装与手机替换为符合该仙侠世界观的外门弟子服饰与玉简，并追加初入山门的落魄背景...">${escapeHtml(state.aiHint)}</textarea>
      </div>
      <div class="phub-action-bar">
        <button type="button" class="phub-btn phub-btn-primary" data-action="run-ai-patch-gen" ${state.aiLoading ? 'disabled' : ''}>
          <span class="fa-solid ${state.aiLoading ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></span>
          ${state.aiLoading ? '正在后台分析角色世界观并生成补丁...' : 'AI 一键生成专属微调补丁'}
        </button>
        ${state.aiLoading ? `<button type="button" class="phub-btn phub-btn-danger" data-action="abort-ai-patch-gen"><span class="fa-solid fa-stop"></span> 停止生成</button>` : ''}
      </div>
      ${candidatesHtml}
    `;
  }

  function renderLibraryView(settings) {
    const lib = settings.tweaker.library;
    const listHtml =
      lib.length === 0
        ? `<div class="phub-empty-box">常用条目库为空。可将高频使用的设定补丁（如特定世界观马甲、防崩坏补充声明）存入此处，跨任意角色一键复用。</div>`
        : lib
            .map((entry) => {
              const askConfirm = state.confirmDeleteKey === entry.id;
              return `
                <div class="phub-patch-card">
                  <div class="phub-patch-main">
                    <span class="phub-type-tag phub-type-${escapeHtml(entry.patch.type)}">${escapeHtml(PATCH_TYPE_LABELS[entry.patch.type] || entry.patch.type)}</span>
                    <div class="phub-patch-texts">
                      <div class="phub-patch-title">${escapeHtml(entry.name || '未命名条目')}</div>
                      ${entry.description ? `<div class="phub-muted">${escapeHtml(entry.description)}</div>` : ''}
                      <div class="phub-patch-preview">${escapeHtml((entry.patch.value || '').slice(0, 100))}</div>
                    </div>
                    <div class="phub-patch-btns">
                      <button type="button" class="phub-icon-btn" title="编辑条目" data-action="edit-lib-entry" data-id="${escapeHtml(entry.id)}"><span class="fa-solid fa-pen"></span></button>
                      ${
                        askConfirm
                          ? `<button type="button" class="phub-btn phub-btn-danger phub-btn-xs" data-action="confirm-del-lib" data-id="${escapeHtml(entry.id)}">确认删除</button>`
                          : `<button type="button" class="phub-icon-btn phub-danger-hover" title="删除条目" data-action="ask-del-lib" data-id="${escapeHtml(entry.id)}"><span class="fa-solid fa-trash-can"></span></button>`
                      }
                    </div>
                  </div>
                </div>
              `;
            })
            .join('');

    const editorHtml = state.libDraft
      ? `
        <div class="phub-subpanel">
          <div class="phub-subpanel-title">${state.libEditingId ? '编辑常用条目' : '新建常用条目'}</div>
          <div class="phub-form-grid">
            <div class="phub-field-row">
              <div class="phub-field">
                <label>条目名称</label>
                <input type="text" class="phub-input" id="phub-lib-name" value="${escapeHtml(state.libDraft.name)}" placeholder="如：古风通用常服" />
              </div>
              <div class="phub-field">
                <label>简短备注（可选）</label>
                <input type="text" class="phub-input" id="phub-lib-desc" value="${escapeHtml(state.libDraft.description)}" placeholder="适用场景说明" />
              </div>
            </div>
            <div class="phub-field-row">
              <div class="phub-field">
                <label>补丁类型</label>
                <select class="phub-select" id="phub-lib-type">
                  <option value="append" ${state.libDraft.patch.type === 'append' ? 'selected' : ''}>追加 (append)</option>
                  <option value="prepend" ${state.libDraft.patch.type === 'prepend' ? 'selected' : ''}>前置 (prepend)</option>
                  <option value="replace" ${state.libDraft.patch.type === 'replace' ? 'selected' : ''}>替换 (replace)</option>
                  <option value="delete" ${state.libDraft.patch.type === 'delete' ? 'selected' : ''}>删除 (delete)</option>
                </select>
              </div>
              ${
                state.libDraft.patch.type === 'delete' || state.libDraft.patch.type === 'replace'
                  ? `<label class="phub-checkbox-inline">
                      <input type="checkbox" id="phub-lib-regex" ${state.libDraft.patch.use_regex ? 'checked' : ''} />
                      <span>使用正则表达式</span>
                    </label>`
                  : ''
              }
            </div>
            <div class="phub-field">
              <label>${state.libDraft.patch.type === 'replace' ? '查找内容' : '补丁文本内容'}</label>
              <textarea class="phub-textarea" id="phub-lib-val" rows="3">${escapeHtml(state.libDraft.patch.value)}</textarea>
            </div>
            ${
              state.libDraft.patch.type === 'replace'
                ? `<div class="phub-field">
                    <label>替换为</label>
                    <textarea class="phub-textarea" id="phub-lib-rep" rows="3">${escapeHtml(state.libDraft.patch.replacement)}</textarea>
                  </div>`
                : ''
            }
            <div class="phub-row-end">
              <button type="button" class="phub-btn" data-action="cancel-lib-edit">取消</button>
              <button type="button" class="phub-btn phub-btn-primary" data-action="save-lib-edit">保存条目</button>
            </div>
          </div>
        </div>
      `
      : '';

    return `
      <div class="phub-patch-list">${listHtml}</div>
      <div class="phub-action-bar">
        <button type="button" class="phub-btn phub-btn-primary" data-action="new-lib-entry">
          <span class="fa-solid fa-plus"></span> 新建常用条目
        </button>
      </div>
      ${editorHtml}
    `;
  }

  function renderDiffPreviewView(settings, charName) {
    const rawPersona = getNativePersonasSnapshot().activeDescription || '';
    if (!rawPersona.trim()) {
      return `<div class="phub-empty-box">当前未设置基础 User 人设描述（#persona_description 为空）。</div>`;
    }
    const expanded = expandMacros(rawPersona);
    const chatId = getCurrentChatId();
    const skipCharPatches = shouldSkipCharPatchesDueToVariant();
    const patched = charName
      ? computePatchedPersona(expanded, charName, chatId, settings.tweaker, { skipCharPatches })
      : expanded;

    const chunks = computeLineDiff(expanded, patched);
    const noChange = patched === expanded;

    const diffHtml = chunks
      .map((c) => {
        if (c.type === 'removed') {
          return `<div class="phub-diff-line phub-diff-del">- ${escapeHtml(c.text)}</div>`;
        }
        if (c.type === 'added') {
          return `<div class="phub-diff-line phub-diff-add">+ ${escapeHtml(c.text)}</div>`;
        }
        return `<div class="phub-diff-line">${escapeHtml(c.text)}</div>`;
      })
      .join('');

    return `
      <p class="phub-hint-line">
        以下为当前角色与当前聊天叠加补丁后实际发往大模型的 Persona 预览（<span class="phub-legend-del">红色删除线 = 被剔除原句</span>，<span class="phub-legend-add">绿色高亮 = 注入的新设定</span>）：
      </p>
      ${noChange ? `<div class="phub-muted" style="margin-bottom:8px;">当前未产生任何文本变化（可能未选择角色或尚未启用补丁）。</div>` : ''}
      <div class="phub-diff-box">${diffHtml}</div>
    `;
  }

  function renderMigrateView() {
    const legacyDetected = Boolean(readLegacyTavernHelperTweakerData());
    return `
      <div class="phub-subpanel">
        <div class="phub-subpanel-title">从旧版《User人设微调》脚本无损迁移</div>
        <p class="phub-hint-line">
          支持直接读取当前页面 TavernHelper 全局变量中的 <code>persona_tweaker</code> 旧数据，或粘贴导出的脚本/配置 JSON，导入后即可停用旧脚本（彻底告别切聊天整页刷新与外网 CDN 依赖）。
        </p>
        <div class="phub-action-bar">
          <button type="button" class="phub-btn phub-btn-primary" data-action="import-from-tavernhelper" ${legacyDetected ? '' : 'disabled'}>
            <span class="fa-solid fa-bolt"></span>
            ${legacyDetected ? '检测到旧版全局变量，一键自动导入' : '当前页面未检测到 TavernHelper 旧版微调变量'}
          </button>
          <button type="button" class="phub-btn" data-action="export-tweaker-json">
            <span class="fa-solid fa-download"></span> 导出当前微调配置 JSON
          </button>
        </div>
        <div class="phub-field" style="margin-top:12px;">
          <label>或粘贴备份 JSON 手动导入合并</label>
          <textarea class="phub-textarea" id="phub-migrate-json" rows="4" placeholder='粘贴包含 library / characters / chats 的 JSON 数据...'>${escapeHtml(state.migrateJsonText)}</textarea>
        </div>
        <div class="phub-row-end">
          <button type="button" class="phub-btn" data-action="import-from-textarea">解析并合并 JSON</button>
        </div>
      </div>
    `;
  }

  function syncPatchDraftFromDom() {
    if (!state.editingDraft) return;
    const labelEl = container.querySelector('#phub-patch-label');
    const typeEl = container.querySelector('#phub-patch-type');
    const regexEl = container.querySelector('#phub-patch-regex');
    const valEl = container.querySelector('#phub-patch-value');
    const repEl = container.querySelector('#phub-patch-replacement');
    if (labelEl) state.editingDraft.label = labelEl.value;
    if (typeEl) state.editingDraft.type = typeEl.value;
    if (regexEl) state.editingDraft.use_regex = regexEl.checked;
    if (valEl) state.editingDraft.value = valEl.value;
    if (repEl) state.editingDraft.replacement = repEl.value;
  }

  function syncLibDraftFromDom() {
    if (!state.libDraft) return;
    const nameEl = container.querySelector('#phub-lib-name');
    const descEl = container.querySelector('#phub-lib-desc');
    const typeEl = container.querySelector('#phub-lib-type');
    const regexEl = container.querySelector('#phub-lib-regex');
    const valEl = container.querySelector('#phub-lib-val');
    const repEl = container.querySelector('#phub-lib-rep');
    if (nameEl) state.libDraft.name = nameEl.value;
    if (descEl) state.libDraft.description = descEl.value;
    if (typeEl) state.libDraft.patch.type = typeEl.value;
    if (regexEl) state.libDraft.patch.use_regex = regexEl.checked;
    if (valEl) state.libDraft.patch.value = valEl.value;
    if (repEl) state.libDraft.patch.replacement = repEl.value;
  }

  function bindEvents() {
    container.querySelectorAll('[data-subtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.subTab = btn.getAttribute('data-subtab') || 'character';
        state.editingDraft = null;
        state.pickingFromLib = false;
        state.confirmDeleteKey = '';
        render();
      });
    });

    const masterToggle = container.querySelector('[data-action="toggle-tweaker-master"]');
    masterToggle?.addEventListener('change', (e) => {
      getSettings().tweaker.enabled = e.target.checked;
      saveSettings('tweaker-master-toggle');
    });

    // 动态切换补丁类型时刷新表单字段
    container.querySelector('#phub-patch-type')?.addEventListener('change', () => {
      syncPatchDraftFromDom();
      if (state.editingDraft.type === 'append' || state.editingDraft.type === 'prepend') {
        state.editingDraft.use_regex = false;
      }
      render();
    });

    container.querySelector('#phub-lib-type')?.addEventListener('change', () => {
      syncLibDraftFromDom();
      if (state.libDraft.patch.type === 'append' || state.libDraft.patch.type === 'prepend') {
        state.libDraft.patch.use_regex = false;
      }
      render();
    });

    container.querySelector('#phub-ai-target-level')?.addEventListener('change', (e) => {
      state.aiTargetLevel = e.target.value === 'chat' ? 'chat' : 'character';
    });

    container.querySelector('#phub-ai-patch-hint')?.addEventListener('input', (e) => {
      state.aiHint = e.target.value;
    });

    container.querySelector('#phub-migrate-json')?.addEventListener('input', (e) => {
      state.migrateJsonText = e.target.value;
    });

    ['#phub-patch-label', '#phub-patch-value', '#phub-patch-replacement'].forEach((sel) => {
      container.querySelector(sel)?.addEventListener('input', syncPatchDraftFromDom);
    });
    container.querySelector('#phub-patch-regex')?.addEventListener('change', syncPatchDraftFromDom);

    ['#phub-lib-name', '#phub-lib-desc', '#phub-lib-val', '#phub-lib-rep'].forEach((sel) => {
      container.querySelector(sel)?.addEventListener('input', syncLibDraftFromDom);
    });
    container.querySelector('#phub-lib-regex')?.addEventListener('change', syncLibDraftFromDom);

    container.querySelectorAll('[data-action]').forEach((el) => {
      const action = el.getAttribute('data-action');
      if (action === 'toggle-tweaker-master') return;

      if (action === 'toggle-patch') {
        el.addEventListener('change', () => {
          const idx = Number(el.getAttribute('data-idx'));
          const binding = getBindingReadonly(state.subTab);
          const item = binding?.patches?.[idx];
          if (!item) return;
          if (item.source === 'inline') {
            item.patch.enabled = el.checked;
          } else {
            item.enabled = el.checked;
          }
          saveSettings('tweaker-toggle-patch');
          render();
        });
        return;
      }

      if (action === 'toggle-ai-cand') {
        el.addEventListener('change', () => {
          const idx = Number(el.getAttribute('data-idx'));
          if (el.checked) state.aiSelectedIdx.add(idx);
          else state.aiSelectedIdx.delete(idx);
          render();
        });
        return;
      }

      el.addEventListener('click', async () => {
        const level = state.subTab === 'chat' ? 'chat' : 'character';

        if (action === 'new-inline-patch') {
          state.editingIndex = -1;
          state.editingDraft = normalizePatchOperation({ type: 'append', value: '' });
          state.pickingFromLib = false;
          render();
        } else if (action === 'edit-patch') {
          const idx = Number(el.getAttribute('data-idx'));
          const item = getBindingReadonly(level)?.patches?.[idx];
          if (item?.source === 'inline') {
            state.editingIndex = idx;
            state.editingDraft = normalizePatchOperation(item.patch);
            render();
          }
        } else if (action === 'cancel-patch-edit') {
          state.editingDraft = null;
          state.editingIndex = -1;
          render();
        } else if (action === 'save-patch-edit') {
          syncPatchDraftFromDom();
          const binding = ensureBinding(level);
          if (!binding) {
            notify('warning', '请先打开一个角色或聊天');
            return;
          }
          const normalized = normalizePatchOperation(state.editingDraft);
          if (state.editingIndex >= 0 && binding.patches[state.editingIndex]?.source === 'inline') {
            binding.patches[state.editingIndex].patch = normalized;
          } else {
            binding.patches.push({ source: 'inline', patch: normalized });
          }
          state.editingDraft = null;
          state.editingIndex = -1;
          saveSettings('tweaker-save-patch');
          notify('success', '微调补丁已保存');
          render();
        } else if (action === 'move-patch') {
          const idx = Number(el.getAttribute('data-idx'));
          const dir = Number(el.getAttribute('data-dir'));
          const binding = getBindingReadonly(level);
          const toIdx = idx + dir;
          if (binding && toIdx >= 0 && toIdx < binding.patches.length) {
            const [moved] = binding.patches.splice(idx, 1);
            binding.patches.splice(toIdx, 0, moved);
            saveSettings('tweaker-move-patch');
            render();
          }
        } else if (action === 'delete-patch') {
          const idx = Number(el.getAttribute('data-idx'));
          const binding = getBindingReadonly(level);
          if (binding) {
            binding.patches.splice(idx, 1);
            saveSettings('tweaker-delete-patch');
            render();
          }
        } else if (action === 'open-lib-picker') {
          state.pickingFromLib = true;
          state.editingDraft = null;
          render();
        } else if (action === 'close-lib-picker') {
          state.pickingFromLib = false;
          render();
        } else if (action === 'pick-lib-entry') {
          const entryId = el.getAttribute('data-entry-id');
          const binding = ensureBinding(level);
          if (binding && entryId) {
            binding.patches.push({ source: 'library', entry_id: entryId, enabled: true });
            state.pickingFromLib = false;
            saveSettings('tweaker-add-lib-ref');
            render();
          }
        } else if (action === 'new-lib-entry') {
          state.libEditingId = null;
          state.libDraft = normalizeLibraryEntry({ name: '', patch: { type: 'append', value: '' } });
          render();
        } else if (action === 'edit-lib-entry') {
          const id = el.getAttribute('data-id');
          const found = getSettings().tweaker.library.find((e) => e.id === id);
          if (found) {
            state.libEditingId = found.id;
            state.libDraft = normalizeLibraryEntry(JSON.parse(JSON.stringify(found)));
            render();
          }
        } else if (action === 'cancel-lib-edit') {
          state.libDraft = null;
          state.libEditingId = null;
          render();
        } else if (action === 'save-lib-edit') {
          syncLibDraftFromDom();
          const normalized = normalizeLibraryEntry(state.libDraft);
          if (!normalized.name.trim()) {
            notify('warning', '请填写常用条目名称');
            return;
          }
          const lib = getSettings().tweaker.library;
          const idx = lib.findIndex((e) => e.id === state.libEditingId);
          if (idx >= 0) lib[idx] = normalized;
          else lib.push(normalized);
          state.libDraft = null;
          state.libEditingId = null;
          saveSettings('tweaker-save-lib');
          notify('success', '常用条目已保存');
          render();
        } else if (action === 'ask-del-lib') {
          state.confirmDeleteKey = el.getAttribute('data-id') || '';
          render();
        } else if (action === 'confirm-del-lib') {
          const id = el.getAttribute('data-id');
          const settings = getSettings();
          settings.tweaker.library = settings.tweaker.library.filter((e) => e.id !== id);
          state.confirmDeleteKey = '';
          saveSettings('tweaker-del-lib');
          render();
        } else if (action === 'run-ai-patch-gen') {
          const hintInput = container.querySelector('#phub-ai-patch-hint');
          state.aiHint = hintInput ? hintInput.value : state.aiHint;
          runTweakerAiPatchBackgroundTask();
        } else if (action === 'abort-ai-patch-gen') {
          state.aiAbort?.abort();
          state.aiAbort = null;
          state.aiLoading = false;
          render();
        } else if (action === 'apply-ai-candidates') {
          const binding = ensureBinding(state.aiTargetLevel);
          if (!binding) {
            notify('warning', '请先进入一个角色聊天再挂载补丁');
            return;
          }
          let added = 0;
          state.aiCandidates.forEach((cand, idx) => {
            if (state.aiSelectedIdx.has(idx)) {
              binding.patches.push({ source: 'inline', patch: normalizePatchOperation(cand) });
              added += 1;
            }
          });
          if (added > 0) {
            saveSettings('tweaker-apply-ai-patches');
            notify('success', `已将 ${added} 条补丁挂载至${state.aiTargetLevel === 'chat' ? '当前聊天' : '当前角色'}`);
            state.subTab = state.aiTargetLevel;
            state.aiCandidates = [];
            state.aiSelectedIdx.clear();
            render();
          }
        } else if (action === 'import-from-tavernhelper') {
          const raw = readLegacyTavernHelperTweakerData();
          if (!raw) {
            notify('warning', '未检测到旧版全局变量数据');
            return;
          }
          const res = importTweakerData(raw);
          notify(
            'success',
            `迁移完成：导入条目库 ${res.importedLibCount} 条、角色补丁 ${res.importedCharCount} 条、聊天补丁 ${res.importedChatCount} 条`
          );
          render();
        } else if (action === 'import-from-textarea') {
          const ta = container.querySelector('#phub-migrate-json');
          state.migrateJsonText = ta ? ta.value : '';
          try {
            const parsed = JSON.parse(state.migrateJsonText);
            const res = importTweakerData(parsed);
            state.migrateJsonText = '';
            notify(
              'success',
              `导入成功：条目库 ${res.importedLibCount} 条、角色补丁 ${res.importedCharCount} 条、聊天补丁 ${res.importedChatCount} 条`
            );
            render();
          } catch (err) {
            notify('error', `JSON 解析或导入失败：${err instanceof Error ? err.message : String(err)}`);
          }
        } else if (action === 'export-tweaker-json') {
          const blob = new Blob([JSON.stringify(getSettings().tweaker, null, 2)], {
            type: 'application/json',
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `persona-hub-tweaker-${new Date().toISOString().slice(0, 10)}.json`;
          a.click();
          URL.revokeObjectURL(url);
        }
      });
    });
  }

  activeTweakerRefresh = render;
  render();
  return {
    refresh: render,
    unmount: () => {
      if (activeTweakerRefresh === render) activeTweakerRefresh = null;
    },
  };
}

/**
 * 在酒馆原生 #user_settings_block (#persona_description 下方) 挂载轻量级「设定微调」响应式内嵌抽屉
 */
export function mountNativeInlineTweakerDrawer(onOpenModalTab) {
  if (typeof document === 'undefined') return;
  if (document.getElementById('phub-inline-tweaker-drawer')) return;
  if (!getSettings().ui.showTweakerDrawer) return;

  const descTextarea = document.querySelector('#persona_description');
  const hostBlock = document.querySelector('#user_settings_block') || document.querySelector('#PersonaManagement');
  if (!descTextarea && !hostBlock) return;

  const wrapper = document.createElement('div');
  wrapper.id = 'phub-inline-tweaker-drawer';
  wrapper.className = 'inline-drawer phub-inline-drawer';

  function updateDrawerContent(force = false) {
    if (!wrapper.isConnected) return;
    if (!force) {
      const hostDrawer = document.getElementById('PersonaManagement');
      if (
        hostDrawer &&
        (hostDrawer.classList.contains('closedDrawer') ||
          hostDrawer.classList.contains('phub-drawer-takeover'))
      ) {
        return;
      }
    }
    const settings = getSettings();
    const charName = getCurrentCharacterName();
    const charCount = countEnabledPatches(getBindingReadonly('character'), settings.tweaker.library);
    const chatCount = countEnabledPatches(getBindingReadonly('chat'), settings.tweaker.library);

    const statusEl = wrapper.querySelector('.phub-drawer-status');
    if (statusEl) {
      statusEl.innerHTML = charName
        ? `当前角色 <strong>${escapeHtml(charName)}</strong>：角色补丁 <b>${charCount}</b> 条 | 聊天补丁 <b>${chatCount}</b> 条 ${settings.tweaker.enabled ? '' : '<span class="phub-muted">(已暂停)</span>'}`
        : `当前未打开角色聊天（0 刷新自动跟随当前聊天切换）`;
    }
  }

  wrapper.innerHTML = `
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>Persona 设定微调</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="phub-drawer-inner">
        <div class="phub-drawer-status"></div>
        <div class="phub-drawer-actions">
          <button type="button" class="menu_button phub-native-btn" data-open="tweaker">
            <span class="fa-solid fa-sliders"></span> 管理微调补丁
          </button>
          <button type="button" class="menu_button phub-native-btn" data-open="tweaker-ai">
            <span class="fa-solid fa-wand-magic-sparkles"></span> AI 生成当前角色适配补丁
          </button>
        </div>
      </div>
    </div>
  `;

  if (descTextarea && descTextarea.parentElement) {
    descTextarea.parentElement.insertAdjacentElement('afterend', wrapper);
  } else if (hostBlock) {
    hostBlock.appendChild(wrapper);
  }

  wrapper.querySelector('[data-open="tweaker"]')?.addEventListener('click', () => {
    onOpenModalTab('tweaker', 'character');
  });
  wrapper.querySelector('[data-open="tweaker-ai"]')?.addEventListener('click', () => {
    onOpenModalTab('tweaker', 'ai-gen');
  });

  wrapper._phubRefresh = () => updateDrawerContent(true);
  updateDrawerContent(false);
  window.addEventListener(PHUB_STATE_CHANGED_EVENT, () => updateDrawerContent(false));
}
