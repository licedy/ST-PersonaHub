/**
 * Persona Hub (User人设管家) — SillyTavern / TauriTavern 原生扩展主入口
 * 纯原生 ES Module 免编译直出，兼容桌面端与移动端 WebView。
 */

import { PLUGIN_DISPLAY_NAME, PLUGIN_VERSION } from './src/constants.js';
import { waitForSTContext, getSTContext } from './src/core/tavern-adapter.js';
import { initStorage } from './src/core/storage.js';
import { initSharedChannelsSync } from './src/core/shared-channels.js';
import { initTweakerHooks } from './src/tweaker/prompt-hook.js';
import { mountAllUiAnchors } from './src/manager/persona-panel.js';
import { openPersonaHubModal } from './src/manager/manager-modal.js';
import { initNativePersonaVariantWatchers } from './src/manager/persona-variants.js';

async function bootstrapPersonaHub() {
  const ctx = await waitForSTContext();
  if (!ctx) {
    console.warn(`[${PLUGIN_DISPLAY_NAME}] 未检测到 SillyTavern 上下文，跳过初始化`);
    return;
  }

  initStorage();
  initNativePersonaVariantWatchers();
  initSharedChannelsSync();
  initTweakerHooks();
  mountAllUiAnchors();

  // 当酒馆面板重置或延迟渲染时，自动补挂载缺失的 UI 锚点
  const es = getSTContext()?.eventSource;
  const et = getSTContext()?.eventTypes;
  if (es && typeof es.on === 'function' && et) {
    if (et.APP_READY) es.on(et.APP_READY, mountAllUiAnchors);
    if (et.MOVABLE_PANELS_RESET) es.on(et.MOVABLE_PANELS_RESET, mountAllUiAnchors);
  }

  // 暴露轻量全局句柄，方便斜杠命令或控制台快速唤起
  globalThis.STPersonaHub = {
    version: PLUGIN_VERSION,
    open: (tab = 'personas', subTab = 'character') => openPersonaHubModal(tab, subTab),
  };

  console.info(`[${PLUGIN_DISPLAY_NAME}] v${PLUGIN_VERSION} 已就绪（0 刷新微调钩子与柏宝箱共享渠道已激活）`);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bootstrapPersonaHub().catch((err) => console.error('[st-persona-hub] 初始化异常:', err));
    });
  } else {
    bootstrapPersonaHub().catch((err) => console.error('[st-persona-hub] 初始化异常:', err));
  }
}
