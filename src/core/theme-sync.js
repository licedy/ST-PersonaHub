/**
 * 自适应跟随酒馆美化主题与同源柔和表面取色引擎
 *
 * 核心设计准则：
 * 1. 严格跟随宿主酒馆当前美化的真实色相（文字色、引用强调色、边框色、输入框/面板底色），绝不凭空硬编码突兀的粉红或艳蓝；
 * 2. 名片信息框（--phub-card-tint）与展开前的人设正文编辑框（--phub-editor-tint）严格采用【同源 RGB 颜色】：
 *    - 优先从当前酒馆美化（原生输入框 #persona_description / .text_pole 或 --SmartThemeChatTintColor）提取柔和表面色；
 *    - 若宿主未提供合适表面色，则自动回退至百搭半透明纯白；
 *    - 浓度严格控制在 20%~30% 区间（名片框约 25%，下方展开前输入框同色但更清透约 15%），消除突兀凹凸反差，保持通体视觉和谐；
 * 3. 修复宿主实色深边框（alpha=1）直接透传导致满屏粗重黑框/棕框的问题，统一收敛为纤细信笺线框与柔和微虚线。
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

  // 其它 CSS 颜色表达式（hsl/oklch/命名色）借助离屏 1x1 Canvas 解析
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

function rgbDistance(a, b) {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function readHostThemeRaw() {
  if (typeof document === 'undefined') return {};
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = document.body ? getComputedStyle(document.body) : rootStyle;
  const drawerEl =
    document.querySelector('#PersonaManagement.drawer-content, .drawer-content, #user_settings_block') ||
    null;
  const drawerStyle = drawerEl ? getComputedStyle(drawerEl) : null;

  // 采样酒馆原生输入框（如 #persona_description 或 .text_pole）在当前美化下的真实填充色
  const nativeInputEl =
    document.querySelector('#persona_description, #send_textarea, input.text_pole, textarea.text_pole') ||
    null;
  const nativeInputStyle = nativeInputEl ? getComputedStyle(nativeInputEl) : null;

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
    borderColor:
      pickVar('--SmartThemeBorderColor') ||
      (nativeInputStyle ? nativeInputStyle.borderTopColor : '') ||
      '',
    quoteColor:
      pickVar('--SmartThemeQuoteColor') ||
      pickVar('--SmartThemeEmColor') ||
      pickVar('--SmartThemeUnderlineColor') ||
      '',
    nativeInputBg: nativeInputStyle ? nativeInputStyle.backgroundColor : '',
  };
}

const CUSTOM_VAR_LIST = [
  '--phub-bg',
  '--phub-text',
  '--phub-muted',
  '--phub-subtle',
  '--phub-surface',
  '--phub-surface-hover',
  '--phub-header-bg',
  '--phub-input-bg',
  '--phub-card-tint',
  '--phub-editor-tint',
  '--phub-border',
  '--phub-border-soft',
  '--phub-line-dashed',
  '--phub-sep',
  '--phub-accent',
  '--phub-accent-ink',
  '--phub-accent-bg',
];

let cachedThemeResult = null;
const THEME_CACHE_TTL_MS = 1500;

export function invalidateAdaptiveThemeCache() {
  cachedThemeResult = null;
}

function applyThemeVarsMap(targetEl, colorMode, varsMap) {
  targetEl.dataset.theme = 'st';
  targetEl.dataset.colorMode = colorMode;
  const s = targetEl.style;
  for (const [prop, val] of Object.entries(varsMap)) {
    s.setProperty(prop, val);
  }
}

/**
 * 为目标节点（弹窗容器或宿主根元素）计算并注入和谐同源的自适应 CSS 变量
 */
export function applyAdaptiveThemeVars(targetEl, uiSettings = {}) {
  if (!targetEl || typeof document === 'undefined') return;

  const themeChoice = uiSettings.theme || 'st';
  const minAlpha = Math.min(1, Math.max(0.8, Number(uiSettings.modalOpacity ?? 96) / 100));

  // 若用户显式选择了固定内置主题，清除内联覆盖以沿用 base.css 对应预设
  if (themeChoice === 'cozy' || themeChoice === 'night') {
    targetEl.dataset.theme = themeChoice;
    targetEl.dataset.colorMode = 'dark';
    for (const prop of CUSTOM_VAR_LIST) {
      targetEl.style.removeProperty(prop);
    }
    return;
  }

  const now = Date.now();
  if (
    cachedThemeResult &&
    cachedThemeResult.minAlpha === minAlpha &&
    now - cachedThemeResult.ts < THEME_CACHE_TTL_MS
  ) {
    applyThemeVarsMap(targetEl, cachedThemeResult.colorMode, cachedThemeResult.vars);
    return;
  }

  const raw = readHostThemeRaw();
  const parsedText = parseCssColor(raw.bodyColor);
  const parsedBg = parseCssColor(raw.blurTint) || parseCssColor(raw.chatTint);
  const parsedChatTint = parseCssColor(raw.chatTint);
  const parsedAccent = parseCssColor(raw.quoteColor);
  const parsedBorder = parseCssColor(raw.borderColor);
  const parsedNativeInput = parseCssColor(raw.nativeInputBg);

  // 1. 判定当前酒馆美化是浅色还是深色
  let isLight = false;
  if (parsedText && parsedText.a > 0.2) {
    isLight = getLuminance(parsedText) < 0.48;
  } else if (parsedBg && parsedBg.a > 0.1) {
    isLight = getLuminance(parsedBg) > 0.55;
  }

  const colorMode = isLight ? 'light' : 'dark';

  // 2. 计算带不透明度兜底的面板基底（保留原美化暖/冷色相，绝不偏紫或偏粉）
  const fallbackBase = isLight ? { r: 247, g: 245, b: 243 } : { r: 24, g: 26, b: 33 };
  let solidBg = fallbackBase;
  if (parsedBg && parsedBg.a > 0.03) {
    const bgLum = getLuminance(parsedBg);
    const saneDirection = isLight ? bgLum > 0.35 : bgLum < 0.65;
    const blendWeight = saneDirection ? Math.min(1, Math.max(0.5, parsedBg.a)) : 0.2;
    solidBg = mixRgb(parsedBg, fallbackBase, blendWeight);
  }
  const effectiveAlpha = Math.max(parsedBg?.a ?? 0, minAlpha);
  const solidBgLum = getLuminance(solidBg);

  // 3. 确保正文文字与背景有足够对比度，并保留原美化文字色温（如暖棕灰/冷石板灰）
  let textRgb = parsedText && parsedText.a > 0.3 ? parsedText : null;
  if (!textRgb) {
    textRgb = isLight ? { r: 44, g: 40, b: 38 } : { r: 235, g: 238, b: 244 };
  } else {
    const textLum = getLuminance(textRgb);
    if (isLight && textLum > 0.52) {
      textRgb = adjustBrightness(textRgb, -0.45);
    } else if (!isLight && textLum < 0.45) {
      textRgb = adjustBrightness(textRgb, 0.45);
    }
  }

  // 4. 强调色：100% 跟随当前美化自身的引用色/边框色/主字色相，彻底剔除突兀的硬编码粉色兜底！
  let accentRgb = null;
  if (parsedAccent && parsedAccent.a > 0.2) {
    const accLum = getLuminance(parsedAccent);
    // 排除纯白/纯黑无效强调色
    if (!(isLight && accLum > 0.9) && !(!isLight && accLum < 0.06)) {
      accentRgb = { r: parsedAccent.r, g: parsedAccent.g, b: parsedAccent.b };
    }
  }
  if (!accentRgb && parsedBorder && parsedBorder.a > 0.12) {
    accentRgb = mixRgb(parsedBorder, textRgb, 0.45);
  }
  if (!accentRgb) {
    // 若美化既无 QuoteColor 也无有色边框，直接从当前美化正文色柔和派生同色系深浅强调，绝不乱塞异色
    accentRgb = isLight
      ? mixRgb(textRgb, solidBg, 0.76)
      : mixRgb(textRgb, { r: 255, g: 255, b: 255 }, 0.2);
  }

  const accentLum = getLuminance(accentRgb);
  let accentInkRgb = accentRgb;
  if (isLight && accentLum > 0.44) {
    accentInkRgb = adjustBrightness(accentRgb, -0.32);
  } else if (!isLight && accentLum < 0.3) {
    accentInkRgb = adjustBrightness(accentRgb, 0.34);
  }

  // 5. 提取同源柔和表面基底色（供顶部信笺名片框与下方未展开输入框共用同一 RGB，浓度 20%~30% / 15%~16%）
  //    优先取美化中原生输入框或 ChatTint 的柔和色；取不到合适颜色时回退至百搭半透明纯白
  let sharedTintRgb = { r: 255, g: 255, b: 255 };
  let cardAlpha = isLight ? 0.26 : 0.065;
  let editorAlpha = isLight ? 0.15 : 0.038;

  const pickHarmoniousTint = () => {
    const candidates = [parsedNativeInput, parsedChatTint];
    for (const cand of candidates) {
      if (!cand || cand.a < 0.04) continue;
      // 若候选本身就是纯白微透（如 rgba(255,255,255,0.3)），直接使用百搭半透明纯白即可
      if (cand.r >= 250 && cand.g >= 250 && cand.b >= 250) {
        return {
          rgb: { r: 255, g: 255, b: 255 },
          cAlpha: isLight ? 0.26 : 0.065,
          eAlpha: isLight ? 0.15 : 0.038,
        };
      }
      const visualRgb = cand.a < 0.98 ? mixRgb(cand, solidBg, cand.a) : cand;
      const vLum = getLuminance(visualRgb);
      const dist = rgbDistance(visualRgb, solidBg);
      if (isLight) {
        // 浅色主题：候选表面需处于柔和浅色区间（>=0.56，排除深色残影）且与抽屉底色存在真实色阶差（>=7）
        if (vLum >= 0.56 && dist >= 7) {
          return {
            rgb: { r: visualRgb.r, g: visualRgb.g, b: visualRgb.b },
            cAlpha: 0.26,
            eAlpha: 0.16,
          };
        }
      } else {
        // 深色主题：候选表面需处于柔和深色区间（0.03~0.42）且与抽屉底色有可辨识色差（>=8）
        if (vLum >= 0.03 && vLum <= 0.42 && dist >= 8) {
          // 若候选比深色底更黑，微提一点点亮度防止视觉深陷，保持平顺柔和
          const safeDarkTint =
            vLum < solidBgLum
              ? mixRgb(visualRgb, { r: 255, g: 255, b: 255 }, 0.12)
              : visualRgb;
          return {
            rgb: { r: safeDarkTint.r, g: safeDarkTint.g, b: safeDarkTint.b },
            cAlpha: 0.25,
            eAlpha: 0.15,
          };
        }
      }
    }
    return null;
  };

  const matchedTint = pickHarmoniousTint();
  if (matchedTint) {
    sharedTintRgb = matchedTint.rgb;
    cardAlpha = matchedTint.cAlpha;
    editorAlpha = matchedTint.eAlpha;
  } else if (isLight && solidBgLum > 0.97) {
    // 仅当宿主底色本身已接近纯白（>0.97）且取不到美化表面色时，为百搭微透白注入极淡宿主字色色温避免白上叠白隐形
    sharedTintRgb = mixRgb(textRgb, { r: 255, g: 255, b: 255 }, 0.12);
    cardAlpha = 0.25;
    editorAlpha = 0.15;
  }

  // 6. 派生常规表单/悬浮层与纤细线框（严格限制边框不透明度在 0.11~0.16，彻底告别粗重深框）
  const surfaceRgb = isLight
    ? mixRgb(sharedTintRgb, solidBg, 0.26)
    : mixRgb({ r: 255, g: 255, b: 255 }, solidBg, 0.045);
  const surfaceHoverRgb = isLight
    ? mixRgb(textRgb, solidBg, 0.055)
    : mixRgb({ r: 255, g: 255, b: 255 }, solidBg, 0.08);
  const headerRgb = isLight
    ? mixRgb(sharedTintRgb, solidBg, 0.22)
    : mixRgb({ r: 0, g: 0, b: 0 }, solidBg, 0.16);
  // 弹窗全屏放大编辑或常规二级输入框使用的稳态底色（同源色相）
  const inputRgb = isLight
    ? mixRgb(sharedTintRgb, solidBg, 0.32)
    : mixRgb({ r: 0, g: 0, b: 0 }, solidBg, 0.22);

  const lineBaseRgb =
    parsedBorder && parsedBorder.a >= 0.08
      ? mixRgb(parsedBorder, textRgb, 0.45)
      : textRgb;

  const borderAlpha = isLight ? 0.125 : 0.135;
  const borderSoftAlpha = isLight ? 0.085 : 0.095;
  const dashedAlpha = isLight ? 0.155 : 0.165;
  const sepAlpha = isLight ? 0.21 : 0.19;

  const vars = {
    '--phub-bg': `rgba(${solidBg.r}, ${solidBg.g}, ${solidBg.b}, ${effectiveAlpha.toFixed(2)})`,
    '--phub-text': `rgb(${textRgb.r}, ${textRgb.g}, ${textRgb.b})`,
    '--phub-muted': `rgba(${textRgb.r}, ${textRgb.g}, ${textRgb.b}, 0.64)`,
    '--phub-subtle': `rgba(${textRgb.r}, ${textRgb.g}, ${textRgb.b}, 0.45)`,
    '--phub-surface': `rgba(${surfaceRgb.r}, ${surfaceRgb.g}, ${surfaceRgb.b}, 0.88)`,
    '--phub-surface-hover': `rgba(${surfaceHoverRgb.r}, ${surfaceHoverRgb.g}, ${surfaceHoverRgb.b}, 0.92)`,
    '--phub-header-bg': `rgba(${headerRgb.r}, ${headerRgb.g}, ${headerRgb.b}, 0.92)`,
    '--phub-input-bg': `rgba(${inputRgb.r}, ${inputRgb.g}, ${inputRgb.b}, 0.92)`,
    '--phub-card-tint': `rgba(${sharedTintRgb.r}, ${sharedTintRgb.g}, ${sharedTintRgb.b}, ${cardAlpha.toFixed(3)})`,
    '--phub-editor-tint': `rgba(${sharedTintRgb.r}, ${sharedTintRgb.g}, ${sharedTintRgb.b}, ${editorAlpha.toFixed(3)})`,
    '--phub-border': `rgba(${lineBaseRgb.r}, ${lineBaseRgb.g}, ${lineBaseRgb.b}, ${borderAlpha})`,
    '--phub-border-soft': `rgba(${lineBaseRgb.r}, ${lineBaseRgb.g}, ${lineBaseRgb.b}, ${borderSoftAlpha})`,
    '--phub-line-dashed': `rgba(${lineBaseRgb.r}, ${lineBaseRgb.g}, ${lineBaseRgb.b}, ${dashedAlpha})`,
    '--phub-sep': `rgba(${lineBaseRgb.r}, ${lineBaseRgb.g}, ${lineBaseRgb.b}, ${sepAlpha})`,
    '--phub-accent': `rgb(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b})`,
    '--phub-accent-ink': `rgb(${accentInkRgb.r}, ${accentInkRgb.g}, ${accentInkRgb.b})`,
    '--phub-accent-bg': `rgba(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b}, ${isLight ? 0.11 : 0.14})`,
  };

  cachedThemeResult = {
    minAlpha,
    colorMode,
    vars,
    ts: now,
  };
  applyThemeVarsMap(targetEl, colorMode, vars);
}
