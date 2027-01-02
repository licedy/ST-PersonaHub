/**
 * 方案 A · 双栏主控工作台式「人设库与当前主设控制台」视图模块
 *
 * 核心设计：
 * 1. 电脑端宽屏采用「左栏高密度人设库 + 右栏常驻当前人设主控台」双栏同屏，切人设/锁定/专属版/改描述一屏搞定；
 * 2. 360px 手机端自动解耦为顶部「当前」与「人设库」两个独立单屏视图，人设库支持底部半屏操作抽屉（Bottom Sheet），大触控区零拥挤；
 * 3. 人设库支持一键切换两种零废话布局：
 *    - 「列表」模式：头像 + 单行名字 + 单行备注/状态（零大段 YAML 正文堆砌、零字数噪音、零名字竖排折行）；
 *    - 「头像」模式：正方形头像 + 单行名字 + 单行最基础信息（优先展示备注，辅以极简关键绑定/专属状态，零长段介绍堆砌）；
 * 4. 100% 完整保留并升级酒馆原生前台功能：
 *    - 锁定聊天 / 锁定角色 / 设为默认 三大原生绑定开关；
 *    - 上传新头像创建（保留原生裁切框）、更换当前头像（保留原生裁切框）、新建文本人设、重命名、备注、自定义分组标签、复制人设（含头像克隆）、两步防误触删除；
 *    - 原生人设世界书绑定与打开、同步名字到本对话、设定注入位置/深度/角色设置；
 *    - 无缝融合本插件「单人设多版本 · 角色关联专属覆盖」切换与多版本管理面板。
 */

import {
  getNativePersonasSnapshot,
  selectNativePersona,
  writeActivePersonaDescription,
  createOrDuplicateNativePersona,
  toggleNativePersonaLock,
  renameNativePersona,
  updateNativePersonaDescriptor,
  deleteNativePersona,
  triggerNativeAvatarUploadNew,
  triggerNativeAvatarChange,
  triggerNativeSyncNameToChat,
  triggerNativePersonaLorebook,
  bumpAvatarThumbnailCache,
  getCurrentCharacterName,
  getCurrentChatCompositeKey,
  listAllCharacterNames,
  notify,
} from '../core/tavern-adapter.js';
import {
  getSettings,
  saveSettings,
  getPersonaMeta,
  setPersonaMeta,
  removePersonaMeta,
  getAllPersonaTags,
  normalizePersonaVariant,
  deepClone,
} from '../core/storage.js';
import {
  CHAT_OVERRIDE_FORCE_BASE,
  normalizePersonaKey,
  getUniversalBaseDescription,
  getChatVariantOverrideValue,
  setChatVariantOverride,
  resolvePersonaVariantState,
  updateUniversalBaseDescription,
  scheduleLivePersonaDescriptionSync,
  flushPendingPersonaEdits,
  upsertPersonaVariant,
  saveForCurrentCharacterVariant,
  togglePersonaVariantEnabled,
  deletePersonaVariant,
  promoteVariantToUniversalBase,
  syncPersonaVariantsWithContext,
} from './persona-variants.js';
import { buildInteractiveDiffBlocks } from '../weaver/diff-viewer.js';
import { escapeHtml } from '../tweaker/tweaker-ui.js';
import { applyAdaptiveThemeVars } from '../core/theme-sync.js';

const SMART_FILTER_SAME_USER = '__smart_same_user__';
const SMART_FILTER_HAS_VARIANT = '__smart_has_variant__';
const SMART_FILTER_LOCKED = '__smart_locked__';

const INLINE_CAM_SVG = `<svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2.5 5.2h2l1-1.5h5l1 1.5h2a1.3 1.3 0 0 1 1.3 1.3v5.5a1.3 1.3 0 0 1-1.3 1.3h-11a1.3 1.3 0 0 1-1.3-1.3V6.5a1.3 1.3 0 0 1 1.3-1.3Z"/><circle cx="8" cy="9" r="2.2"/></svg>`;

const INLINE_PENCIL_SVG = `<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.4 2.6a1.5 1.5 0 0 1 2.1 2.1L5.3 12.9 2.2 13.8l.9-3.1L11.4 2.6Z"/><path d="M9.9 4.1l2 2"/></svg>`;

let personaSearchTimer = null;
let varCharSearchTimer = null;

/**
 * 生成清爽无胶囊的单行副标（仅用于「列表」模式，用 · 分隔备注、专属版与绑定状态）
 */
function buildCleanListSubtitle(item) {
  const parts = [];
  const noteText = (item.meta.note || item.title || '').trim();
  if (noteText) {
    parts.push(noteText);
  }
  const vs = item.vState;
  if (item.isActive && vs.mode === 'variant' && vs.activeVariant) {
    parts.push(`专属生效: ${vs.activeVariant.name}`);
  } else if (vs.variants.length > 0) {
    parts.push(`专属版 ${vs.variants.length}`);
  }
  if (item.isBoundToCurrentChar) {
    parts.push('已锁当前角色');
  } else if (item.connectionsCount > 0) {
    parts.push(`绑 ${item.connectionsCount} 角色`);
  }
  if (parts.length === 0 && item.meta.tags.length > 0) {
    parts.push(item.meta.tags.slice(0, 2).join(' / '));
  }
  return parts.join(' · ') || '未设备注';
}

/**
 * 生成列表行右上角的极简状态短字（不挤占名字宽度）
 */
function buildCleanRightStatus(item) {
  const flags = [];
  if (item.isActive) flags.push('当前');
  if (item.isDefault) flags.push('默认');
  if (item.isChatLocked) flags.push('锁聊天');
  else if (item.isBoundToCurrentChar) flags.push('锁角色');
  else if (!item.isDefault && item.meta.pinned) flags.push('置顶');
  return flags.join(' · ');
}

/**
 * 生成「头像」模式名字下方的单行备注（仅显示用户填写的备注，无备注时留空，不拼接绑定/状态噪音）
 */
function buildAvatarTileBasicInfo(item) {
  return (item.meta.note || item.title || '').trim();
}

function filterPersonasList(enriched, effectiveTag, activeNameKey, rawQuery) {
  const q = (rawQuery || '').trim().toLowerCase();
  return enriched.filter((item) => {
    if (effectiveTag === SMART_FILTER_SAME_USER) {
      if ((item.name || '').trim().toLowerCase() !== activeNameKey) return false;
    } else if (effectiveTag === SMART_FILTER_HAS_VARIANT) {
      if (item.vState.variants.length === 0) return false;
    } else if (effectiveTag === SMART_FILTER_LOCKED) {
      if (!item.isDefault && !item.isChatLocked && item.connectionsCount === 0) return false;
    } else if (effectiveTag !== 'all') {
      if (!item.meta.tags.includes(effectiveTag)) return false;
    }

    if (!q) return true;
    const noteStr = (item.meta.note || item.title || '').toLowerCase();
    return (
      item.name.toLowerCase().includes(q) ||
      noteStr.includes(q) ||
      item.meta.tags.some((t) => t.toLowerCase().includes(q)) ||
      item.vState.variants.some(
        (v) =>
          v.name.toLowerCase().includes(q) ||
          v.boundCharacters.some((c) => c.toLowerCase().includes(q))
      )
    );
  });
}

function buildPersonasRosterHtml(filtered, totalSnapCount, viewMode) {
  if (filtered.length === 0) {
    return `
      <div class="phub-empty-box">
        ${
          totalSnapCount === 0
            ? '当前尚未创建独立头像人设，可点击上方「上传头像」或「+ 新建」创建，也可直接在右侧编辑当前人设与专属版本。'
            : '没有匹配当前筛选标签或搜索词的人设。'
        }
      </div>
    `;
  }
  if (viewMode === 'avatar') {
    return `
      <div class="phub-a-avatar-grid">
        ${filtered
          .map((p) => {
            const tileSub = buildAvatarTileBasicInfo(p);
            const fullTip = `${p.name} — ${buildCleanListSubtitle(p)}`;
            const bindBadgeHtml =
              p.connectionsCount > 0
                ? `<span class="phub-a-bind-corner ${p.isBoundToCurrentChar ? 'is-current-char' : ''} phub-num" title="${escapeHtml(
                    p.isBoundToCurrentChar
                      ? `已绑定当前角色（共绑定 ${p.connectionsCount} 个角色）`
                      : `已绑定 ${p.connectionsCount} 个角色`
                  )}">${p.connectionsCount}</span>`
                : '';
            return `
          <div class="phub-a-avatar-tile ${p.isActive ? 'is-active' : ''}" data-act="select-persona" data-id="${escapeHtml(p.avatarId)}" title="${escapeHtml(fullTip)}">
            <div class="phub-a-tile-img-wrap ${p.isDefault ? 'is-default' : ''}">
              <img class="phub-a-tile-img" src="${escapeHtml(p.thumbnailUrl)}" alt="${escapeHtml(p.name)}" loading="lazy" decoding="async" onerror="this.src='/img/user-default.png'" />
              ${bindBadgeHtml}
              <button type="button" class="phub-a-mobile-more is-tile" data-act="open-mobile-sheet" data-id="${escapeHtml(p.avatarId)}" aria-label="人设操作">⋯</button>
            </div>
            <div class="phub-a-tile-name">${escapeHtml(p.name)}</div>
            <div class="phub-a-tile-sub">${tileSub ? escapeHtml(tileSub) : ''}</div>
          </div>
        `;
          })
          .join('')}
      </div>
    `;
  }
  return `
    <div class="phub-a-list-grid">
      ${filtered
        .map((p) => {
          const rightStat = buildCleanRightStatus(p);
          const subLine = buildCleanListSubtitle(p);
          return `
            <div class="phub-a-list-card ${p.isActive ? 'is-active' : ''}" data-act="select-persona" data-id="${escapeHtml(p.avatarId)}">
              <img class="phub-a-list-ava ${p.isDefault ? 'is-default' : ''}" src="${escapeHtml(p.thumbnailUrl)}" alt="${escapeHtml(p.name)}" loading="lazy" decoding="async" onerror="this.src='/img/user-default.png'" />
              <div class="phub-a-list-info">
                <div class="phub-a-list-top">
                  <span class="phub-a-list-name">${escapeHtml(p.name)}</span>
                  ${rightStat ? `<span class="phub-a-list-stat">${escapeHtml(rightStat)}</span>` : ''}
                </div>
                <div class="phub-a-list-sub">${escapeHtml(subLine)}</div>
              </div>
              <button type="button" class="phub-a-mobile-more" data-act="open-mobile-sheet" data-id="${escapeHtml(p.avatarId)}" aria-label="更多操作">⋯</button>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

export function renderPersonasStudioTab(bodyEl, ctxHooks) {
  const { state } = ctxHooks;

  const curSettings = getSettings();
  const snap = getNativePersonasSnapshot();
  const allTags = getAllPersonaTags();
  const activeTag = curSettings.ui.activeTag || 'all';
  const viewMode = curSettings.ui.viewMode === 'avatar' ? 'avatar' : 'list';
  const mobileSub = state.mobilePersonasSub === 'current' ? 'current' : 'library';
  const ctxHint = {
    charName: getCurrentCharacterName(),
    chatCompositeKey: getCurrentChatCompositeKey(),
  };

  const enriched = snap.items.map((item) => {
    const meta = getPersonaMeta(item.avatarId);
    const vState = resolvePersonaVariantState(item.avatarId, snap, ctxHint);
    return { ...item, meta, vState };
  });

  enriched.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    if (a.meta.pinned !== b.meta.pinned) return a.meta.pinned ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  // 当前激活人设对象（兜底支持单默认 Persona 无列表模式）
  const activeItem =
    enriched.find((x) => x.isActive) ||
    enriched[0] || {
      avatarId: snap.activeAvatar || '',
      name: snap.activeName || 'User',
      title: '',
      description: snap.activeDescription || '',
      lorebook: '',
      position: 0,
      depth: 4,
      role: 0,
      isActive: true,
      isDefault: false,
      isChatLocked: false,
      isBoundToCurrentChar: false,
      connectionsCount: 0,
      thumbnailUrl: '/img/user-default.png',
      meta: getPersonaMeta(snap.activeAvatar || ''),
      vState: resolvePersonaVariantState(snap.activeAvatar || '', snap, ctxHint),
    };

  // 统计与当前激活人设完全同名的人设数量（>= 2 时提供「与当前同名」快捷筛选）
  const activeNameKey = (activeItem.name || '').trim().toLowerCase();
  const sameAsCurrentCount = activeNameKey
    ? enriched.filter((it) => (it.name || '').trim().toLowerCase() === activeNameKey).length
    : 0;
  const hasSameAsCurrentPersonas = sameAsCurrentCount >= 2;

  const hasAnyVariants = enriched.some((it) => it.vState.variants.length > 0);
  const hasAnyLocks = enriched.some(
    (it) => it.isDefault || it.isChatLocked || it.connectionsCount > 0
  );

  // 若选中的筛选标签当前不满足出现条件或已被删空，自动回退 all
  if (
    (activeTag === SMART_FILTER_SAME_USER && !hasSameAsCurrentPersonas) ||
    (activeTag === SMART_FILTER_HAS_VARIANT && !hasAnyVariants) ||
    (activeTag === SMART_FILTER_LOCKED && !hasAnyLocks) ||
    (activeTag !== 'all' &&
      activeTag !== SMART_FILTER_SAME_USER &&
      activeTag !== SMART_FILTER_HAS_VARIANT &&
      activeTag !== SMART_FILTER_LOCKED &&
      !allTags.includes(activeTag))
  ) {
    curSettings.ui.activeTag = 'all';
  }
  const effectiveTag = curSettings.ui.activeTag || 'all';

  const filtered = filterPersonasList(enriched, effectiveTag, activeNameKey, state.searchQuery);

  // ==================== 左栏：人设库（列表模式 ⇄ 纯头像模式） ====================
  const createFormHtml = state.creatingPersona
    ? `
      <div class="phub-a-inline-box">
        <div class="phub-between" style="margin-bottom:8px;">
          <strong style="font-size:0.88rem;">新建文本人设</strong>
          <button type="button" class="phub-btn phub-btn-xs" data-act="upload-new-avatar">
            <span class="fa-solid fa-image"></span> 改用上传头像创建
          </button>
        </div>
        <div class="phub-form-grid">
          <div class="phub-field-row">
            <div class="phub-field">
              <label>人设显示名称</label>
              <input type="text" class="phub-input" id="phub-new-persona-name" value="${escapeHtml(state.newPersonaName)}" placeholder="如：{{user}} 或 陈之遥" />
            </div>
            <div class="phub-field">
              <label>简短备注（可选，区分同名 {{user}}）</label>
              <input type="text" class="phub-input" id="phub-new-persona-note" value="${escapeHtml(state.newPersonaNote || '')}" placeholder="如：古风医女 / 豪门千金" />
            </div>
          </div>
          <div class="phub-field">
            <label>分组标签（可选，逗号分隔）</label>
            <input type="text" class="phub-input" id="phub-new-persona-tags" value="${escapeHtml(state.newPersonaTags || '')}" placeholder="如：现代, 常用" />
          </div>
          <div class="phub-field">
            <label>初始人设描述（可留空，稍后去 AI 生成页编写）</label>
            <textarea class="phub-textarea" id="phub-new-persona-desc" rows="4" placeholder="输入设定正文或留空...">${escapeHtml(state.newPersonaDesc)}</textarea>
          </div>
          <div class="phub-row-end">
            <button type="button" class="phub-btn phub-btn-xs" data-act="cancel-create-persona">取消</button>
            <button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-act="confirm-create-persona">创建并启用</button>
          </div>
        </div>
      </div>
    `
    : '';

  const rosterBodyHtml = buildPersonasRosterHtml(filtered, snap.items.length, viewMode);

  const filterTabDefs = [
    { key: 'all', html: `全部 <span class="phub-num">${snap.items.length}</span>` },
  ];
  if (hasSameAsCurrentPersonas) {
    filterTabDefs.push({
      key: SMART_FILTER_SAME_USER,
      html: '同名',
      tip: `仅显示与当前「${activeItem.name}」同名的人设（共 ${sameAsCurrentCount} 项）`,
    });
  }
  if (hasAnyVariants) {
    filterTabDefs.push({ key: SMART_FILTER_HAS_VARIANT, html: '含专属版' });
  }
  if (hasAnyLocks) {
    filterTabDefs.push({ key: SMART_FILTER_LOCKED, html: '已绑定' });
  }
  for (const tag of allTags) {
    filterTabDefs.push({ key: tag, html: escapeHtml(tag) });
  }

  const leftLibraryHtml = `
    <section class="phub-a-left" aria-label="人设库列表">
      <div class="phub-a-lib-toolbar">
        <div class="phub-search-wrap" style="min-width:126px;">
          <span class="fa-solid fa-magnifying-glass"></span>
          <input type="search" class="phub-input phub-search-input" id="phub-persona-search" value="${escapeHtml(state.searchQuery)}" placeholder="搜索名称、备注、标签..." />
        </div>
        <div class="phub-st-lib-acts" role="group" aria-label="视图与新建操作">
          <button type="button" class="phub-st-text-switch ${viewMode === 'list' ? 'is-active' : ''}" data-act="set-view" data-view="list" title="列表格式（头像+名字+单行备注）">列表</button>
          <span class="phub-vtick" aria-hidden="true"></span>
          <button type="button" class="phub-st-text-switch ${viewMode === 'avatar' ? 'is-active' : ''}" data-act="set-view" data-view="avatar" title="头像模式（头像+名字+底部单行备注基础信息）">头像</button>
          <span class="phub-vtick" aria-hidden="true"></span>
          <button type="button" class="phub-st-act-btn" data-act="upload-new-avatar" title="上传图片创建新人设（调用酒馆原生头像裁切框）">上传</button>
          <span class="phub-vtick" aria-hidden="true"></span>
          <button type="button" class="phub-st-act-btn is-accent" data-act="toggle-create-persona">+ 新建</button>
        </div>
      </div>

      <div class="phub-a-tagbar">
        <div class="phub-a-tagscroll">
          ${filterTabDefs
            .map(
              (f) =>
                `<button type="button" class="phub-a-tagbtn ${effectiveTag === f.key ? 'is-active' : ''}" data-tag="${escapeHtml(f.key)}"${f.tip ? ` title="${escapeHtml(f.tip)}"` : ''}>${f.html}</button>`
            )
            .join('<span class="phub-vtick" aria-hidden="true"></span>')}
        </div>
        <span class="phub-a-count phub-num">${filtered.length} 项</span>
      </div>

      ${createFormHtml}

      <div class="phub-a-roster-scroll">
        ${rosterBodyHtml}
      </div>
    </section>
  `;

  // ==================== 右栏：当前人设全功能主控台 ====================
  const actKey = normalizePersonaKey(activeItem.avatarId);
  const actMeta = activeItem.meta;
  const actVState = activeItem.vState;
  const curChar = actVState.charName || getCurrentCharacterName();
  const isVariantLive = actVState.mode === 'variant' && Boolean(actVState.activeVariant);
  const boundVariantForCurChar = curChar
    ? actVState.variants.find((v) => v.boundCharacters.includes(curChar)) || null
    : null;
  const effectiveNote = actMeta.note || activeItem.title || '';

  const isEditingName = state.renamingAvatarId === activeItem.avatarId;
  const isEditingNote = state.editingNoteAvatarId === activeItem.avatarId;
  const isEditingTags = state.editingTagsAvatarId === activeItem.avatarId;

  // 点击下方「标签」按钮展开的专属分组标签快编抽屉（备注已提升至名字正下方原地直填）
  const tagEditorHtml = isEditingTags
    ? `
        <div class="phub-st-tag-drawer">
          <div class="phub-st-tag-head">
            <span class="phub-st-tag-title">分组标签（逗号分隔，点已有标签快速开关）</span>
            <div class="phub-st-tag-acts">
              <button type="button" class="phub-st-act-btn" data-act="cancel-tags-edit">收起</button>
              <span class="phub-vtick" aria-hidden="true"></span>
              <button type="button" class="phub-st-act-btn is-accent" data-act="save-tags-edit">保存</button>
            </div>
          </div>
          ${
            allTags.length > 0
              ? `<div class="phub-a-quick-tags">
                  ${allTags
                    .map((t) => {
                      const currentDraftTags = (state.tagsDraftText || '')
                        .split(/[,，]/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      const on = currentDraftTags.includes(t);
                      return `<button type="button" class="phub-char-pick-chip ${on ? 'is-bound' : ''}" data-act="toggle-quick-tag" data-qtag="${escapeHtml(t)}">${on ? '✓ ' : '+ '}${escapeHtml(t)}</button>`;
                    })
                    .join('')}
                </div>`
              : ''
          }
          <input type="text" class="phub-input phub-st-tag-input" id="phub-inline-tags-input" value="${escapeHtml(state.tagsDraftText)}" placeholder="输入标签如：现代, 古风, 常用（回车直接保存）" />
        </div>
      `
    : '';

  // 两步防误触删除确认条
  const deleteConfirmHtml =
    state.confirmDeleteAvatarId === activeItem.avatarId
      ? `
        <div class="phub-a-inline-box is-danger">
          <div class="phub-between">
            <span style="font-size:0.83rem;">确认彻底删除人设「<strong>${escapeHtml(activeItem.name)}</strong>」及其头像文件吗？（不可恢复）</span>
            <div class="phub-toolbar-group">
              <button type="button" class="phub-btn phub-btn-xs" data-act="cancel-delete-persona">取消</button>
              <button type="button" class="phub-btn phub-btn-danger phub-btn-xs" data-act="confirm-delete-persona">确认彻底删除</button>
            </div>
          </div>
        </div>
      `
      : '';

  // 多版本管理折叠子面板（按需展开）
  const variantDrawerHtml =
    state.managingVariantsKey === actKey
      ? renderVariantManagerSubpanel(snap, actKey, ctxHooks)
      : '';

  // 原生进阶选项（人设世界书、同步名字到对话、设定注入位置/深度/角色）
  const positionLabels = {
    0: '提示词管理器 / 故事字符串',
    2: '作者注释上方',
    3: '作者注释下方',
    4: `聊天深度 @ ${activeItem.depth}`,
    9: '已禁用 (不注入)',
  };
  const posSummary = positionLabels[activeItem.position] || '提示词管理器';
  const advNativeHtml = state.showNativeAdvanced
    ? `
      <div class="phub-a-inline-box">
        <div class="phub-form-grid">
          <div class="phub-field-row" style="align-items:center;">
            <div class="phub-field">
              <label>绑定人设专属世界书 (Persona Lorebook)</label>
              <div class="phub-toolbar-group">
                <span class="phub-muted" style="font-size:0.82rem;">当前：<strong>${escapeHtml(activeItem.lorebook || '未绑定')}</strong></span>
                <button type="button" class="phub-btn phub-btn-xs" data-act="link-native-lorebook">选择/更换世界书</button>
                ${
                  activeItem.lorebook
                    ? `<button type="button" class="phub-btn phub-btn-xs" data-act="open-native-lorebook">打开该世界书</button>
                       <button type="button" class="phub-btn phub-btn-xs" data-act="unlink-native-lorebook">解绑</button>`
                    : ''
                }
              </div>
            </div>
            <div class="phub-toolbar-group">
              <button type="button" class="phub-btn phub-btn-xs" data-act="sync-name-chat" title="点击为所有消息设置用户名（将当前聊天中所有用户消息同步为此人设名称与头像）">
                <span class="fa-solid fa-arrows-rotate"></span> 为所有消息设置用户名
              </button>
            </div>
          </div>

          <div class="phub-field-row">
            <div class="phub-field">
              <label>人设描述注入位置</label>
              <select class="phub-select" id="phub-native-pos">
                <option value="0" ${activeItem.position === 0 ? 'selected' : ''}>在提示词管理器 / 故事字符串中 (默认)</option>
                <option value="2" ${activeItem.position === 2 ? 'selected' : ''}>作者注释 (Author's Note) 上方</option>
                <option value="3" ${activeItem.position === 3 ? 'selected' : ''}>作者注释 (Author's Note) 下方</option>
                <option value="4" ${activeItem.position === 4 ? 'selected' : ''}>插入聊天指定深度 (@ Depth)</option>
                <option value="9" ${activeItem.position === 9 ? 'selected' : ''}>禁用 (不注入此人设描述)</option>
              </select>
            </div>
            ${
              activeItem.position === 4
                ? `
                <div class="phub-field" style="max-width:110px;">
                  <label>深度 Depth</label>
                  <input type="number" min="0" max="9999" class="phub-input" id="phub-native-depth" value="${escapeHtml(activeItem.depth)}" />
                </div>
                <div class="phub-field" style="max-width:130px;">
                  <label>角色 Role</label>
                  <select class="phub-select" id="phub-native-role">
                    <option value="0" ${activeItem.role === 0 ? 'selected' : ''}>System</option>
                    <option value="1" ${activeItem.role === 1 ? 'selected' : ''}>User</option>
                    <option value="2" ${activeItem.role === 2 ? 'selected' : ''}>Assistant</option>
                  </select>
                </div>
              `
                : ''
            }
          </div>
        </div>
      </div>
    `
    : '';

  const shownEditorText = isVariantLive ? actVState.activeVariant.description : actVState.baseText;

  const shortForkLabel = curChar
    ? `+ 存${curChar.length > 7 ? `${curChar.slice(0, 6)}…` : curChar}专属`
    : '+ 存角色专属版';

  const rightConsoleHtml = `
    <section class="phub-a-right" aria-label="当前人设主控台">
      <div class="phub-a-console-card">
        <!-- 1. 细线信笺名片框（同源 25% 柔和微底 + 内部微虚线 + 短竖杠丨分隔） -->
        <div class="phub-st-card">
          <div class="phub-st-head">
            <div class="phub-a-ava-box ${activeItem.isDefault ? 'is-default' : ''}" data-act="change-current-avatar" title="点击更换当前人设头像（支持酒馆原生裁切）">
              <img class="phub-a-console-ava" src="${escapeHtml(activeItem.thumbnailUrl)}" alt="${escapeHtml(activeItem.name)}" decoding="async" onerror="this.src='/img/user-default.png'" />
              <span class="phub-ava-cam-dot" aria-hidden="true">${INLINE_CAM_SVG}</span>
            </div>

            <div class="phub-a-id-main">
              <!-- 名字前加小铅笔：点击直接原地修改名称 -->
              <div class="phub-a-id-namerow">
                ${
                  isEditingName
                    ? `<input type="text" class="phub-inline-name-input" id="phub-inline-rename-input" value="${escapeHtml(state.renameDraftText)}" placeholder="输入名称回车保存..." aria-label="编辑人设显示名称" />`
                    : `<button type="button" class="phub-inline-name-btn" data-act="start-inline-rename" title="点击直接原地重命名">
                        <span class="phub-name-pencil">${INLINE_PENCIL_SVG}</span>
                        <span class="phub-a-console-name">${escapeHtml(activeItem.name)}</span>
                      </button>`
                }
                <button type="button" class="phub-st-pin-btn ${actMeta.pinned ? 'is-on' : ''}" data-act="toggle-pin" data-id="${escapeHtml(activeItem.avatarId)}" title="${actMeta.pinned ? '取消置顶' : '置顶此人设'}">
                  ${actMeta.pinned ? '已置顶' : '置顶'}
                </button>
              </div>

              <!-- 名字正下方备注区：点击一下直接原地填写 -->
              ${
                isEditingNote
                  ? `<input type="text" class="phub-inline-note-input" id="phub-inline-note-input" value="${escapeHtml(state.noteDraftText)}" placeholder="填写简短备注（回车或点空白处自动保存）..." aria-label="编辑人设备注" />`
                  : `<button type="button" class="phub-inline-note-btn ${effectiveNote ? '' : 'is-empty'}" data-act="start-inline-note" title="点击直接填写或修改备注">
                      ${effectiveNote ? escapeHtml(effectiveNote) : '点击直接填写备注...'}
                    </button>`
              }

              <!-- 三大酒馆原生锁定 / 默认微开关（圆点 + 短竖杠丨，彻底告别巨大空框） -->
              <div class="phub-st-locks" role="group" aria-label="人设锁定与默认绑定">
                <button type="button" class="phub-dot-lock ${activeItem.isChatLocked ? 'is-locked' : ''}" data-act="toggle-lock" data-scope="chat" title="将此人设锁定到当前聊天存档（仅影响本对话）">
                  <span>${activeItem.isChatLocked ? '已锁聊天' : '锁聊天'}</span>
                </button>
                <span class="phub-vtick" aria-hidden="true"></span>
                <button type="button" class="phub-dot-lock ${activeItem.isBoundToCurrentChar ? 'is-locked' : ''}" data-act="toggle-lock" data-scope="character" title="将此人设绑定到当前角色卡（每次打开该角色自动切换为此人设）">
                  <span>${activeItem.isBoundToCurrentChar ? '已锁角色' : '锁角色'}${activeItem.connectionsCount > 1 ? ` (${activeItem.connectionsCount})` : ''}</span>
                </button>
                <span class="phub-vtick" aria-hidden="true"></span>
                <button type="button" class="phub-dot-lock ${activeItem.isDefault ? 'is-locked' : ''}" data-act="toggle-lock" data-scope="default" title="设为全局默认人设（新开无绑定角色聊天时默认使用）">
                  <span>${activeItem.isDefault ? '默认' : '设默认'}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- 内部微虚线定界 + 单行短竖杠辅助操作栏：同步 丨 标签 丨 复制 丨 润色 ... 删除 -->
          <div class="phub-st-strip">
            <button type="button" class="phub-st-act-btn" data-act="sync-name-chat" title="为当前对话所有用户消息同步此人设名称与头像">同步</button>
            <span class="phub-vtick" aria-hidden="true"></span>
            <button type="button" class="phub-st-act-btn ${isEditingTags ? 'is-open' : ''}" data-act="toggle-tag-editor" title="管理此人设的分组标签${actMeta.tags.length > 0 ? `：${escapeHtml(actMeta.tags.join(' / '))}` : ''}">
              标签${actMeta.tags.length > 0 ? `<span class="phub-tag-cnt phub-num">(${actMeta.tags.length})</span>` : ''}
            </button>
            <span class="phub-vtick" aria-hidden="true"></span>
            <button type="button" class="phub-st-act-btn" data-act="duplicate-persona" title="复制此人设（含原头像克隆）">复制</button>
            <span class="phub-vtick" aria-hidden="true"></span>
            <button type="button" class="phub-st-act-btn" data-act="send-current-to-weaver" title="送入 AI 生成与润色页">润色</button>
            <button type="button" class="phub-st-act-btn is-danger" data-act="ask-delete-persona" title="彻底删除此人设">删除</button>
          </div>
        </div>

        ${tagEditorHtml}
        ${deleteConfirmHtml}

        <!-- 2. 单人设多版本 · 角色关联专属覆盖极简短竖杠切换行 -->
        <div class="phub-st-verbar">
          <div class="phub-st-vertabs">
            <button type="button" class="phub-st-vertab ${!isVariantLive ? 'is-active' : ''}" data-act="switch-to-base-mode">
              通用原版
            </button>
            <span class="phub-vtick" aria-hidden="true"></span>
            ${
              isVariantLive
                ? `<button type="button" class="phub-st-vertab is-active" data-act="toggle-variant-drawer">
                    ${escapeHtml(actVState.activeVariant.name)}
                  </button>`
                : boundVariantForCurChar
                  ? `<button type="button" class="phub-st-vertab" data-act="enable-cur-char-variant" data-vid="${escapeHtml(boundVariantForCurChar.id)}">
                      启用：${escapeHtml(boundVariantForCurChar.name)}
                    </button>`
                  : `<button type="button" class="phub-st-vertab" data-act="quick-fork-cur-char" ${!curChar ? 'disabled title="请先进入一个角色卡"' : ''}>
                      ${escapeHtml(shortForkLabel)}
                    </button>`
            }
          </div>
          <button type="button" class="phub-st-verlink ${state.managingVariantsKey === actKey ? 'is-on' : ''}" data-act="toggle-variant-drawer">
            多版本${actVState.variants.length > 0 ? ` <span class="phub-num">(${actVState.variants.length})</span>` : ''} ›
          </button>
        </div>

        ${variantDrawerHtml}

        <!-- 3. 实时同步人设描述手稿编辑区（与上方名片框严格同源 RGB 颜色，浓度更清透约 15%） -->
        <div class="phub-a-editor-wrap">
          <div class="phub-st-edmeta">
            <span class="phub-st-edlabel">
              ${
                isVariantLive
                  ? `专属版「<strong style="color:var(--phub-accent-ink);">${escapeHtml(actVState.activeVariant.name)}</strong>」生效中`
                  : '通用原版手稿'
              }
            </span>
            <div class="phub-a-editor-tools">
              <span class="phub-num" id="phub-live-desc-stat">
                ${shownEditorText.length} 字${snap.activeTokenCount ? ` · ${snap.activeTokenCount} Tokens` : ''}
              </span>
              <span class="phub-vtick" aria-hidden="true"></span>
              <button type="button" class="phub-st-zoom-link" data-act="zoom-live-desc" title="打开大窗口沉浸放大编辑（实时自动同步保存）">
                ⤢ 放大
              </button>
            </div>
          </div>
          <textarea class="phub-textarea phub-a-desc-ta" id="phub-live-persona-desc" rows="10" placeholder="在此直接编写或粘贴人设设定（实时自动同步至酒馆，无需手动点保存）...">${escapeHtml(shownEditorText)}</textarea>
        </div>

        <!-- 4. 折叠式原生进阶设置（世界书 · 同步名字 · 注入位置与深度） -->
        <div class="phub-a-adv-bar">
          <button type="button" class="phub-a-adv-toggle" data-act="toggle-native-adv">
            <span class="phub-st-adv-txt">进阶 · 世界书 (${escapeHtml(activeItem.lorebook || '无')}) · ${escapeHtml(posSummary)}</span>
            <span class="fa-solid ${state.showNativeAdvanced ? 'fa-chevron-up' : 'fa-chevron-down'}"></span>
          </button>
          ${advNativeHtml}
        </div>
      </div>
    </section>
  `;

  // ==================== 360px 手机端底部半屏操作抽屉 (Bottom Sheet) ====================
  const sheetTarget = state.mobileSheetAvatarId
    ? enriched.find((x) => x.avatarId === state.mobileSheetAvatarId) || null
    : null;
  const mobileSheetHtml = sheetTarget
    ? `
      <div class="phub-m-sheet-mask" data-act="close-mobile-sheet">
        <div class="phub-m-sheet" data-stop-sheet="1">
          <div class="phub-m-sheet-handle"></div>
          <div class="phub-m-sheet-head">
            <img class="phub-a-list-ava ${sheetTarget.isDefault ? 'is-default' : ''}" src="${escapeHtml(sheetTarget.thumbnailUrl)}" alt="" decoding="async" onerror="this.src='/img/user-default.png'" />
            <div class="phub-a-list-info">
              <div class="phub-a-list-name">${escapeHtml(sheetTarget.name)}</div>
              <div class="phub-a-list-sub">${escapeHtml(buildCleanListSubtitle(sheetTarget))}</div>
            </div>
          </div>
          <div class="phub-m-sheet-grid">
            <button type="button" class="phub-m-sheet-btn is-primary" data-act="sheet-go-console" data-id="${escapeHtml(sheetTarget.avatarId)}">
              切换并去主控编辑
            </button>
            <button type="button" class="phub-m-sheet-btn" data-act="sheet-go-weaver" data-id="${escapeHtml(sheetTarget.avatarId)}">
              送入 AI 润色
            </button>
            <button type="button" class="phub-m-sheet-btn ${sheetTarget.isChatLocked ? 'is-on' : ''}" data-act="sheet-lock" data-scope="chat" data-id="${escapeHtml(sheetTarget.avatarId)}">
              ${sheetTarget.isChatLocked ? '解除聊天锁定' : '锁定当前聊天'}
            </button>
            <button type="button" class="phub-m-sheet-btn ${sheetTarget.isBoundToCurrentChar ? 'is-on' : ''}" data-act="sheet-lock" data-scope="character" data-id="${escapeHtml(sheetTarget.avatarId)}">
              ${sheetTarget.isBoundToCurrentChar ? '解除角色锁定' : '锁定当前角色'}
            </button>
            <button type="button" class="phub-m-sheet-btn ${sheetTarget.isDefault ? 'is-on' : ''}" data-act="sheet-lock" data-scope="default" data-id="${escapeHtml(sheetTarget.avatarId)}">
              ${sheetTarget.isDefault ? '取消全局默认' : '设为全局默认'}
            </button>
            <button type="button" class="phub-m-sheet-btn" data-act="sheet-sync-name" data-id="${escapeHtml(sheetTarget.avatarId)}">
              同步消息用户名
            </button>
            <button type="button" class="phub-m-sheet-btn" data-act="sheet-duplicate" data-id="${escapeHtml(sheetTarget.avatarId)}">
              复制此人设
            </button>
            <button type="button" class="phub-m-sheet-btn" data-act="sheet-variants" data-id="${escapeHtml(sheetTarget.avatarId)}">
              专属版本 (${sheetTarget.vState.variants.length})
            </button>
            <button type="button" class="phub-m-sheet-btn is-danger" data-act="sheet-delete" data-id="${escapeHtml(sheetTarget.avatarId)}" style="grid-column: 1 / -1;">
              删除人设
            </button>
          </div>
          <button type="button" class="phub-m-sheet-btn" style="width:100%;" data-act="close-mobile-sheet">关闭</button>
        </div>
      </div>
    `
    : '';

  bodyEl.innerHTML = `
    <div class="phub-a-studio" data-msub="${mobileSub}">
      ${leftLibraryHtml}
      ${rightConsoleHtml}
    </div>
    ${mobileSheetHtml}
  `;

  bindPersonasStudioEvents(bodyEl, activeItem, ctxHooks, {
    enriched,
    effectiveTag,
    activeNameKey,
    totalSnapCount: snap.items.length,
    viewMode,
  });
}

/**
 * 单人设多版本 · 角色关联专属覆盖管理子面板
 */
function renderVariantManagerSubpanel(snap, targetKey, ctxHooks) {
  const { state } = ctxHooks;
  const activeKey = normalizePersonaKey(snap.activeAvatar);
  const isTargetActive = targetKey === activeKey;
  const matchedItem = snap.items.find((x) => normalizePersonaKey(x.avatarId) === targetKey);
  const personaDisplayName = matchedItem?.name || snap.activeName || '当前人设';

  const vState = resolvePersonaVariantState(targetKey, snap);
  const chatCompositeKey = getCurrentChatCompositeKey();
  const curChatOverride = chatCompositeKey
    ? getChatVariantOverrideValue(targetKey, chatCompositeKey)
    : '';

  const chatOverrideBarHtml =
    isTargetActive && chatCompositeKey && vState.variants.length > 0
      ? `
        <div class="phub-field" style="margin-bottom:8px;">
          <label>本聊天（${escapeHtml(vState.charName || '当前对话')}）临时版本策略</label>
          <select class="phub-select" id="phub-chat-var-override">
            <option value="" ${curChatOverride === '' ? 'selected' : ''}>自动按角色关联匹配（默认）</option>
            <option value="${CHAT_OVERRIDE_FORCE_BASE}" ${curChatOverride === CHAT_OVERRIDE_FORCE_BASE ? 'selected' : ''}>在此聊天强制使用【默认通用原版】</option>
            ${vState.variants
              .map(
                (v) =>
                  `<option value="${escapeHtml(v.id)}" ${curChatOverride === v.id ? 'selected' : ''}>在此聊天临时指定：${escapeHtml(v.name)}</option>`
              )
              .join('')}
          </select>
        </div>
      `
      : '';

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
      <div class="phub-a-inline-box" style="border-color:var(--phub-accent);margin-bottom:8px;">
        <div class="phub-between" style="margin-bottom:6px;">
          <strong style="font-size:0.86rem;">
            ${draft.isNew ? '新建角色专属覆盖版' : `编辑专属版：${escapeHtml(draft.name)}`}
          </strong>
          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-var-enabled" ${draft.enabled !== false ? 'checked' : ''} />
            <span>启用</span>
          </label>
        </div>
        <div class="phub-form-grid">
          <div class="phub-field">
            <label>专属版本名称（聊天时仍保留「${escapeHtml(personaDisplayName)}」的原名字与头像）</label>
            <input type="text" class="phub-input" id="phub-var-name" value="${escapeHtml(draft.name)}" placeholder="如：梁既明 (2010) 专属版" />
          </div>

          <div class="phub-field">
            <label>勾选关联角色（可多选；切到未关联角色自动恢复通用原版）</label>
            <div class="phub-char-picker-box">
              <div class="phub-toolbar-group">
                <input type="search" class="phub-input" id="phub-var-char-search" style="flex:1;min-width:110px;padding:4px 8px;" value="${escapeHtml(state.variantCharSearch)}" placeholder="筛选角色名..." />
                <input type="text" class="phub-input" id="phub-var-manual-char" style="flex:1;min-width:110px;padding:4px 8px;" value="${escapeHtml(state.manualCharInput)}" placeholder="手动输入角色名..." />
                <button type="button" class="phub-btn phub-btn-xs" data-vact="add-manual-bound-char">添加</button>
              </div>
              <div class="phub-toolbar-group">
                ${
                  vState.charName
                    ? `<button type="button" class="phub-btn phub-btn-xs ${boundSet.has(vState.charName) ? 'phub-btn-active' : ''}" data-vact="bind-current-char">
                        ${boundSet.has(vState.charName) ? '✓ 已关联当前角色' : `+ 关联当前角色 (${escapeHtml(vState.charName)})`}
                      </button>`
                    : ''
                }
                ${
                  boundSet.size > 0
                    ? `<button type="button" class="phub-btn phub-btn-xs" data-vact="clear-bound-chars">清空 (${boundSet.size})</button>`
                    : ''
                }
              </div>
              ${
                visibleChars.length > 0
                  ? `<div class="phub-char-chips-scroll">
                      ${visibleChars
                        .map((cName) => {
                          const isBound = boundSet.has(cName);
                          return `<button type="button" class="phub-char-pick-chip ${isBound ? 'is-bound' : ''}" data-vact="toggle-bound-char" data-char="${escapeHtml(cName)}">
                            <span>${isBound ? '✓' : '+'} ${escapeHtml(cName)}</span>
                          </button>`;
                        })
                        .join('')}
                    </div>`
                  : ''
              }
            </div>
          </div>

          <label class="phub-checkbox-inline">
            <input type="checkbox" id="phub-var-skip-patches" ${draft.skipCharPatches !== false ? 'checked' : ''} />
            <span>启用时自动跳过旧的角色级微调补丁（保留聊天级补丁）</span>
          </label>

          <div class="phub-field">
            <div class="phub-between">
              <label>专属版完整人设正文</label>
              <div class="phub-toolbar-group">
                <button type="button" class="phub-btn phub-btn-xs" data-vact="fill-var-from-base">填入通用原版</button>
                ${
                  state.weaverOutput.trim()
                    ? `<button type="button" class="phub-btn phub-btn-xs" data-vact="fill-var-from-weaver">填入 AI 结果</button>`
                    : ''
                }
                <button type="button" class="phub-a-zoom-btn" data-vact="zoom-var-desc" title="放大编辑此专属版设定正文">
                  <span class="fa-solid fa-up-right-and-down-left-from-center"></span>
                  <span>放大</span>
                </button>
              </div>
            </div>
            <textarea class="phub-textarea" id="phub-var-desc" rows="7">${escapeHtml(draft.description)}</textarea>
          </div>

          <div class="phub-row-end">
            <button type="button" class="phub-btn phub-btn-xs" data-vact="cancel-variant-edit">取消</button>
            <button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-vact="save-variant-edit">保存专属版</button>
          </div>
        </div>
      </div>
    `;
  }

  const listHtml =
    vState.variants.length === 0
      ? `<div class="phub-muted" style="font-size:0.8rem;padding:6px 2px;">暂无专属覆盖版本，可点击右上角「+ 新建专属版」创建。</div>`
      : `<div class="phub-variant-list">
          ${vState.variants
            .map((v) => {
              const isLiveNow =
                isTargetActive && vState.mode === 'variant' && vState.activeVariant?.id === v.id;
              const askPromoteKey = `promote:${v.id}`;
              const askDelKey = `del:${v.id}`;
              const boundText =
                v.boundCharacters.length > 0
                  ? `关联：${v.boundCharacters.join('、')}`
                  : '尚未选择关联角色';

              return `
                <div class="phub-variant-card ${isLiveNow ? 'is-live' : ''} ${!v.enabled ? 'is-paused' : ''}">
                  <div class="phub-between" style="gap:6px;flex-wrap:wrap;">
                    <label class="phub-checkbox-inline" style="font-weight:700;">
                      <input type="checkbox" data-vact="toggle-variant-enabled" data-vid="${escapeHtml(v.id)}" ${v.enabled ? 'checked' : ''} />
                      <span>${escapeHtml(v.name)}</span>
                    </label>
                    <span class="phub-muted" style="font-size:0.76rem;">
                      ${isLiveNow ? '当前生效中' : !v.enabled ? '已暂停' : '待命'}
                    </span>
                  </div>
                  <div class="phub-muted" style="font-size:0.77rem;">${escapeHtml(boundText)}</div>
                  <div class="phub-toolbar-group" style="margin-top:2px;">
                    <button type="button" class="phub-btn phub-btn-xs" data-vact="edit-variant" data-vid="${escapeHtml(v.id)}">编辑 / 关联</button>
                    <button type="button" class="phub-btn phub-btn-xs" data-vact="diff-variant" data-vid="${escapeHtml(v.id)}">对比原版</button>
                    <button type="button" class="phub-btn phub-btn-xs" data-vact="refine-variant" data-vid="${escapeHtml(v.id)}">AI 润色</button>
                    ${
                      state.confirmVariantActionKey === askPromoteKey
                        ? `<button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-vact="confirm-promote-variant" data-vid="${escapeHtml(v.id)}">确认覆盖原版？</button>`
                        : `<button type="button" class="phub-btn phub-btn-xs" data-vact="ask-promote-variant" data-vid="${escapeHtml(v.id)}">设为原版</button>`
                    }
                    <button type="button" class="phub-btn phub-btn-xs" data-vact="fork-variant-persona" data-vid="${escapeHtml(v.id)}" title="将此专属版另存为一张全新的独立 User 人设">拆为独立人设</button>
                    ${
                      state.confirmVariantActionKey === askDelKey
                        ? `<button type="button" class="phub-btn phub-btn-danger phub-btn-xs" data-vact="confirm-del-variant" data-vid="${escapeHtml(v.id)}">确认删除</button>`
                        : `<button type="button" class="phub-btn phub-btn-xs phub-danger-hover" data-vact="ask-del-variant" data-vid="${escapeHtml(v.id)}">删除</button>`
                    }
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>`;

  return `
    <div class="phub-a-inline-box">
      <div class="phub-between" style="margin-bottom:8px;">
        <strong style="font-size:0.86rem;">多版本管理（${escapeHtml(personaDisplayName)}）</strong>
        <div class="phub-toolbar-group">
          <button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-vact="open-new-variant">+ 新建专属版</button>
          <button type="button" class="phub-btn phub-btn-xs" data-act="toggle-variant-drawer">收起</button>
        </div>
      </div>
      ${chatOverrideBarHtml}
      ${variantEditorHtml}
      ${listHtml}
    </div>
  `;
}

/**
 * 打开全视口沉浸式人设正文放大编辑器（直接挂载至 document.body，不受抽屉高度或 backdrop-filter 裁剪限制，实时双向同步）
 */
function openMaximizedDescriptionEditor({
  activeItem,
  subtitleHtml,
  initialValue,
  sourceTextarea,
  onInputSync,
  onSendToWeaver,
}) {
  if (typeof document === 'undefined') return;
  document.getElementById('phub-desc-zoom-overlay')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'phub-desc-zoom-overlay';
  overlay.className = 'phub-modal-overlay phub-desc-zoom-overlay';
  const uiCfg = getSettings().ui || {};
  overlay.dataset.perf = uiCfg.highPerfMode !== false ? '1' : '0';
  applyAdaptiveThemeVars(overlay, uiCfg);

  overlay.innerHTML = `
    <div class="phub-modal-dialog phub-desc-zoom-dialog" role="dialog" aria-modal="true" aria-label="放大编辑人设设定">
      <div class="phub-modal-header phub-desc-zoom-head">
        <div class="phub-desc-zoom-id">
          <img class="phub-a-list-ava ${activeItem.isDefault ? 'is-default' : ''}" src="${escapeHtml(activeItem.thumbnailUrl)}" alt="" decoding="async" onerror="this.src='/img/user-default.png'" />
          <div class="phub-desc-zoom-titles">
            <div class="phub-desc-zoom-name">${escapeHtml(activeItem.name)}</div>
            <div class="phub-desc-zoom-sub">${subtitleHtml}</div>
          </div>
        </div>
        <div class="phub-desc-zoom-actions">
          <span class="phub-muted phub-num" id="phub-zoom-char-stat">${initialValue.length} 字</span>
          ${
            onSendToWeaver
              ? `<button type="button" class="phub-btn phub-btn-xs" data-zact="to-weaver">
                  <span class="fa-solid fa-wand-magic-sparkles"></span> AI 润色
                </button>`
              : ''
          }
          <button type="button" class="phub-btn phub-btn-primary phub-btn-xs" data-zact="close">
            <span class="fa-solid fa-compress"></span> 完成收起
          </button>
        </div>
      </div>
      <div class="phub-desc-zoom-body">
        <textarea class="phub-textarea phub-desc-zoom-ta" id="phub-desc-zoom-ta" placeholder="在此编写完整人设设定（所有修改均实时自动同步保存）..."></textarea>
      </div>
    </div>
  `;

  // 防止点击遮罩冒泡触发酒馆抽屉收起，同时保护打字内容防误触
  overlay.addEventListener('mousedown', (ev) => ev.stopPropagation());
  overlay.addEventListener('click', (ev) => ev.stopPropagation());

  document.body.appendChild(overlay);

  const zoomTa = overlay.querySelector('#phub-desc-zoom-ta');
  const zoomStat = overlay.querySelector('#phub-zoom-char-stat');
  if (zoomTa) {
    zoomTa.value = initialValue;
    if (sourceTextarea) {
      try {
        zoomTa.setSelectionRange(
          sourceTextarea.selectionStart || 0,
          sourceTextarea.selectionEnd || 0
        );
      } catch {
        // ignore
      }
    }
    requestAnimationFrame(() => zoomTa.focus());

    zoomTa.addEventListener('input', () => {
      const val = zoomTa.value;
      if (zoomStat) zoomStat.textContent = `${val.length} 字`;
      onInputSync(val);
    });
  }

  const closeZoom = () => {
    flushPendingPersonaEdits();
    window.removeEventListener('keydown', onEscKey, true);
    overlay.remove();
    if (sourceTextarea && sourceTextarea.isConnected) {
      sourceTextarea.focus();
    }
  };

  const onEscKey = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeZoom();
    }
  };
  window.addEventListener('keydown', onEscKey, true);

  overlay.querySelector('[data-zact="close"]')?.addEventListener('click', closeZoom);
  overlay.querySelector('[data-zact="to-weaver"]')?.addEventListener('click', () => {
    const curVal = zoomTa ? zoomTa.value : initialValue;
    closeZoom();
    onSendToWeaver?.(curVal);
  });
}

function bindPersonasStudioEvents(bodyEl, activeItem, ctxHooks, rosterCtx) {
  const {
    state,
    persistWeaverDraftState,
    refreshWorldBooksAndEntries,
    fullRender,
  } = ctxHooks;
  const curSettings = getSettings();
  const actKey = normalizePersonaKey(activeItem.avatarId);

  const rerender = () => renderPersonasStudioTab(bodyEl, ctxHooks);

  const handleSelectPersonaById = async (id) => {
    if (!id) return;
    flushPendingPersonaEdits();
    if (id === activeItem.avatarId) {
      if (typeof window !== 'undefined' && window.innerWidth <= 760) {
        state.mobilePersonasSub = 'current';
        fullRender();
      }
      return;
    }
    state.renamingAvatarId = '';
    state.editingNoteAvatarId = '';
    state.editingTagsAvatarId = '';
    state.editingMetaAvatarId = '';
    state.confirmDeleteAvatarId = '';
    await selectNativePersona(id);
    setTimeout(() => {
      syncPersonaVariantsWithContext('persona-selected');
      fullRender();
    }, 70);
  };

  // 搜索输入：120ms 防抖 + 仅原地局部更新左侧列表容器（不销毁输入框，完美兼容中文拼音输入法零闪断）
  const searchIn = bodyEl.querySelector('#phub-persona-search');
  const updateRosterInPlace = () => {
    if (!rosterCtx || !bodyEl.isConnected) return;
    const nextFiltered = filterPersonasList(
      rosterCtx.enriched,
      rosterCtx.effectiveTag,
      rosterCtx.activeNameKey,
      state.searchQuery
    );
    const rosterScrollEl = bodyEl.querySelector('.phub-a-roster-scroll');
    const countEl = bodyEl.querySelector('.phub-a-count');
    if (countEl) {
      countEl.textContent = `${nextFiltered.length} 项`;
    }
    if (rosterScrollEl) {
      rosterScrollEl.innerHTML = buildPersonasRosterHtml(
        nextFiltered,
        rosterCtx.totalSnapCount,
        rosterCtx.viewMode
      );
      rosterScrollEl.querySelectorAll('[data-act="select-persona"]').forEach((card) => {
        card.addEventListener('click', () => {
          handleSelectPersonaById(card.getAttribute('data-id') || '');
        });
      });
      rosterScrollEl.querySelectorAll('[data-act="open-mobile-sheet"]').forEach((moreBtn) => {
        moreBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          state.mobileSheetAvatarId = moreBtn.getAttribute('data-id') || '';
          rerender();
        });
      });
    }
  };

  searchIn?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    clearTimeout(personaSearchTimer);
    personaSearchTimer = setTimeout(() => {
      updateRosterInPlace();
    }, 120);
  });

  // 实时同步当前人设正文编辑区（立即同步内存与原生值，220ms 防抖触发分词与持久化保存，失焦即刻落盘）
  const liveTa = bodyEl.querySelector('#phub-live-persona-desc');
  liveTa?.addEventListener('input', (e) => {
    const newText = e.target.value;
    const vState = activeItem.vState;
    scheduleLivePersonaDescriptionSync({
      description: newText,
      avatarId: activeItem.avatarId,
      mode: vState.mode,
      variantId: vState.activeVariant?.id || '',
    });

    const statEl = bodyEl.querySelector('#phub-live-desc-stat');
    if (statEl) {
      statEl.textContent = `${newText.length} 字`;
    }
  });
  liveTa?.addEventListener('blur', () => {
    flushPendingPersonaEdits();
  });

  // 新建表单草稿绑定
  bodyEl.querySelector('#phub-new-persona-name')?.addEventListener('input', (e) => {
    state.newPersonaName = e.target.value;
  });
  bodyEl.querySelector('#phub-new-persona-note')?.addEventListener('input', (e) => {
    state.newPersonaNote = e.target.value;
  });
  bodyEl.querySelector('#phub-new-persona-tags')?.addEventListener('input', (e) => {
    state.newPersonaTags = e.target.value;
  });
  bodyEl.querySelector('#phub-new-persona-desc')?.addEventListener('input', (e) => {
    state.newPersonaDesc = e.target.value;
  });

  // 原地重命名输入框（回车或失焦自动提交，Esc 取消）
  const renameIn = bodyEl.querySelector('#phub-inline-rename-input');
  if (renameIn) {
    let renameHandled = false;
    const finishRename = async (cancel = false) => {
      if (renameHandled) return;
      renameHandled = true;
      if (cancel) {
        state.renamingAvatarId = '';
        rerender();
        return;
      }
      const val = renameIn.value.trim();
      state.renamingAvatarId = '';
      if (!val || val === activeItem.name) {
        rerender();
        return;
      }
      try {
        await renameNativePersona(activeItem.avatarId, val);
        notify('success', `已重命名为「${val}」`);
        fullRender();
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
        rerender();
      }
    };

    renameIn.addEventListener('input', (e) => {
      state.renameDraftText = e.target.value;
    });
    renameIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finishRename(false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finishRename(true);
      }
    });
    renameIn.addEventListener('blur', () => {
      finishRename(false);
    });
  }

  // 原地备注输入框（点击名字下方备注直接编辑，回车或失焦自动保存，Esc 取消）
  const noteIn = bodyEl.querySelector('#phub-inline-note-input');
  if (noteIn) {
    let noteHandled = false;
    const prevNote = (activeItem.meta.note || activeItem.title || '').trim();
    const finishNote = (cancel = false) => {
      if (noteHandled) return;
      noteHandled = true;
      state.editingNoteAvatarId = '';
      if (cancel) {
        rerender();
        return;
      }
      const noteVal = noteIn.value.trim();
      if (noteVal === prevNote) {
        rerender();
        return;
      }
      setPersonaMeta(activeItem.avatarId, { note: noteVal });
      updateNativePersonaDescriptor(activeItem.avatarId, { title: noteVal });
      notify('success', noteVal ? '备注已保存' : '已清空备注');
      rerender();
    };

    noteIn.addEventListener('input', (e) => {
      state.noteDraftText = e.target.value;
    });
    noteIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finishNote(false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finishNote(true);
      }
    });
    noteIn.addEventListener('blur', () => {
      finishNote(false);
    });
  }

  // 标签抽屉输入框（支持回车快速保存）
  const tagsIn = bodyEl.querySelector('#phub-inline-tags-input');
  tagsIn?.addEventListener('input', (e) => {
    state.tagsDraftText = e.target.value;
  });
  tagsIn?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      bodyEl.querySelector('[data-act="save-tags-edit"]')?.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      state.editingTagsAvatarId = '';
      rerender();
    }
  });

  // 原生注入位置 / 深度 / 角色变更
  bodyEl.querySelector('#phub-native-pos')?.addEventListener('change', (e) => {
    updateNativePersonaDescriptor(activeItem.avatarId, { position: Number(e.target.value) });
    rerender();
  });
  bodyEl.querySelector('#phub-native-depth')?.addEventListener('change', (e) => {
    updateNativePersonaDescriptor(activeItem.avatarId, { depth: Number(e.target.value) });
    rerender();
  });
  bodyEl.querySelector('#phub-native-role')?.addEventListener('change', (e) => {
    updateNativePersonaDescriptor(activeItem.avatarId, { role: Number(e.target.value) });
    rerender();
  });

  // 专属版本表单草稿绑定
  bodyEl.querySelector('#phub-chat-var-override')?.addEventListener('change', (e) => {
    setChatVariantOverride(actKey, e.target.value);
    notify('success', '已更新当前聊天临时版本策略');
    rerender();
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
  const varCharSearchIn = bodyEl.querySelector('#phub-var-char-search');
  if (varCharSearchIn) {
    let isVarCharComposing = false;
    const runVarCharFilter = () => {
      clearTimeout(varCharSearchTimer);
      varCharSearchTimer = setTimeout(() => {
        if (!bodyEl.isConnected) return;
        rerender();
        const next = bodyEl.querySelector('#phub-var-char-search');
        if (next) {
          next.focus();
          next.setSelectionRange(state.variantCharSearch.length, state.variantCharSearch.length);
        }
      }, 140);
    };
    varCharSearchIn.addEventListener('compositionstart', () => {
      isVarCharComposing = true;
    });
    varCharSearchIn.addEventListener('compositionend', (e) => {
      isVarCharComposing = false;
      state.variantCharSearch = e.target.value;
      runVarCharFilter();
    });
    varCharSearchIn.addEventListener('input', (e) => {
      state.variantCharSearch = e.target.value;
      if (!isVarCharComposing) {
        runVarCharFilter();
      }
    });
  }

  bodyEl.querySelectorAll('[data-vact="toggle-variant-enabled"]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const vid = chk.getAttribute('data-vid') || '';
      if (!vid) return;
      const updated = togglePersonaVariantEnabled(actKey, vid, chk.checked);
      if (updated) {
        notify(
          'info',
          updated.enabled ? `已启用专属版「${updated.name}」` : `已暂停专属版「${updated.name}」`
        );
      }
      rerender();
    });
  });

  // 阻止手机半屏抽屉内部冒泡关闭
  bodyEl.querySelector('[data-stop-sheet="1"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
  });

  // 标签筛选点击
  bodyEl.querySelectorAll('[data-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      curSettings.ui.activeTag = btn.getAttribute('data-tag') || 'all';
      saveSettings('ui-tag-filter');
      rerender();
    });
  });

  // 多版本子面板专属操作 [data-vact]
  bodyEl.querySelectorAll('[data-vact]').forEach((el) => {
    const vact = el.getAttribute('data-vact');
    if (vact === 'toggle-variant-enabled') return;
    el.addEventListener('click', async () => {
      if (vact === 'open-new-variant') {
        const curSnap = getNativePersonasSnapshot();
        const curChar = getCurrentCharacterName();
        const baseText = getUniversalBaseDescription(actKey, curSnap);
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
        rerender();
      } else if (vact === 'edit-variant') {
        const vid = el.getAttribute('data-vid') || '';
        const found = getPersonaMeta(actKey).variants.find((v) => v.id === vid);
        if (found) {
          state.editingVariantDraft = { ...deepClone(found), isNew: false };
          state.variantCharSearch = '';
          state.manualCharInput = '';
          rerender();
        }
      } else if (vact === 'cancel-variant-edit') {
        state.editingVariantDraft = null;
        rerender();
      } else if (vact === 'toggle-bound-char') {
        if (!state.editingVariantDraft) return;
        const cName = (el.getAttribute('data-char') || '').trim();
        if (!cName) return;
        const set = new Set(state.editingVariantDraft.boundCharacters || []);
        if (set.has(cName)) set.delete(cName);
        else set.add(cName);
        state.editingVariantDraft.boundCharacters = [...set];
        rerender();
      } else if (vact === 'bind-current-char') {
        if (!state.editingVariantDraft) return;
        const curChar = getCurrentCharacterName();
        if (!curChar) return;
        const set = new Set(state.editingVariantDraft.boundCharacters || []);
        if (set.has(curChar)) set.delete(curChar);
        else set.add(curChar);
        state.editingVariantDraft.boundCharacters = [...set];
        rerender();
      } else if (vact === 'add-manual-bound-char') {
        if (!state.editingVariantDraft) return;
        const raw = (bodyEl.querySelector('#phub-var-manual-char')?.value || '').trim();
        if (!raw) {
          notify('warning', '请先输入要关联的角色名称');
          return;
        }
        const set = new Set(state.editingVariantDraft.boundCharacters || []);
        set.add(raw);
        state.editingVariantDraft.boundCharacters = [...set];
        state.manualCharInput = '';
        rerender();
      } else if (vact === 'clear-bound-chars') {
        if (!state.editingVariantDraft) return;
        state.editingVariantDraft.boundCharacters = [];
        rerender();
      } else if (vact === 'fill-var-from-base') {
        if (!state.editingVariantDraft) return;
        state.editingVariantDraft.description = getUniversalBaseDescription(actKey);
        rerender();
      } else if (vact === 'fill-var-from-weaver') {
        if (!state.editingVariantDraft) return;
        state.editingVariantDraft.description = state.weaverOutput;
        rerender();
      } else if (vact === 'zoom-var-desc') {
        if (!state.editingVariantDraft) return;
        const varTa = bodyEl.querySelector('#phub-var-desc');
        const initVal = varTa ? varTa.value : state.editingVariantDraft.description || '';
        openMaximizedDescriptionEditor({
          activeItem,
          subtitleHtml: `正在编辑专属版本草稿：<strong style="color:var(--phub-accent-ink);">${escapeHtml(state.editingVariantDraft.name || '未命名专属版')}</strong>（完成后请点保存专属版）`,
          initialValue: initVal,
          sourceTextarea: varTa,
          onInputSync: (nextVal) => {
            if (state.editingVariantDraft) {
              state.editingVariantDraft.description = nextVal;
            }
            if (varTa && varTa.isConnected) {
              varTa.value = nextVal;
            }
          },
        });
      } else if (vact === 'save-variant-edit') {
        if (!state.editingVariantDraft) return;
        const draft = state.editingVariantDraft;
        const nameVal = (bodyEl.querySelector('#phub-var-name')?.value || draft.name || '').trim();
        const descVal = bodyEl.querySelector('#phub-var-desc')?.value ?? draft.description ?? '';
        const enabledVal = bodyEl.querySelector('#phub-var-enabled')?.checked ?? true;
        const skipVal = bodyEl.querySelector('#phub-var-skip-patches')?.checked ?? true;
        if (!nameVal) {
          notify('warning', '请填写专属版本名称');
          return;
        }
        const saved = upsertPersonaVariant(actKey, {
          ...draft,
          name: nameVal,
          description: descVal,
          enabled: enabledVal,
          skipCharPatches: skipVal,
        });
        state.editingVariantDraft = null;
        notify('success', `已保存专属版本「${saved.name}」`);
        rerender();
      } else if (vact === 'diff-variant') {
        const vid = el.getAttribute('data-vid') || '';
        const found = getPersonaMeta(actKey).variants.find((v) => v.id === vid);
        if (found) {
          const baseText = getUniversalBaseDescription(actKey);
          state.tab = 'weaver';
          state.weaverMode = 'refine';
          state.weaverBaseForDiff = baseText;
          state.weaverOutput = found.description;
          state.diffBlocks = buildInteractiveDiffBlocks(baseText, found.description);
          state.diffLabel = `默认通用原版 vs 专属版「${found.name}」`;
          persistWeaverDraftState();
          saveSettings('diff-variant');
          refreshWorldBooksAndEntries();
          fullRender();
        }
      } else if (vact === 'refine-variant') {
        const vid = el.getAttribute('data-vid') || '';
        const found = getPersonaMeta(actKey).variants.find((v) => v.id === vid);
        if (found) {
          state.tab = 'weaver';
          state.weaverMode = 'refine';
          state.weaverBaseForDiff = found.description;
          persistWeaverDraftState();
          saveSettings('refine-variant');
          refreshWorldBooksAndEntries();
          fullRender();
        }
      } else if (vact === 'ask-promote-variant') {
        state.confirmVariantActionKey = `promote:${el.getAttribute('data-vid')}`;
        rerender();
      } else if (vact === 'confirm-promote-variant') {
        const vid = el.getAttribute('data-vid') || '';
        if (promoteVariantToUniversalBase(actKey, vid)) {
          notify('success', '已将该专属版提升设为新的默认通用原版');
        }
        state.confirmVariantActionKey = '';
        rerender();
      } else if (vact === 'fork-variant-persona') {
        const vid = el.getAttribute('data-vid') || '';
        const found = getPersonaMeta(actKey).variants.find((v) => v.id === vid);
        if (found) {
          try {
            const newName = `${activeItem.name} - ${found.name}`;
            const newId = await createOrDuplicateNativePersona(newName, found.description, {
              sourceAvatarId: activeItem.avatarId,
            });
            notify('success', `已拆分为新的独立人设「${newName}」`);
            if (newId) {
              fullRender();
            } else {
              rerender();
            }
          } catch (err) {
            notify('error', err instanceof Error ? err.message : String(err));
          }
        }
      } else if (vact === 'ask-del-variant') {
        state.confirmVariantActionKey = `del:${el.getAttribute('data-vid')}`;
        rerender();
      } else if (vact === 'confirm-del-variant') {
        const vid = el.getAttribute('data-vid') || '';
        deletePersonaVariant(actKey, vid);
        state.confirmVariantActionKey = '';
        notify('info', '已删除该专属版本（通用原版完好保留）');
        rerender();
      }
    });
  });

  // 主工作台操作 [data-act]
  bodyEl.querySelectorAll('[data-act]').forEach((el) => {
    const act = el.getAttribute('data-act');
    el.addEventListener('click', async (e) => {
      if (act === 'open-mobile-sheet') {
        e.stopPropagation();
        state.mobileSheetAvatarId = el.getAttribute('data-id') || '';
        rerender();
        return;
      }

      if (act === 'close-mobile-sheet') {
        state.mobileSheetAvatarId = '';
        rerender();
        return;
      }

      if (act === 'set-view') {
        curSettings.ui.viewMode = el.getAttribute('data-view') === 'avatar' ? 'avatar' : 'list';
        saveSettings('ui-view-mode');
        rerender();
        return;
      }

      if (act === 'select-persona') {
        await handleSelectPersonaById(el.getAttribute('data-id') || '');
        return;
      }

      if (act === 'upload-new-avatar') {
        if (!triggerNativeAvatarUploadNew()) {
          notify('warning', '未找到酒馆原生头像上传控件，请使用右侧「+ 新建」创建');
        }
        return;
      }

      if (act === 'toggle-create-persona') {
        state.creatingPersona = !state.creatingPersona;
        if (state.creatingPersona) {
          state.newPersonaName = '';
          state.newPersonaNote = '';
          state.newPersonaTags = '';
          state.newPersonaDesc = '';
        }
        rerender();
        return;
      }

      if (act === 'cancel-create-persona') {
        state.creatingPersona = false;
        rerender();
        return;
      }

      if (act === 'confirm-create-persona') {
        const name = (bodyEl.querySelector('#phub-new-persona-name')?.value || '').trim();
        const note = (bodyEl.querySelector('#phub-new-persona-note')?.value || '').trim();
        const tagsRaw = bodyEl.querySelector('#phub-new-persona-tags')?.value || '';
        const desc = bodyEl.querySelector('#phub-new-persona-desc')?.value || '';
        if (!name) {
          notify('warning', '请填写人设名称');
          return;
        }
        try {
          const newId = await createOrDuplicateNativePersona(name, desc, { title: note });
          const tags = tagsRaw
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (note || tags.length > 0) {
            setPersonaMeta(newId, { note, tags });
          }
          await selectNativePersona(newId);
          state.creatingPersona = false;
          state.mobilePersonasSub = 'current';
          notify('success', `已创建并启用人设「${name}」`);
          setTimeout(() => fullRender(), 80);
        } catch (err) {
          notify('error', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (act === 'change-current-avatar') {
        const ok = triggerNativeAvatarChange(activeItem.avatarId);
        if (!ok) {
          notify('warning', '当前环境未检测到可用人设头像，请先创建或选择人设');
        }
        return;
      }

      if (act === 'toggle-pin') {
        const id = el.getAttribute('data-id') || activeItem.avatarId;
        const cur = getPersonaMeta(id);
        setPersonaMeta(id, { pinned: !cur.pinned });
        rerender();
        return;
      }

      if (act === 'start-inline-rename' || act === 'open-rename') {
        state.renamingAvatarId = activeItem.avatarId;
        state.renameDraftText = activeItem.name;
        state.editingNoteAvatarId = '';
        rerender();
        const inputEl = bodyEl.querySelector('#phub-inline-rename-input');
        if (inputEl) {
          inputEl.focus();
          inputEl.select();
        }
        return;
      }

      if (act === 'start-inline-note') {
        state.editingNoteAvatarId = activeItem.avatarId;
        state.noteDraftText = activeItem.meta.note || activeItem.title || '';
        state.renamingAvatarId = '';
        rerender();
        const inputEl = bodyEl.querySelector('#phub-inline-note-input');
        if (inputEl) {
          inputEl.focus();
          inputEl.select();
        }
        return;
      }

      if (act === 'toggle-tag-editor' || act === 'open-meta-edit') {
        if (state.editingTagsAvatarId === activeItem.avatarId) {
          state.editingTagsAvatarId = '';
        } else {
          state.editingTagsAvatarId = activeItem.avatarId;
          state.tagsDraftText = activeItem.meta.tags.join(', ');
        }
        rerender();
        if (state.editingTagsAvatarId === activeItem.avatarId) {
          bodyEl.querySelector('#phub-inline-tags-input')?.focus();
        }
        return;
      }

      if (act === 'toggle-quick-tag') {
        const qtag = (el.getAttribute('data-qtag') || '').trim();
        if (!qtag) return;
        const currentInput =
          bodyEl.querySelector('#phub-inline-tags-input')?.value ?? state.tagsDraftText ?? '';
        const list = currentInput
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean);
        const set = new Set(list);
        if (set.has(qtag)) set.delete(qtag);
        else set.add(qtag);
        state.tagsDraftText = [...set].join(', ');
        rerender();
        return;
      }

      if (act === 'cancel-tags-edit' || act === 'cancel-meta-edit') {
        state.editingTagsAvatarId = '';
        rerender();
        return;
      }

      if (act === 'save-tags-edit' || act === 'save-meta-edit') {
        const tagsVal =
          bodyEl.querySelector('#phub-inline-tags-input')?.value ?? state.tagsDraftText ?? '';
        const tags = tagsVal
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean);
        setPersonaMeta(activeItem.avatarId, { tags });
        state.editingTagsAvatarId = '';
        notify('success', '分组标签已保存');
        rerender();
        return;
      }

      if (act === 'duplicate-persona') {
        try {
          const baseText = getUniversalBaseDescription(actKey, getNativePersonasSnapshot());
          const copyName = `${activeItem.name} (副本)`;
          const noteVal = activeItem.meta.note || activeItem.title || '';
          const newId = await createOrDuplicateNativePersona(copyName, baseText, {
            sourceAvatarId: activeItem.avatarId,
            title: noteVal,
            lorebook: activeItem.lorebook,
          });
          setPersonaMeta(newId, {
            note: noteVal,
            tags: [...activeItem.meta.tags],
          });
          await selectNativePersona(newId);
          notify('success', `已复制人设「${copyName}」`);
          setTimeout(() => fullRender(), 80);
        } catch (err) {
          notify('error', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (act === 'zoom-live-desc') {
        const srcTa = bodyEl.querySelector('#phub-live-persona-desc');
        const snapNow = getNativePersonasSnapshot();
        const vsNow = resolvePersonaVariantState(activeItem.avatarId, snapNow);
        const isVarNow = vsNow.mode === 'variant' && Boolean(vsNow.activeVariant);
        const curVal =
          srcTa?.value ??
          (isVarNow ? vsNow.activeVariant.description : vsNow.baseText) ??
          '';
        const subHtml = isVarNow
          ? `正在放大编辑：<strong style="color:var(--phub-accent-ink);">专属版「${escapeHtml(vsNow.activeVariant.name)}」</strong>（实时同步 · 切至其他角色自动恢复原版）`
          : `正在放大编辑：<strong>默认通用原版设定</strong>（实时自动同步至酒馆）`;

        openMaximizedDescriptionEditor({
          activeItem,
          subtitleHtml: subHtml,
          initialValue: curVal,
          sourceTextarea: srcTa,
          onInputSync: (newText) => {
            scheduleLivePersonaDescriptionSync({
              description: newText,
              avatarId: activeItem.avatarId,
              mode: vsNow.mode,
              variantId: vsNow.activeVariant?.id || '',
            });
            if (srcTa && srcTa.isConnected) {
              srcTa.value = newText;
            }
            const statEl = bodyEl.querySelector('#phub-live-desc-stat');
            if (statEl) statEl.textContent = `${newText.length} 字`;
          },
          onSendToWeaver: (latestVal) => {
            flushPendingPersonaEdits();
            state.tab = 'weaver';
            state.weaverMode = 'refine';
            state.weaverBaseForDiff = latestVal;
            persistWeaverDraftState();
            saveSettings('send-console-to-weaver');
            refreshWorldBooksAndEntries();
            fullRender();
          },
        });
        return;
      }

      if (act === 'send-current-to-weaver') {
        flushPendingPersonaEdits();
        const currentText =
          bodyEl.querySelector('#phub-live-persona-desc')?.value ??
          activeItem.vState.effectiveText ??
          '';
        state.tab = 'weaver';
        state.weaverMode = 'refine';
        state.weaverBaseForDiff = currentText;
        persistWeaverDraftState();
        saveSettings('send-console-to-weaver');
        refreshWorldBooksAndEntries();
        fullRender();
        return;
      }

      if (act === 'ask-delete-persona') {
        state.confirmDeleteAvatarId =
          state.confirmDeleteAvatarId === activeItem.avatarId ? '' : activeItem.avatarId;
        rerender();
        return;
      }

      if (act === 'cancel-delete-persona') {
        state.confirmDeleteAvatarId = '';
        rerender();
        return;
      }

      if (act === 'confirm-delete-persona') {
        const targetId = activeItem.avatarId;
        const targetName = activeItem.name;
        try {
          await deleteNativePersona(targetId);
          removePersonaMeta(targetId);
          state.confirmDeleteAvatarId = '';
          if (state.managingVariantsKey === normalizePersonaKey(targetId)) {
            state.managingVariantsKey = '';
          }
          notify('success', `已彻底删除人设「${targetName}」`);
          setTimeout(() => {
            syncPersonaVariantsWithContext('persona-deleted');
            fullRender();
          }, 80);
        } catch (err) {
          notify('error', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (act === 'toggle-lock') {
        const scope = el.getAttribute('data-scope') || 'chat';
        try {
          const res = await toggleNativePersonaLock(scope, activeItem.avatarId);
          const labels = {
            chat: res.locked ? '已锁定到当前聊天' : '已解除当前聊天锁定',
            character: res.locked ? '已绑定到当前角色卡' : '已解除当前角色卡绑定',
            default: res.locked ? '已设为全局默认人设' : '已取消全局默认人设',
          };
          notify('success', labels[scope] || '绑定状态已更新');
          setTimeout(() => fullRender(), 80);
        } catch (err) {
          notify('warning', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (act === 'switch-to-base-mode') {
        const vState = activeItem.vState;
        if (vState.mode !== 'variant') return;
        if (vState.reason === 'chat-pinned') {
          setChatVariantOverride(actKey, CHAT_OVERRIDE_FORCE_BASE);
        } else if (vState.activeVariant) {
          togglePersonaVariantEnabled(actKey, vState.activeVariant.id, false);
        }
        notify('info', '已切回默认通用原版');
        fullRender();
        return;
      }

      if (act === 'enable-cur-char-variant') {
        const vid = el.getAttribute('data-vid') || '';
        if (vid) {
          togglePersonaVariantEnabled(actKey, vid, true);
          if (getChatVariantOverrideValue(actKey) === CHAT_OVERRIDE_FORCE_BASE) {
            setChatVariantOverride(actKey, '');
          }
          notify('success', '已启用当前角色专属覆盖版本');
          fullRender();
        }
        return;
      }

      if (act === 'quick-fork-cur-char') {
        const curText =
          bodyEl.querySelector('#phub-live-persona-desc')?.value ?? activeItem.vState.baseText;
        try {
          const res = saveForCurrentCharacterVariant({
            description: curText,
            avatarId: activeItem.avatarId,
          });
          notify(
            'success',
            `已创建并启用「${res.variant.name}」：现在修改设定仅对该角色生效，切到其他角色自动恢复原版`
          );
          fullRender();
        } catch (err) {
          notify('warning', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (act === 'toggle-variant-drawer') {
        state.managingVariantsKey = state.managingVariantsKey === actKey ? '' : actKey;
        state.editingVariantDraft = null;
        state.confirmVariantActionKey = '';
        rerender();
        return;
      }

      if (act === 'toggle-native-adv') {
        state.showNativeAdvanced = !state.showNativeAdvanced;
        rerender();
        return;
      }

      if (act === 'link-native-lorebook') {
        const ok = await triggerNativePersonaLorebook(activeItem.avatarId, true);
        if (!ok) notify('warning', '未检测到酒馆原生人设世界书选择器');
        return;
      }

      if (act === 'open-native-lorebook') {
        await triggerNativePersonaLorebook(activeItem.avatarId, false);
        return;
      }

      if (act === 'unlink-native-lorebook') {
        updateNativePersonaDescriptor(activeItem.avatarId, { lorebook: '' });
        notify('info', '已解绑该人设的专属世界书');
        rerender();
        return;
      }

      if (act === 'sync-name-chat') {
        const ok = await triggerNativeSyncNameToChat(activeItem.avatarId);
        if (!ok) notify('warning', '未检测到酒馆原生同步名字按钮');
        return;
      }

      // 360px 手机端底部半屏操作抽屉快捷动作
      if (act === 'sheet-go-console') {
        const id = el.getAttribute('data-id') || '';
        state.mobileSheetAvatarId = '';
        state.mobilePersonasSub = 'current';
        if (id && id !== activeItem.avatarId) {
          await selectNativePersona(id);
        }
        setTimeout(() => fullRender(), 70);
        return;
      }

      if (act === 'sheet-go-weaver') {
        const id = el.getAttribute('data-id') || '';
        state.mobileSheetAvatarId = '';
        if (id && id !== activeItem.avatarId) {
          await selectNativePersona(id);
        }
        setTimeout(() => {
          const snapNow = getNativePersonasSnapshot();
          state.tab = 'weaver';
          state.weaverMode = 'refine';
          state.weaverBaseForDiff = snapNow.activeDescription || '';
          persistWeaverDraftState();
          saveSettings('sheet-go-weaver');
          refreshWorldBooksAndEntries();
          fullRender();
        }, 70);
        return;
      }

      if (act === 'sheet-lock') {
        const id = el.getAttribute('data-id') || '';
        const scope = el.getAttribute('data-scope') || 'chat';
        state.mobileSheetAvatarId = '';
        try {
          const res = await toggleNativePersonaLock(scope, id);
          notify('success', res.locked ? '已开启锁定/绑定' : '已解除锁定/绑定');
          setTimeout(() => fullRender(), 80);
        } catch (err) {
          notify('warning', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (act === 'sheet-sync-name') {
        const id = el.getAttribute('data-id') || '';
        state.mobileSheetAvatarId = '';
        rerender();
        const ok = await triggerNativeSyncNameToChat(id);
        if (!ok) notify('warning', '当前环境未检测到可同步的对话或酒馆同步用户名按钮');
        return;
      }

      if (act === 'sheet-duplicate') {
        const id = el.getAttribute('data-id') || '';
        state.mobileSheetAvatarId = '';
        const snapNow = getNativePersonasSnapshot();
        const item = snapNow.items.find((x) => x.avatarId === id);
        if (!item) return;
        const meta = getPersonaMeta(id);
        const baseText = getUniversalBaseDescription(id, snapNow);
        try {
          const copyName = `${item.name} (副本)`;
          const newId = await createOrDuplicateNativePersona(copyName, baseText, {
            sourceAvatarId: id,
            title: meta.note || item.title || '',
            lorebook: item.lorebook,
          });
          setPersonaMeta(newId, { note: meta.note || item.title || '', tags: [...meta.tags] });
          await selectNativePersona(newId);
          notify('success', `已复制人设「${copyName}」`);
          setTimeout(() => fullRender(), 80);
        } catch (err) {
          notify('error', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (act === 'sheet-variants') {
        const id = el.getAttribute('data-id') || '';
        state.mobileSheetAvatarId = '';
        state.mobilePersonasSub = 'current';
        if (id && id !== activeItem.avatarId) {
          await selectNativePersona(id);
        }
        state.managingVariantsKey = normalizePersonaKey(id);
        setTimeout(() => fullRender(), 70);
        return;
      }

      if (act === 'sheet-delete') {
        const id = el.getAttribute('data-id') || '';
        state.mobileSheetAvatarId = '';
        state.mobilePersonasSub = 'current';
        if (id && id !== activeItem.avatarId) {
          await selectNativePersona(id);
        }
        state.confirmDeleteAvatarId = id;
        setTimeout(() => fullRender(), 70);
      }
    });
  });
}
