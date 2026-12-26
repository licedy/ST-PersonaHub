/**
 * 原生 User Persona 面板 UI 增强与快捷入口挂载
 * 1. 在「用户设定描述」标题文字正前方注入「人设润色」一键直达按钮
 * 2. 在 #persona_description 正上方挂载「当前角色专属覆盖版 / 默认通用原版」实时状态胶囊条（支持 0 刷新一键暂停回原版、启用覆盖、存为当前角色专属版）
 * 3. 在原生 #user_avatar_block 上方注入轻量搜索、标签筛选、紧凑/卡片视图切换与工作台入口栏
 * 4. 在聊天输入框左侧扩展魔棒菜单 (#extensionsMenu) 与扩展设置面板 (#extensions_settings) 注入快捷入口
 */

import {
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
  PHUB_STATE_CHANGED_EVENT,
} from '../constants.js';
import {
  getSettings,
  getPersonaMeta,
  getAllPersonaTags,
} from '../core/storage.js';
import {
  getCurrentCharacterName,
  getNativePersonasSnapshot,
  notify,
} from '../core/tavern-adapter.js';
import {
  openPersonaHubModal,
  isAnyBackgroundTaskRunning,
} from './manager-modal.js';
import {
  resolvePersonaVariantState,
  togglePersonaVariantEnabled,
  setChatVariantOverride,
  saveForCurrentCharacterVariant,
  CHAT_OVERRIDE_FORCE_BASE,
} from './persona-variants.js';
import { mountNativeInlineTweakerDrawer, escapeHtml } from '../tweaker/tweaker-ui.js';

let nativeFilterTag = 'all';
let nativeSearchText = '';
let nativeCompactMode = false;
let panelObserverBound = false;
let remountTimer = null;

function applyNativeAvatarFilter() {
  if (typeof document === 'undefined') return;
  const avatarBlock = document.getElementById('user_avatar_block');
  if (!avatarBlock) return;

  avatarBlock.classList.toggle('phub-native-compact', nativeCompactMode);

  const curChar = getCurrentCharacterName();
  const q = nativeSearchText.trim().toLowerCase();
  const cards = avatarBlock.querySelectorAll('.avatar-container');
  cards.forEach((card) => {
    const avatarId = card.getAttribute('data-avatar-id') || '';
    const meta = getPersonaMeta(avatarId);
    const textContent = (card.textContent || '').toLowerCase();
    const variantsCount = Array.isArray(meta.variants) ? meta.variants.length : 0;
    const hasActiveCharBound =
      curChar &&
      variantsCount > 0 &&
      meta.variants.some((v) => v.enabled && v.boundCharacters.includes(curChar));

    let tagHolder = card.querySelector('.phub-native-card-tags');
    if (meta.tags.length > 0 || meta.pinned || variantsCount > 0) {
      if (!tagHolder) {
        tagHolder = document.createElement('div');
        tagHolder.className = 'phub-native-card-tags';
        card.appendChild(tagHolder);
      }
      const pinHtml = meta.pinned
        ? '<span class="phub-mini-badge phub-badge-pin">置顶</span>'
        : '';
      const varHtml = hasActiveCharBound
        ? '<span class="phub-mini-badge phub-badge-variant-on">当前角色专属</span>'
        : variantsCount > 0
          ? `<span class="phub-mini-badge">专属版 ${variantsCount}</span>`
          : '';
      const tagsHtml = meta.tags
        .slice(0, 3)
        .map((t) => `<span class="phub-tag-chip">${escapeHtml(t)}</span>`)
        .join('');
      tagHolder.innerHTML = `${pinHtml}${varHtml}${tagsHtml}`;
    } else if (tagHolder) {
      tagHolder.remove();
    }

    const tagMatch = nativeFilterTag === 'all' || meta.tags.includes(nativeFilterTag);
    const searchMatch =
      !q ||
      textContent.includes(q) ||
      avatarId.toLowerCase().includes(q) ||
      meta.note.toLowerCase().includes(q) ||
      meta.tags.some((t) => t.toLowerCase().includes(q));

    card.style.display = tagMatch && searchMatch ? '' : 'none';
  });
}

/**
 * 在原生「用户设定描述 / Persona Description」文字正前方插入「人设润色」快捷入口
 */
export function mountPersonaDescriptionRefineShortcut() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('phub-quick-refine-entry')) return;

  const descTextarea = document.getElementById('persona_description');
  const hostRoot =
    document.getElementById('PersonaManagement') ||
    document.getElementById('user_settings_block') ||
    descTextarea?.parentElement;
  if (!hostRoot && !descTextarea) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'phub-quick-refine-entry';
  btn.className = 'menu_button phub-quick-refine-btn';
  btn.title = '一键打开 AI 人设深度润色与对比';
  const syncQuickBtnLabel = () => {
    const running = isAnyBackgroundTaskRunning();
    btn.innerHTML = `<span class="fa-solid ${running ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></span><span>${running ? '后台生成中' : '人设润色'}</span>`;
  };
  syncQuickBtnLabel();
  window.addEventListener(PHUB_STATE_CHANGED_EVENT, (ev) => {
    if (ev?.detail?.reason === 'bg-task-status') syncQuickBtnLabel();
  });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openPersonaHubModal('weaver', 'refine');
  });

  // 1. 优先在 #persona_description 附近精确查找包含「用户设定描述」或「Persona Description」的文本节点
  const searchScope = descTextarea?.parentElement || hostRoot;
  if (searchScope) {
    const walker = document.createTreeWalker(searchScope, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const val = (node.nodeValue || '').trim();
      if (val.includes('用户设定描述') || val === 'Persona Description') {
        const parentEl = node.parentElement;
        if (
          parentEl &&
          (parentEl.tagName === 'SPAN' ||
            parentEl.tagName === 'LABEL' ||
            parentEl.tagName === 'B' ||
            parentEl.tagName === 'STRONG')
        ) {
          parentEl.insertAdjacentElement('beforebegin', btn);
        } else if (node.parentNode) {
          node.parentNode.insertBefore(btn, node);
        }
        return;
      }
    }
  }

  // 2. 查找标准 data-i18n 或 label[for="persona_description"]
  const i18nEl =
    hostRoot?.querySelector(
      '[data-i18n="Persona Description"], label[for="persona_description"]'
    ) || null;
  if (i18nEl) {
    if (i18nEl.tagName === 'SPAN') {
      i18nEl.insertAdjacentElement('beforebegin', btn);
    } else {
      i18nEl.insertBefore(btn, i18nEl.firstChild);
    }
    return;
  }

  // 3. 向上检查 #persona_description 的前一个标题行兄弟元素
  if (descTextarea?.previousElementSibling) {
    const prev = descTextarea.previousElementSibling;
    prev.insertBefore(btn, prev.firstChild);
    return;
  }

  // 4. 兜底插在 #persona_description 上方
  if (descTextarea) {
    descTextarea.insertAdjacentElement('beforebegin', btn);
  }
}

/**
 * 在原生 #persona_description 输入框正上方挂载「角色关联专属覆盖版本」实时状态与快捷切换条
 */
export function mountNativeVariantStatusBanner() {
  if (typeof document === 'undefined') return;
  const descTextarea = document.getElementById('persona_description');
  if (!descTextarea) return;

  let banner = document.getElementById('phub-native-variant-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'phub-native-variant-banner';
    banner.className = 'phub-native-variant-banner';
    descTextarea.insertAdjacentElement('beforebegin', banner);
  }

  function refreshBanner() {
    if (!banner.isConnected) return;
    const snap = getNativePersonasSnapshot();
    const vState = resolvePersonaVariantState(snap.activeAvatar, snap);
    const totalVars = vState.variants.length;

    if (vState.mode === 'variant' && vState.activeVariant) {
      banner.classList.add('is-override');
      const sourceNote =
        vState.reason === 'chat-pinned'
          ? '当前聊天临时指定'
          : `已关联角色「${vState.charName}」，切至未关联角色自动恢复通用原版`;
      banner.innerHTML = `
        <div class="phub-native-variant-info">
          <span class="fa-solid fa-masks-theater"></span>
          <span>专属覆盖生效中：<strong>${escapeHtml(vState.activeVariant.name)}</strong></span>
          <span style="opacity:0.75;">（${escapeHtml(sourceNote)}）</span>
        </div>
        <div class="phub-native-variant-actions">
          <button type="button" class="menu_button phub-native-mini-btn" data-vact="pause-override" title="暂停此专属版并立即恢复显示默认通用原版">
            <span class="fa-solid fa-rotate-left"></span> 切回原版
          </button>
          <button type="button" class="menu_button phub-native-mini-btn" data-vact="open-variants">
            <span class="fa-solid fa-layer-group"></span> 管理版本 (${totalVars})
          </button>
        </div>
      `;
    } else {
      banner.classList.remove('is-override');
      let statusDesc = `当前显示：<strong>默认通用原版</strong>`;
      let extraBtnHtml = '';

      if (vState.reason === 'chat-forced-base') {
        statusDesc += ` <span style="opacity:0.75;">（当前聊天已临时锁定使用原版）</span>`;
        extraBtnHtml = `<button type="button" class="menu_button phub-native-mini-btn" data-vact="clear-chat-force">恢复自动关联匹配</button>`;
      } else if (vState.pausedBoundVariant) {
        statusDesc += ` <span style="opacity:0.78;">（当前角色有已暂停专属版「${escapeHtml(vState.pausedBoundVariant.name)}」）</span>`;
        extraBtnHtml = `<button type="button" class="menu_button phub-native-mini-btn" data-vact="resume-paused" data-vid="${escapeHtml(vState.pausedBoundVariant.id)}"><span class="fa-solid fa-play"></span> 启用专属覆盖</button>`;
      } else if (vState.charName) {
        extraBtnHtml = `<button type="button" class="menu_button phub-native-mini-btn" data-vact="quick-fork-char" title="将当前人设框内容另存为当前角色的专属覆盖版（原版保留不动）"><span class="fa-solid fa-code-branch"></span> 存为「${escapeHtml(vState.charName)}」专属版</button>`;
      }

      banner.innerHTML = `
        <div class="phub-native-variant-info">
          <span class="fa-solid fa-shield-heart" style="opacity:0.8;"></span>
          <span>${statusDesc}</span>
          ${totalVars > 0 ? `<span style="opacity:0.72;">· 含 ${totalVars} 个专属版</span>` : ''}
        </div>
        <div class="phub-native-variant-actions">
          ${extraBtnHtml}
          <button type="button" class="menu_button phub-native-mini-btn" data-vact="open-variants">
            <span class="fa-solid fa-layer-group"></span> 多版本管理${totalVars > 0 ? ` (${totalVars})` : ''}
          </button>
        </div>
      `;
    }

    banner.querySelector('[data-vact="pause-override"]')?.addEventListener('click', () => {
      if (vState.reason === 'chat-pinned') {
        setChatVariantOverride(vState.personaKey, CHAT_OVERRIDE_FORCE_BASE);
        notify('info', '已在此聊天临时切回默认通用原版');
      } else if (vState.activeVariant) {
        togglePersonaVariantEnabled(vState.personaKey, vState.activeVariant.id, false);
        notify('info', `已暂停专属版本「${vState.activeVariant.name}」，已恢复默认通用原版`);
      }
    });

    banner.querySelector('[data-vact="clear-chat-force"]')?.addEventListener('click', () => {
      setChatVariantOverride(vState.personaKey, '');
      notify('success', '已恢复按角色关联自动匹配专属版本');
    });

    banner.querySelector('[data-vact="resume-paused"]')?.addEventListener('click', (e) => {
      const vid = e.currentTarget.getAttribute('data-vid');
      if (vid) {
        togglePersonaVariantEnabled(vState.personaKey, vid, true);
        notify('success', '已启用当前角色专属覆盖版本');
      }
    });

    banner.querySelector('[data-vact="quick-fork-char"]')?.addEventListener('click', () => {
      const curText = document.getElementById('persona_description')?.value ?? snap.activeDescription;
      try {
        const res = saveForCurrentCharacterVariant({
          description: curText,
          charName: vState.charName,
          avatarId: snap.activeAvatar,
        });
        notify(
          'success',
          `已创建并启用「${res.variant.name}」：现在修改人设仅对该角色生效，切到其他角色会自动恢复原版`
        );
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    });

    banner.querySelector('[data-vact="open-variants"]')?.addEventListener('click', () => {
      openPersonaHubModal('personas', `variants:${vState.personaKey}`);
    });
  }

  refreshBanner();
  if (!banner.dataset.listenerBound) {
    banner.dataset.listenerBound = '1';
    window.addEventListener(PHUB_STATE_CHANGED_EVENT, refreshBanner);
  }
}

export function mountNativePersonaPanelEnhancer() {
  if (typeof document === 'undefined') return;
  if (!getSettings().ui.enhanceNativePanel) return;

  const avatarBlock = document.getElementById('user_avatar_block');
  if (!avatarBlock || document.getElementById('phub-native-enhancer-bar')) return;

  const bar = document.createElement('div');
  bar.id = 'phub-native-enhancer-bar';
  bar.className = 'phub-native-bar';

  function renderBar() {
    const tags = getAllPersonaTags();
    const running = isAnyBackgroundTaskRunning();
    bar.innerHTML = `
      <div class="phub-native-bar-top">
        <input type="search" class="text_pole phub-native-search" placeholder="快速检索 User 人设 / 标签..." value="${escapeHtml(nativeSearchText)}" />
        <button type="button" class="menu_button phub-native-btn" data-act="toggle-compact" title="切换原生列表紧凑/默认视图">
          <span class="fa-solid ${nativeCompactMode ? 'fa-grip' : 'fa-list'}"></span>
        </button>
        <button type="button" class="menu_button phub-native-btn" data-act="open-weaver" title="AI 生成与润色人设">
          <span class="fa-solid ${running ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></span> AI 生成
        </button>
        <button type="button" class="menu_button phub-native-btn phub-native-primary" data-act="open-hub" title="打开人设管家并恢复上次页签与状态">
          <span class="fa-solid fa-id-card-clip"></span> ${running ? '人设管家 (生成中)' : '人设管家'}
        </button>
      </div>
      ${
        tags.length > 0
          ? `<div class="phub-native-tags">
              <button type="button" class="phub-filter-chip ${nativeFilterTag === 'all' ? 'active' : ''}" data-ntag="all">全部</button>
              ${tags
                .map(
                  (t) =>
                    `<button type="button" class="phub-filter-chip ${nativeFilterTag === t ? 'active' : ''}" data-ntag="${escapeHtml(t)}">${escapeHtml(t)}</button>`
                )
                .join('')}
            </div>`
          : ''
      }
    `;

    const input = bar.querySelector('.phub-native-search');
    input?.addEventListener('input', (e) => {
      nativeSearchText = e.target.value;
      applyNativeAvatarFilter();
    });

    bar.querySelector('[data-act="toggle-compact"]')?.addEventListener('click', () => {
      nativeCompactMode = !nativeCompactMode;
      renderBar();
      applyNativeAvatarFilter();
    });

    bar.querySelector('[data-act="open-weaver"]')?.addEventListener('click', () => {
      openPersonaHubModal('weaver');
    });

    bar.querySelector('[data-act="open-hub"]')?.addEventListener('click', () => {
      openPersonaHubModal();
    });

    bar.querySelectorAll('[data-ntag]').forEach((chip) => {
      chip.addEventListener('click', () => {
        nativeFilterTag = chip.getAttribute('data-ntag') || 'all';
        renderBar();
        applyNativeAvatarFilter();
      });
    });
  }

  avatarBlock.insertAdjacentElement('beforebegin', bar);
  renderBar();
  applyNativeAvatarFilter();

  window.addEventListener(PHUB_STATE_CHANGED_EVENT, () => {
    renderBar();
    applyNativeAvatarFilter();
  });
}

export function mountExtensionsMenuTrigger() {
  if (typeof document === 'undefined') return;

  // 1. 聊天输入框左侧魔棒扩展菜单 (#extensionsMenu)
  const extMenu = document.getElementById('extensionsMenu');
  if (extMenu && !document.getElementById('phub-wand-menu-item')) {
    const item = document.createElement('div');
    item.id = 'phub-wand-menu-item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.innerHTML = `
      <div class="fa-solid fa-id-card-clip extensionsMenuExtensionButton"></div>
      <span>User人设管家</span>
    `;
    item.addEventListener('click', () => openPersonaHubModal());
    extMenu.appendChild(item);
  }

  // 2. 顶部扩展设置面板 (#extensions_settings)
  const extSettings = document.getElementById('extensions_settings');
  if (extSettings && !document.getElementById('phub-ext-settings-card')) {
    const card = document.createElement('div');
    card.id = 'phub-ext-settings-card';
    card.className = 'inline-drawer';
    card.innerHTML = `
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>${escapeHtml(PLUGIN_DISPLAY_NAME)} <small style="opacity:0.65;">v${escapeHtml(PLUGIN_VERSION)}</small></b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <div class="phub-drawer-inner">
          <div class="phub-muted">集成 User 多版本角色关联专属覆盖、AI 人设生成润色（支持柏宝箱共享渠道）与 0 刷新无损设定微调。</div>
          <div class="phub-drawer-actions">
            <button type="button" class="menu_button phub-native-btn" data-open="personas">人设库与专属版本</button>
            <button type="button" class="menu_button phub-native-btn" data-open="weaver">AI 生成润色</button>
            <button type="button" class="menu_button phub-native-btn" data-open="tweaker">设定微调补丁</button>
            <button type="button" class="menu_button phub-native-btn" data-open="settings">渠道与设置</button>
          </div>
        </div>
      </div>
    `;
    card.querySelectorAll('[data-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openPersonaHubModal(btn.getAttribute('data-open') || 'personas');
      });
    });
    extSettings.appendChild(card);
  }
}

function bindPersonaPanelObserver() {
  if (panelObserverBound || typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return;
  }
  const target =
    document.getElementById('PersonaManagement') ||
    document.getElementById('user_settings_block');
  if (!target) return;

  panelObserverBound = true;
  const observer = new MutationObserver(() => {
    if (
      document.getElementById('phub-quick-refine-entry') &&
      document.getElementById('phub-native-variant-banner')
    ) {
      return;
    }
    clearTimeout(remountTimer);
    remountTimer = setTimeout(() => {
      mountPersonaDescriptionRefineShortcut();
      mountNativeVariantStatusBanner();
      mountNativePersonaPanelEnhancer();
      mountNativeInlineTweakerDrawer((tab, subTab) => openPersonaHubModal(tab, subTab));
    }, 120);
  });
  observer.observe(target, { childList: true, subtree: true });
}

export function mountAllUiAnchors() {
  mountExtensionsMenuTrigger();
  mountPersonaDescriptionRefineShortcut();
  mountNativeVariantStatusBanner();
  mountNativePersonaPanelEnhancer();
  mountNativeInlineTweakerDrawer((tab, subTab) => openPersonaHubModal(tab, subTab));
  bindPersonaPanelObserver();
}
