/**
 * 自适应跟随酒馆美化主题与不透明度兜底引擎
 *
 * 解决问题：
 * 1. 酒馆浅色/粉白美化主题下，原本硬编码的浅灰文字与半透明黑底导致白底白字完全看不清；
 * 2. 透明玻璃风美化主题（--SmartThemeBlurTintColor 透明度极低甚至为 transparent）下，背景文字严重透出干扰阅读。
 *
 * 机制：
 * - 实时采样宿主 CSS 变量（--SmartThemeBodyColor / --SmartThemeBlurTintColor / --SmartThemeQuoteColor 等）与真实计算样式；
 * - 自动判定当前美化是浅色系（light）还是深色系（dark）；
 * - 将采样到的主题背景色与同色系实色基底混合，并强制应用不透明度下限兜底（默认 96%，可在 80%~100% 调节）；
 * - 所有次级文字、边框、输入框、卡片悬浮色及强调文字全部按明度对比度动态派生，确保任何美化下都清晰可读。
 */

let probeCanvasCtx = null;

/**
 * 将任意合法 CSS 颜色值解析为 { r, g, b, a } (r/g/b: 0-255, a: 0-1)
 */
export function parseCssColor(rawColor) {
  const str = String(rawColor || '').trim();
  if (!str) return null;
  if (str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  // 快速解析 rgb() / rgba()
  const rgbMatch = str.match(
    /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.%]+))?\s*\)$/i
  );
  if (rgbMatch) {
    let a = 1;
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith('%')
        ? parseFloat(rgbMatch[4]) / 100
        : parseFloat(rgbMatch[4]);
    }
    return {
      r: Math.min(255, Math.max(0, Math.round(Number(rgbMatch[1])))),
      g: Math.min(255, Math.max(0, Math.round(Number(rgbMatch[2])))),
      b: Math.min(255, Math.max(0, Math.round(Number(rgbMatch[3])))),
      a: Number.isFinite(a) ? Math.min(1, Math.max(0, a)) : 1,
    };
  }

  // 快速解析 #hex
  const hexMatch = str.match(/^#([0-9a-f]{3,8})$/i);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16);
      const g = parseInt(h[1] + h[1], 16);
      const b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return { r, g, b, a };
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
  }

  // 其它 CSS 颜色表达式（hsl/oklch/命名色）借助离屏 1x1 Canvas 或临时节点解析
  if (typeof document !== 'undefined') {
    try {
      if (!probeCanvasCtx) {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        probeCanvasCtx = canvas.getContext('2d', { willReadFrequently: true });
      }
      if (probeCanvasCtx) {
        probeCanvasCtx.clearRect(0, 0, 1, 1);
        probeCanvasCtx.fillStyle = str;
        probeCanvasCtx.fillRect(0, 0, 1, 1);
        const data = probeCanvasCtx.getImageData(0, 0, 1, 1).data;
        return { r: data[0], g: data[1], b: data[2], a: +(data[3] / 255).toFixed(3) };
      }
    } catch {
      // ignore
    }
  }

  return null;
}

/**
 * 计算相对亮度 (0 = 纯黑, 1 = 纯白)
 */
function getLuminance({ r, g, b }) {
  const toLinear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function mixRgb(fg, bg, weight) {
  const w = Math.min(1, Math.max(0, weight));
  return {
    r: Math.round(fg.r * w + bg.r * (1 - w)),
    g: Math.round(fg.g * w + bg.g * (1 - w)),
    b: Math.round(fg.b * w + bg.b * (1 - w)),
  };
}

function adjustBrightness(rgb, factor) {
  if (factor >= 0) {
    return mixRgb({ r: 255, g: 255, b: 255 }, rgb, factor);
  }
  return mixRgb({ r: 0, g: 0, b: 0 }, rgb, -factor);
}

function readHostThemeRaw() {
  if (typeof document === 'undefined') return {};
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = document.body ? getComputedStyle(document.body) : rootStyle;
  const drawerEl =
    document.querySelector('#PersonaManagement.drawer-content, .drawer-content, #user_settings_block') ||
    null;
  const drawerStyle = drawerEl ? getComputedStyle(drawerEl) : null;

  const pickVar = (name) =>
    rootStyle.getPropertyValue(name).trim() ||
    bodyStyle.getPropertyValue(name).trim() ||
    (drawerStyle ? drawerStyle.getPropertyValue(name).trim() : '');

  return {
    bodyColor: pickVar('--SmartThemeBodyColor') || bodyStyle.color || '',
    blurTint:
      pickVar('--SmartThemeBlurTintColor') ||
      (drawerStyle ? drawerStyle.backgroundColor : '') ||
      pickVar('--SmartThemeChatTintColor') ||
      bodyStyle.backgroundColor ||
      '',
    chatTint: pickVar('--SmartThemeChatTintColor') || '',
    borderColor: pickVar('--SmartThemeBorderColor') || '',
    quoteColor: pickVar('--SmartThemeQuoteColor') || pickVar('--SmartThemeEmColor') || '',
  };
}

/**
 * 为目标节点（弹窗容器或宿主根元素）计算并注入高对比度自适应 CSS 变量
 */
export function applyAdaptiveThemeVars(targetEl, uiSettings = {}) {
  if (!targetEl || typeof document === 'undefined') return;

  const themeChoice = uiSettings.theme || 'st';
  const minAlpha = Math.min(1, Math.max(0.8, Number(uiSettings.modalOpacity ?? 96) / 100));

  // 若用户显式选择了固定内置主题，也保证不透明度兜底与明暗标记正确
  if (themeChoice === 'cozy' || themeChoice === 'night') {
    targetEl.dataset.theme = themeChoice;
    targetEl.dataset.colorMode = 'dark';
    targetEl.style.removeProperty('--phub-bg');
    targetEl.style.removeProperty('--phub-text');
    targetEl.style.removeProperty('--phub-muted');
    targetEl.style.removeProperty('--phub-surface');
    targetEl.style.removeProperty('--phub-surface-hover');
    targetEl.style.removeProperty('--phub-header-bg');
    targetEl.style.removeProperty('--phub-input-bg');
    targetEl.style.removeProperty('--phub-border');
    targetEl.style.removeProperty('--phub-accent');
    targetEl.style.removeProperty('--phub-accent-ink');
    targetEl.style.removeProperty('--phub-accent-bg');
    return;
  }

  targetEl.dataset.theme = 'st';
  const raw = readHostThemeRaw();
  const parsedText = parseCssColor(raw.bodyColor);
  const parsedBg = parseCssColor(raw.blurTint) || parseCssColor(raw.chatTint);
  const parsedAccent = parseCssColor(raw.quoteColor);
  const parsedBorder = parseCssColor(raw.borderColor);

  // 1. 判定当前酒馆美化是浅色还是深色
  let isLight = false;
  if (parsedText && parsedText.a > 0.2) {
    isLight = getLuminance(parsedText) < 0.45;
  } else if (parsedBg && parsedBg.a > 0.1) {
    isLight = getLuminance(parsedBg) > 0.55;
  }

  targetEl.dataset.colorMode = isLight ? 'light' : 'dark';

  // 2. 计算带不透明度兜底的弹窗实色基底（保留原美化色相，防止 transparent 变纯黑或过度透底）
  const fallbackBase = isLight ? { r: 247, g: 245, b: 249 } : { r: 25, g: 27, b: 35 };
  let solidBg = fallbackBase;
  if (parsedBg && parsedBg.a > 0.03) {
    // 若美化给的背景本身明度与文字冲突（例如透明主题给了一个极浅遮罩但文字也是白色），限制混合权重保护对比度
    const bgLum = getLuminance(parsedBg);
    const saneDirection = isLight ? bgLum > 0.35 : bgLum < 0.65;
    const blendWeight = saneDirection ? Math.min(1, Math.max(0.45, parsedBg.a)) : 0.2;
    solidBg = mixRgb(parsedBg, fallbackBase, blendWeight);
  }
  const effectiveAlpha = Math.max(parsedBg?.a ?? 0, minAlpha);

  // 3. 确保正文文字与背景有足够对比度
  let textRgb = parsedText && parsedText.a > 0.3 ? parsedText : null;
  if (!textRgb) {
    textRgb = isLight ? { r: 34, g: 36, b: 44 } : { r: 235, g: 238, b: 245 };
  } else {
    const textLum = getLuminance(textRgb);
    if (isLight && textLum > 0.5) {
      textRgb = { r: 36, g: 34, b: 42 };
    } else if (!isLight && textLum < 0.45) {
      textRgb = { r: 236, g: 239, b: 246 };
    }
  }

  // 4. 强调色（跟随美化主题色相，同时自动修正浅粉底浅粉字看不清的问题）
  let accentRgb =
    parsedAccent && parsedAccent.a > 0.25
      ? { r: parsedAccent.r, g: parsedAccent.g, b: parsedAccent.b }
      : isLight
        ? { r: 204, g: 98, b: 134 }
        : { r: 122, g: 162, b: 247 };

  const accentLum = getLuminance(accentRgb);
  let accentInkRgb = accentRgb;
  if (isLight && accentLum > 0.42) {
    // 浅色美化下加深强调文字色，保证标签与激活页签清晰醒目
    accentInkRgb = adjustBrightness(accentRgb, -0.36);
  } else if (!isLight && accentLum < 0.28) {
    accentInkRgb = adjustBrightness(accentRgb, 0.38);
  }

  // 5. 派生层级表面色、输入框底色与边框色（绝不硬编码死黑或死白）
  const surfaceRgb = isLight
    ? mixRgb(textRgb, solidBg, 0.045)
    : mixRgb({ r: 255, g: 255, b: 255 }, solidBg, 0.055);
  const surfaceHoverRgb = isLight
    ? mixRgb(textRgb, solidBg, 0.085)
    : mixRgb({ r: 255, g: 255, b: 255 }, solidBg, 0.095);
  const headerRgb = isLight
    ? mixRgb(accentRgb, solidBg, 0.07)
    : mixRgb({ r: 0, g: 0, b: 0 }, solidBg, 0.22);
  const inputRgb = isLight
    ? mixRgb({ r: 255, g: 255, b: 255 }, solidBg, 0.72)
    : mixRgb({ r: 0, g: 0, b: 0 }, solidBg, 0.28);

  let borderCss = `rgba(${textRgb.r}, ${textRgb.g}, ${textRgb.b}, ${isLight ? 0.16 : 0.18})`;
  if (parsedBorder && parsedBorder.a >= 0.18) {
    const borderMixed = mixRgb(parsedBorder, textRgb, 0.7);
    borderCss = `rgba(${borderMixed.r}, ${borderMixed.g}, ${borderMixed.b}, ${Math.max(0.2, parsedBorder.a)})`;
  }

  const s = targetEl.style;
  s.setProperty('--phub-bg', `rgba(${solidBg.r}, ${solidBg.g}, ${solidBg.b}, ${effectiveAlpha.toFixed(2)})`);
  s.setProperty('--phub-text', `rgb(${textRgb.r}, ${textRgb.g}, ${textRgb.b})`);
  s.setProperty('--phub-muted', `rgba(${textRgb.r}, ${textRgb.g}, ${textRgb.b}, ${isLight ? 0.68 : 0.68})`);
  s.setProperty('--phub-surface', `rgba(${surfaceRgb.r}, ${surfaceRgb.g}, ${surfaceRgb.b}, 0.92)`);
  s.setProperty('--phub-surface-hover', `rgba(${surfaceHoverRgb.r}, ${surfaceHoverRgb.g}, ${surfaceHoverRgb.b}, 0.96)`);
  s.setProperty('--phub-header-bg', `rgba(${headerRgb.r}, ${headerRgb.g}, ${headerRgb.b}, 0.95)`);
  s.setProperty('--phub-input-bg', `rgba(${inputRgb.r}, ${inputRgb.g}, ${inputRgb.b}, 0.95)`);
  s.setProperty('--phub-border', borderCss);
  s.setProperty('--phub-accent', `rgb(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b})`);
  s.setProperty('--phub-accent-ink', `rgb(${accentInkRgb.r}, ${accentInkRgb.g}, ${accentInkRgb.b})`);
  s.setProperty('--phub-accent-bg', `rgba(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b}, ${isLight ? 0.15 : 0.18})`);
}
