/**
 * 原生 User Persona 面板无损接管与快捷入口挂载控制器
 *
 * 1. 默认启用「方案 A · 无损完整接管」：
 *    - 在酒馆原生 `#persona-management-block` 内挂载 `#phub-native-takeover-root`，并在 `#PersonaManagement` 添加 `.phub-drawer-takeover`；
 *    - 原生 DOM 节点（如 `#avatar_upload_file` 裁切上传、`#persona_set_image_button`、`#persona_description`、`#lock_*`、`#personas_backup`）100% 保留在页面中，仅通过 CSS 隐藏原生旧排版，确保一切原生裁切弹窗与存储零兼容隐患；
 *    - 支持一键点击「原生界面」临时切回酒馆原生布局，并在顶部提供「返回 Persona Hub 接管界面」一键切回条；
 *    - 智能监听原生 `#user_avatar_block` 的头像列表增删/换头像变化（忽略描述文本改动，绝不打断打字光标），上传或裁切完头像自动同步刷新！
 * 2. 当用户手动关闭完整接管或临时切回原生界面时，保留原有的原生面板轻量增强（人设润色按钮、专属覆盖胶囊条、快捷检索栏、设定微调折叠抽屉）。
 * 3. 在聊天输入框左侧扩展魔棒菜单 (`#extensionsMenu`) 与扩展设置面板 (`#extensions_settings`) 注入快捷入口。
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
  bumpAvatarThumbnailCache,
  notify,
} from '../core/tavern-adapter.js';
import {
  openPersonaHubModal,
  isAnyBackgroundTaskRunning,
  isTemporaryNativeFallback,
  setTemporaryNativeFallback,
  mountInlinePersonaHubWorkspace,
  refreshInlinePersonaHubWorkspace,
  unmountInlinePersonaHubWorkspace,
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
let avatarListObserverBound = false;
let lastAvatarSignature = '';
let remountTimer = null;
let avatarRefreshTimer = null;

function computeNativeAvatarSignature(avatarBlock) {
  if (!avatarBlock) return '';
  const cards = avatarBlock.querySelectorAll('.avatar-container');
  const parts = [];
  cards.forEach((card) => {
    const id = card.getAttribute('data-avatar-id') || '';
    const sel = card.classList.contains('selected') ? '1' : '0';
    const imgSrc = card.querySelector('img')?.getAttribute('src') || '';
    parts.push(`${id}:${sel}:${imgSrc}`);
  });
  return parts.join('|');
}

/**
 * 同步酒馆原生 `#PersonaManagement` 抽屉的「完整接管 ⇄ 原生界面」状态
 */
export function syncNativeDrawerTakeover() {
  if (typeof document === 'undefined') return false;
  const drawer = document.getElementById('PersonaManagement');
  const block = document.getElementById('persona-management-block') || drawer;
  if (!drawer || !block) return false;

  const settings = getSettings();
  const tempFallback = isTemporaryNativeFallback();
  const shouldTakeover = Boolean(settings.ui.takeoverNativePanel) && !tempFallback;

  let takeoverRoot = document.getElementById('phub-native-takeover-root');
  let returnBar = document.getElementById('phub-return-takeover-bar');

  if (shouldTakeover) {
    drawer.classList.add('phub-drawer-takeover');
    block.classList.add('phub-block-takeover');
    if (returnBar) returnBar.style.display = 'none';

    if (!takeoverRoot) {
      takeoverRoot = document.createElement('div');
      takeoverRoot.id = 'phub-native-takeover-root';
      takeoverRoot.className = 'phub-native-takeover-root';
      block.insertBefore(takeoverRoot, block.firstChild);
    }
    takeoverRoot.style.display = '';
    mountInlinePersonaHubWorkspace(takeoverRoot);
    return true;
  }

  // 处于临时「原生界面」或用户关闭了完整接管
  drawer.classList.remove('phub-drawer-takeover');
  block.classList.remove('phub-block-takeover');
  if (takeoverRoot) {
    unmountInlinePersonaHubWorkspace();
    takeoverRoot.style.display = 'none';
  }

  if (settings.ui.takeoverNativePanel && tempFallback) {
    if (!returnBar) {
      returnBar = document.createElement('div');
      returnBar.id = 'phub-return-takeover-bar';
      returnBar.className = 'phub-return-takeover-bar';
      returnBar.innerHTML = `
        <span>当前正在查看酒馆原生「用户设定」界面（适合排查原生控件或特殊设置）</span>
        <button type="button" class="menu_button phub-native-mini-btn" data-act="return-phub">
          <span class="fa-solid fa-rotate-left"></span> 返回人设管家接管界面
        </button>
      `;
      returnBar.querySelector('[data-act="return-phub"]')?.addEventListener('click', () => {
        setTemporaryNativeFallback(false);
      });
      drawer.insertBefore(returnBar, drawer.firstChild);
    }
    returnBar.style.display = '';
  } else if (returnBar) {
    returnBar.style.display = 'none';
  }

  return false;
}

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
 * 在原生「用户设定描述 / Persona Description」文字正前方插入「人设润色」快捷入口（原生界面模式下可见）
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

  if (descTextarea?.previousElementSibling) {
    const prev = descTextarea.previousElementSibling;
    prev.insertBefore(btn, prev.firstChild);
    return;
  }

  if (descTextarea) {
    descTextarea.insertAdjacentElement('beforebegin', btn);
  }
}

/**
 * 在原生 #persona_description 输入框正上方挂载「角色关联专属覆盖版本」实时状态条（原生界面模式下可见）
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
          <div class="phub-muted">无损接管用户设定面板（支持列表/头像双布局、三大原生锁定、单人设多版本角色专属覆盖、AI 人设生成润色与 0 刷新无损设定微调）。</div>
          <div class="phub-drawer-actions">
            <button type="button" class="menu_button phub-native-btn" data-open="personas">人设库与主控</button>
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

function bindNativeAvatarListObserver() {
  if (
    avatarListObserverBound ||
    typeof document === 'undefined' ||
    typeof MutationObserver === 'undefined'
  ) {
    return;
  }
  const avatarBlock = document.getElementById('user_avatar_block');
  if (!avatarBlock) return;

  avatarListObserverBound = true;
  lastAvatarSignature = computeNativeAvatarSignature(avatarBlock);

  const observer = new MutationObserver(() => {
    const nextSig = computeNativeAvatarSignature(avatarBlock);
    if (nextSig === lastAvatarSignature) return;
    lastAvatarSignature = nextSig;

    clearTimeout(avatarRefreshTimer);
    avatarRefreshTimer = setTimeout(() => {
      bumpAvatarThumbnailCache();
      refreshInlinePersonaHubWorkspace();
    }, 120);
  });

  observer.observe(avatarBlock, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'src', 'data-avatar-id'],
  });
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

  window.addEventListener(PHUB_STATE_CHANGED_EVENT, (ev) => {
    const reason = ev?.detail?.reason;
    if (reason === 'takeover-toggled' || reason === 'ensure-takeover-mounted') {
      syncNativeDrawerTakeover();
    }
  });

  const observer = new MutationObserver(() => {
    const settings = getSettings();
    if (
      settings.ui.takeoverNativePanel &&
      !isTemporaryNativeFallback() &&
      !document.getElementById('phub-native-takeover-root')
    ) {
      clearTimeout(remountTimer);
      remountTimer = setTimeout(() => {
        syncNativeDrawerTakeover();
        bindNativeAvatarListObserver();
      }, 100);
      return;
    }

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
      bindNativeAvatarListObserver();
    }, 120);
  });
  observer.observe(target, { childList: true, subtree: true });
}

export function mountAllUiAnchors() {
  mountExtensionsMenuTrigger();
  syncNativeDrawerTakeover();
  mountPersonaDescriptionRefineShortcut();
  mountNativeVariantStatusBanner();
  mountNativePersonaPanelEnhancer();
  mountNativeInlineTweakerDrawer((tab, subTab) => openPersonaHubModal(tab, subTab));
  bindNativeAvatarListObserver();
  bindPersonaPanelObserver();
}
