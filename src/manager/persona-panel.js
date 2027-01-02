/**
 * 原生 User Persona 面板可选无损接管与独立入口挂载控制器
 *
 * 1. 「接管酒馆原生用户设定界面」为可选项（settings.ui.takeoverNativePanel，可在扩展面板、工作台设置页或接管顶栏一键开关）：
 *    - 开启接管时：将 `#phub-native-takeover-root` 直接作为 `#PersonaManagement` 的直接子节点挂载（避免嵌套在 `.scrollableInner` / `#persona-management-block` 内被外层隐藏规则误伤导致空白条），其余原生直接子节点仅通过 `data-phub-hidden-native="1"` 隐藏，100% 保留原生裁切上传、描述框、锁定与备份节点；
 *    - 关闭接管时：100% 保持酒馆原生「用户设定」界面原样，并沿用单独入口（原生面板顶部「人设管家」按钮、描述旁「人设润色」、左下角魔棒菜单「User人设管家」、顶部扩展设置面板入口）打开独立防误关弹窗！
 * 2. 智能监听 `#PersonaManagement` 展开状态与 `#user_avatar_block` 头像增删/更换，零光标打断实时同步。
 */

import {
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
  PHUB_STATE_CHANGED_EVENT,
} from '../constants.js';
import {
  getSettings,
  saveSettings,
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
let drawerClassObserverBound = false;
let avatarListObserverBound = false;
let lastAvatarSignature = '';
let lastDrawerOpenState = false;
let remountTimer = null;
let avatarRefreshTimer = null;
let nativeSearchTimer = null;
let resizeBoundsTimer = null;
let windowResizeBound = false;
let renderEnhancerBarFn = null;
let refreshVariantBannerFn = null;

function isNativeDrawerOpen() {
  if (typeof document === 'undefined') return false;
  const drawer = document.getElementById('PersonaManagement');
  return Boolean(drawer && !drawer.classList.contains('closedDrawer'));
}

function isNativeFallbackVisible() {
  if (typeof document === 'undefined') return false;
  const drawer = document.getElementById('PersonaManagement');
  if (!drawer || drawer.classList.contains('closedDrawer')) return false;
  const settings = getSettings();
  const shouldTakeover = Boolean(settings.ui.takeoverNativePanel) && !isTemporaryNativeFallback();
  return !shouldTakeover;
}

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

function setNativeDrawerChildrenHidden(drawer, hidden) {
  if (!drawer) return;
  Array.from(drawer.children).forEach((child) => {
    if (!(child instanceof HTMLElement)) return;
    if (
      child.id === 'phub-native-takeover-root' ||
      child.id === 'phub-return-takeover-bar'
    ) {
      child.removeAttribute('data-phub-hidden-native');
      return;
    }
    if (hidden) {
      if (child.getAttribute('data-phub-hidden-native') !== '1') {
        child.setAttribute('data-phub-hidden-native', '1');
      }
    } else if (child.hasAttribute('data-phub-hidden-native')) {
      child.removeAttribute('data-phub-hidden-native');
    }
  });
}

/**
 * 在绝不篡改 #PersonaManagement 原生外框水平宽度与左右对齐位置的前提下，
 * 动态采样顶栏下方聊天区域的完整可用高度并写入 --phub-inline-target-h，
 * 使电脑端与手机端下拉展开时均与酒馆原生抽屉一样自然拉满聊天区域，且不产生外层双重滚动条。
 */
function syncNativeDrawerBounds(drawer, takeoverRoot) {
  if (typeof window === 'undefined' || !drawer || !takeoverRoot) return;
  if (drawer.classList.contains('closedDrawer')) return;

  const cs = window.getComputedStyle(drawer);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const borderY =
    cs.boxSizing === 'border-box'
      ? (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0)
      : 0;
  const chromeY = padY + borderY;

  // MovingUI 自由浮动面板模式下，优先跟随用户拖拽设定的窗口高度
  if (
    document.body?.classList.contains('movingUI') &&
    drawer.style.height &&
    drawer.clientHeight > 200
  ) {
    const movingInnerH = Math.max(280, Math.floor(drawer.clientHeight - padY - 2));
    takeoverRoot.style.setProperty('--phub-inline-target-h', `${movingInnerH}px`);
    return;
  }

  const vh =
    window.visualViewport?.height ||
    window.innerHeight ||
    document.documentElement?.clientHeight ||
    820;
  const rect = drawer.getBoundingClientRect();
  const topBarEl =
    document.getElementById('top-bar') ||
    document.getElementById('top-settings-holder');
  const topBarBottom = topBarEl ? topBarEl.getBoundingClientRect().bottom : 0;

  let topOffset = 42;
  if (rect.height > 0 && rect.top >= 0 && rect.top < vh * 0.45) {
    topOffset = rect.top;
  } else if (topBarBottom > 0 && topBarBottom < vh * 0.4) {
    topOffset = topBarBottom;
  } else {
    const cssTop = parseFloat(cs.top);
    if (Number.isFinite(cssTop) && cssTop >= 0 && cssTop < vh * 0.45) {
      topOffset = cssTop;
    }
  }

  const marginBottom = Math.max(0, parseFloat(cs.marginBottom) || 0);
  let targetH = Math.floor(vh - topOffset - marginBottom - chromeY - 2);

  // 同时贴合宿主 #PersonaManagement 自身的原生 max-height（如 calc(100dvh - var(--topBarBlockSize))），避免外层出现双滚动条
  const rawMaxH = parseFloat(cs.maxHeight);
  if (Number.isFinite(rawMaxH) && rawMaxH > 200) {
    const maxInnerH = Math.floor(rawMaxH - chromeY - 2);
    if (maxInnerH > 240) {
      targetH = Math.min(targetH, maxInnerH);
    }
  }

  targetH = Math.max(300, targetH);
  takeoverRoot.style.setProperty('--phub-inline-target-h', `${targetH}px`);
}

function ensureWindowResizeBoundsListener() {
  if (windowResizeBound || typeof window === 'undefined') return;
  windowResizeBound = true;
  const scheduleSync = () => {
    clearTimeout(resizeBoundsTimer);
    resizeBoundsTimer = setTimeout(() => {
      const drawer = document.getElementById('PersonaManagement');
      const rootEl = document.getElementById('phub-native-takeover-root');
      if (drawer && rootEl && drawer.classList.contains('phub-drawer-takeover')) {
        syncNativeDrawerBounds(drawer, rootEl);
      }
    }, 80);
  };
  window.addEventListener('resize', scheduleSync);
  window.visualViewport?.addEventListener('resize', scheduleSync);
}

/**
 * 同步酒馆原生 `#PersonaManagement` 抽屉的「接管模式 ⇄ 原生界面（独立入口模式）」状态
 */
export function syncNativeDrawerTakeover() {
  if (typeof document === 'undefined') return false;
  const drawer = document.getElementById('PersonaManagement');
  if (!drawer) return false;

  // 清理旧版本可能遗留在内部子容器上的类
  document.getElementById('persona-management-block')?.classList.remove('phub-block-takeover');

  const settings = getSettings();
  const tempFallback = isTemporaryNativeFallback();
  const shouldTakeover = Boolean(settings.ui.takeoverNativePanel) && !tempFallback;

  let takeoverRoot = document.getElementById('phub-native-takeover-root');
  let returnBar = document.getElementById('phub-return-takeover-bar');

  if (shouldTakeover) {
    drawer.classList.add('phub-drawer-takeover');
    if (returnBar) returnBar.style.display = 'none';

    if (!takeoverRoot) {
      takeoverRoot = document.createElement('div');
      takeoverRoot.id = 'phub-native-takeover-root';
      takeoverRoot.className = 'phub-native-takeover-root';
    }
    // 关键修复：必须直接挂载为 #PersonaManagement 的直接子节点，绝不可放入深层 #persona-management-block 内
    if (takeoverRoot.parentElement !== drawer) {
      drawer.insertBefore(takeoverRoot, drawer.firstChild);
    }
    takeoverRoot.style.display = '';
    setNativeDrawerChildrenHidden(drawer, true);

    // 启动性能优化：当 #PersonaManagement 处于收起状态（.closedDrawer）时，仅就位占位容器并隐藏原生节点，
    // 延迟到用户首次点击展开抽屉时再执行尺寸测量与完整双栏工作台 DOM 挂载！
    if (!drawer.classList.contains('closedDrawer')) {
      ensureWindowResizeBoundsListener();
      syncNativeDrawerBounds(drawer, takeoverRoot);
      mountInlinePersonaHubWorkspace(takeoverRoot);
    }
    return true;
  }

  // 未开启原生接管 或 处于临时「原生界面」模式：完整恢复酒馆原生界面
  drawer.classList.remove('phub-drawer-takeover');
  setNativeDrawerChildrenHidden(drawer, false);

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
        <span>当前正在临时查看酒馆原生「用户设定」界面</span>
        <div class="phub-native-variant-actions">
          <button type="button" class="menu_button phub-native-mini-btn" data-act="disable-takeover-perm" title="关闭原生接管，后续通过独立弹窗入口打开人设管家">
            关闭原生接管（改用独立入口）
          </button>
          <button type="button" class="menu_button phub-native-mini-btn" data-act="return-phub">
            <span class="fa-solid fa-rotate-left"></span> 返回接管界面
          </button>
        </div>
      `;
      returnBar.querySelector('[data-act="return-phub"]')?.addEventListener('click', () => {
        setTemporaryNativeFallback(false);
      });
      returnBar.querySelector('[data-act="disable-takeover-perm"]')?.addEventListener('click', () => {
        const cur = getSettings();
        cur.ui.takeoverNativePanel = false;
        setTemporaryNativeFallback(false);
        saveSettings('ui-takeover-disabled');
        window.dispatchEvent(
          new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'takeover-toggled' } })
        );
        notify('info', '已关闭原生面板接管，可随时通过「人设管家」按钮或魔棒菜单单独打开');
      });
    }
    if (returnBar.parentElement !== drawer) {
      drawer.insertBefore(returnBar, drawer.firstChild);
    }
    returnBar.style.display = '';
  } else if (returnBar) {
    returnBar.style.display = 'none';
  }

  // 确保切回原生界面且抽屉处于打开状态时，独立入口与原生面板轻量增强立即可见
  if (!drawer.classList.contains('closedDrawer')) {
    renderEnhancerBarFn?.();
    refreshVariantBannerFn?.();
  }
  syncNativeTweakerDrawerVisibility();
  return false;
}

function syncNativeTweakerDrawerVisibility() {
  if (typeof document === 'undefined') return;
  const drawerEl =
    document.getElementById('phub-inline-tweaker-drawer') ||
    document.getElementById('phub-native-tweaker-drawer');
  if (!drawerEl) {
    if (getSettings().ui.showTweakerDrawer) {
      mountNativeInlineTweakerDrawer((tab, subTab) =>
        openPersonaHubModal(tab, subTab, { forceModal: true })
      );
    }
    return;
  }
  const show = Boolean(getSettings().ui.showTweakerDrawer);
  drawerEl.style.display = show ? '' : 'none';
  if (show && isNativeFallbackVisible()) {
    drawerEl._phubRefresh?.();
  }
}

function resetNativeAvatarFilterEffects() {
  if (typeof document === 'undefined') return;
  const avatarBlock = document.getElementById('user_avatar_block');
  if (!avatarBlock) return;
  avatarBlock.classList.remove('phub-native-compact');
  avatarBlock.querySelectorAll('.avatar-container').forEach((card) => {
    card.style.display = '';
    card.querySelector('.phub-native-card-tags')?.remove();
  });
}

function applyNativeAvatarFilter() {
  if (typeof document === 'undefined') return;
  if (!getSettings().ui.enhanceNativePanel) {
    resetNativeAvatarFilterEffects();
    return;
  }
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
 * 在原生「用户设定描述 / Persona Description」文字正前方插入「人设润色」独立弹窗入口（不接管原生时可见）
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
  btn.title = '一键打开 AI 人设深度润色与对比（独立窗口）';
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
    openPersonaHubModal('weaver', 'refine', { forceModal: true });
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
 * 在原生 #persona_description 输入框正上方挂载「角色关联专属覆盖版本」实时状态条（不接管原生时可见）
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

  function refreshBanner(force = false) {
    if (!banner.isConnected) return;
    if (!force && !isNativeFallbackVisible()) return;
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
      openPersonaHubModal('personas', `variants:${vState.personaKey}`, { forceModal: true });
    });
  }

  refreshVariantBannerFn = () => refreshBanner(true);
  if (isNativeFallbackVisible()) {
    refreshBanner(true);
  }
  if (!banner.dataset.listenerBound) {
    banner.dataset.listenerBound = '1';
    window.addEventListener(PHUB_STATE_CHANGED_EVENT, () => refreshBanner(false));
  }
}

/**
 * 不接管原生面板时，在原生用户面板顶部挂载独立入口工具条：
 * - 开启 enhanceNativePanel 时：显示快速检索框 + 紧凑切换 + 「AI 生成」 + 「人设管家」独立弹窗入口 + 标签筛选
 * - 关闭 enhanceNativePanel 时：仅保留干净轻量的「人设管家」与「AI 生成」独立弹窗按钮，零改动原生头像列表
 */
export function mountNativePersonaPanelEnhancer() {
  if (typeof document === 'undefined') return;

  const avatarBlock = document.getElementById('user_avatar_block');
  if (!avatarBlock || document.getElementById('phub-native-enhancer-bar')) return;

  const bar = document.createElement('div');
  bar.id = 'phub-native-enhancer-bar';
  bar.className = 'phub-native-bar';

  function renderBar() {
    const curSettings = getSettings();
    const enhanceOn = Boolean(curSettings.ui.enhanceNativePanel);
    const tags = enhanceOn ? getAllPersonaTags() : [];
    const running = isAnyBackgroundTaskRunning();

    if (!enhanceOn) {
      bar.innerHTML = `
        <div class="phub-native-bar-top" style="justify-content:space-between;">
          <span class="phub-muted" style="font-size:0.8rem;">User人设管家（独立窗口模式）</span>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <button type="button" class="menu_button phub-native-btn" data-act="open-weaver" title="打开独立窗口：AI 生成与润色人设">
              <span class="fa-solid ${running ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></span> AI 生成
            </button>
            <button type="button" class="menu_button phub-native-btn phub-native-primary" data-act="open-hub" title="打开 User人设管家独立工作台弹窗">
              <span class="fa-solid fa-id-card-clip"></span> ${running ? '人设管家 (生成中)' : '人设管家'}
            </button>
          </div>
        </div>
      `;
    } else {
      bar.innerHTML = `
        <div class="phub-native-bar-top">
          <input type="search" class="text_pole phub-native-search" placeholder="快速检索 User 人设 / 标签..." value="${escapeHtml(nativeSearchText)}" />
          <button type="button" class="menu_button phub-native-btn" data-act="toggle-compact" title="切换原生列表紧凑/默认视图">
            <span class="fa-solid ${nativeCompactMode ? 'fa-grip' : 'fa-list'}"></span>
          </button>
          <button type="button" class="menu_button phub-native-btn" data-act="open-weaver" title="打开独立窗口：AI 生成与润色人设">
            <span class="fa-solid ${running ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></span> AI 生成
          </button>
          <button type="button" class="menu_button phub-native-btn phub-native-primary" data-act="open-hub" title="打开 User人设管家独立工作台弹窗">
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
    }

    const input = bar.querySelector('.phub-native-search');
    input?.addEventListener('input', (e) => {
      nativeSearchText = e.target.value;
      clearTimeout(nativeSearchTimer);
      nativeSearchTimer = setTimeout(() => {
        applyNativeAvatarFilter();
      }, 120);
    });

    bar.querySelector('[data-act="toggle-compact"]')?.addEventListener('click', () => {
      nativeCompactMode = !nativeCompactMode;
      renderBar();
      applyNativeAvatarFilter();
    });

    bar.querySelector('[data-act="open-weaver"]')?.addEventListener('click', () => {
      openPersonaHubModal('weaver', '', { forceModal: true });
    });

    bar.querySelector('[data-act="open-hub"]')?.addEventListener('click', () => {
      openPersonaHubModal('', '', { forceModal: true });
    });

    bar.querySelectorAll('[data-ntag]').forEach((chip) => {
      chip.addEventListener('click', () => {
        nativeFilterTag = chip.getAttribute('data-ntag') || 'all';
        renderBar();
        applyNativeAvatarFilter();
      });
    });
  }

  renderEnhancerBarFn = () => {
    renderBar();
    applyNativeAvatarFilter();
  };

  avatarBlock.insertAdjacentElement('beforebegin', bar);
  if (isNativeFallbackVisible()) {
    renderEnhancerBarFn();
  } else {
    renderBar();
  }

  window.addEventListener(PHUB_STATE_CHANGED_EVENT, (ev) => {
    const reason = ev?.detail?.reason;
    if (reason === 'ui-show-drawer') {
      syncNativeTweakerDrawerVisibility();
    }
    // 接管开启或原生抽屉处于折叠隐藏态时跳过原生工具条与全量原生头像卡片 DOM 遍历
    if (!isNativeFallbackVisible()) return;
    // 若用户正在原生搜索框里打字，避免因其他状态事件重绘冲掉光标
    if (
      document.activeElement &&
      bar.contains(document.activeElement) &&
      document.activeElement.tagName === 'INPUT' &&
      reason !== 'ui-enhance-native'
    ) {
      applyNativeAvatarFilter();
      return;
    }
    renderBar();
    applyNativeAvatarFilter();
  });
}

export function mountExtensionsMenuTrigger() {
  if (typeof document === 'undefined') return;

  // 1. 聊天输入框左侧魔棒扩展菜单 (#extensionsMenu) — 始终作为独立弹窗入口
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
    item.addEventListener('click', () => openPersonaHubModal('', '', { forceModal: true }));
    extMenu.appendChild(item);
  }

  // 2. 顶部扩展设置面板 (#extensions_settings) — 提供「是否接管原生界面」直接开关 + 独立窗口入口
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
          <label class="checkbox_label" style="display:flex;align-items:flex-start;gap:8px;margin:4px 0 6px;cursor:pointer;line-height:1.45;">
            <input type="checkbox" id="phub-ext-takeover-toggle" ${getSettings().ui.takeoverNativePanel ? 'checked' : ''} style="margin-top:3px;" />
            <span><strong>接管酒馆原生「用户设定」界面</strong><br/><small style="opacity:0.75;">开启后点击顶部「用户设定」直接显示双栏/手机自适应工作台；关闭时保持原生界面不变，沿用独立入口弹窗。</small></span>
          </label>
          <div class="phub-drawer-actions">
            <button type="button" class="menu_button phub-native-btn" data-open="personas">人设库与主控</button>
            <button type="button" class="menu_button phub-native-btn" data-open="weaver">AI 生成润色</button>
            <button type="button" class="menu_button phub-native-btn" data-open="tweaker">设定微调补丁</button>
            <button type="button" class="menu_button phub-native-btn" data-open="settings">渠道与设置</button>
          </div>
        </div>
      </div>
    `;

    const takeoverCheckbox = card.querySelector('#phub-ext-takeover-toggle');
    takeoverCheckbox?.addEventListener('change', (e) => {
      const checked = Boolean(e.target.checked);
      const cur = getSettings();
      cur.ui.takeoverNativePanel = checked;
      setTemporaryNativeFallback(false);
      saveSettings('ui-takeover-native');
      window.dispatchEvent(
        new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'takeover-toggled' } })
      );
      notify(
        'success',
        checked
          ? '已开启接管酒馆原生「用户设定」界面'
          : '已关闭原生接管：原生人设面板已恢复原样，将沿用独立窗口入口'
      );
    });

    window.addEventListener(PHUB_STATE_CHANGED_EVENT, (ev) => {
      if (
        ev?.detail?.reason === 'takeover-toggled' ||
        ev?.detail?.reason === 'ui-takeover-native' ||
        ev?.detail?.reason === 'full-backup-restored'
      ) {
        const chk = card.querySelector('#phub-ext-takeover-toggle');
        if (chk) chk.checked = Boolean(getSettings().ui.takeoverNativePanel);
      }
    });

    card.querySelectorAll('[data-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openPersonaHubModal(btn.getAttribute('data-open') || 'personas', '', { forceModal: true });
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
  lastAvatarSignature = '';

  const observer = new MutationObserver(() => {
    // 先将酒馆初始化或批量插卡时的连续 DOM 变更合并进防抖窗口，再计算一次签名，杜绝高频 querySelectorAll
    clearTimeout(avatarRefreshTimer);
    avatarRefreshTimer = setTimeout(() => {
      const nextSig = computeNativeAvatarSignature(avatarBlock);
      if (nextSig === lastAvatarSignature) return;
      lastAvatarSignature = nextSig;

      bumpAvatarThumbnailCache();
      if (isNativeDrawerOpen()) {
        refreshInlinePersonaHubWorkspace();
      }
      if (isNativeFallbackVisible()) {
        applyNativeAvatarFilter();
      }
    }, 140);
  });

  observer.observe(avatarBlock, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'src', 'data-avatar-id'],
  });
}

function bindNativeDrawerOpenObserver() {
  if (
    drawerClassObserverBound ||
    typeof document === 'undefined' ||
    typeof MutationObserver === 'undefined'
  ) {
    return;
  }
  const drawer = document.getElementById('PersonaManagement');
  if (!drawer) return;

  drawerClassObserverBound = true;
  lastDrawerOpenState = !drawer.classList.contains('closedDrawer');

  const classObserver = new MutationObserver(() => {
    const isOpenNow = !drawer.classList.contains('closedDrawer');
    if (isOpenNow === lastDrawerOpenState) return;
    lastDrawerOpenState = isOpenNow;

    if (isOpenNow) {
      // 用户点击酒馆顶部图标展开 #PersonaManagement 时，立即同步接管/原生状态并校准下拉面板可用高度与快照
      syncNativeDrawerTakeover();
      if (getSettings().ui.takeoverNativePanel && !isTemporaryNativeFallback()) {
        refreshInlinePersonaHubWorkspace();
        requestAnimationFrame(() => {
          const rootEl = document.getElementById('phub-native-takeover-root');
          if (rootEl) syncNativeDrawerBounds(drawer, rootEl);
        });
      } else {
        renderEnhancerBarFn?.();
        refreshVariantBannerFn?.();
        syncNativeTweakerDrawerVisibility();
      }
    }
  });

  classObserver.observe(drawer, {
    attributes: true,
    attributeFilter: ['class'],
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
    if (
      reason === 'takeover-toggled' ||
      reason === 'ui-takeover-native' ||
      reason === 'ensure-takeover-mounted' ||
      reason === 'full-backup-restored'
    ) {
      syncNativeDrawerTakeover();
    }
  });

  const observer = new MutationObserver(() => {
    const drawer = document.getElementById('PersonaManagement');
    const settings = getSettings();
    if (
      drawer &&
      settings.ui.takeoverNativePanel &&
      !isTemporaryNativeFallback()
    ) {
      const rootEl = document.getElementById('phub-native-takeover-root');
      if (!rootEl || rootEl.parentElement !== drawer) {
        clearTimeout(remountTimer);
        remountTimer = setTimeout(() => {
          syncNativeDrawerTakeover();
          bindNativeAvatarListObserver();
        }, 80);
        return;
      }
      // 若酒馆动态追加了新的直接子节点，补打隐藏标记
      const hasUnhiddenNativeChild = Array.from(drawer.children).some(
        (ch) =>
          ch instanceof HTMLElement &&
          ch.id !== 'phub-native-takeover-root' &&
          ch.id !== 'phub-return-takeover-bar' &&
          ch.getAttribute('data-phub-hidden-native') !== '1'
      );
      if (hasUnhiddenNativeChild) {
        setNativeDrawerChildrenHidden(drawer, true);
      }
    }

    if (
      document.getElementById('phub-quick-refine-entry') &&
      document.getElementById('phub-native-variant-banner') &&
      document.getElementById('phub-native-enhancer-bar')
    ) {
      return;
    }
    clearTimeout(remountTimer);
    remountTimer = setTimeout(() => {
      mountPersonaDescriptionRefineShortcut();
      mountNativeVariantStatusBanner();
      mountNativePersonaPanelEnhancer();
      syncNativeTweakerDrawerVisibility();
      bindNativeAvatarListObserver();
    }, 120);
  });
  // 仅监听 #PersonaManagement 直接子节点增删（移除 subtree: true，彻底消除工作台内部重绘触发的自监听循环）
  observer.observe(target, { childList: true });
}

export function mountAllUiAnchors() {
  mountExtensionsMenuTrigger();
  mountPersonaDescriptionRefineShortcut();
  mountNativeVariantStatusBanner();
  mountNativePersonaPanelEnhancer();
  syncNativeTweakerDrawerVisibility();
  syncNativeDrawerTakeover();
  bindNativeAvatarListObserver();
  bindNativeDrawerOpenObserver();
  bindPersonaPanelObserver();
}
