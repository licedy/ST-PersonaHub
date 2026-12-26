/**
 * 纯原生 Persona 微调补丁计算引擎与 LCS 行级差异算法
 * 零外部依赖（无需 lodash / klona / zod），支持 append / prepend / delete / replace、正则表达式与酒馆宏展开。
 */

import { expandMacros } from '../core/tavern-adapter.js';

export function escapeRegExpLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parsePatchRegExp(patternStr) {
  if (!patternStr || typeof patternStr !== 'string') return null;
  try {
    const slashMatch = patternStr.match(/^\/(.+)\/([gimsuy]*)$/);
    if (slashMatch) {
      const flags = slashMatch[2].includes('g') ? slashMatch[2] : `${slashMatch[2]}g`;
      return new RegExp(slashMatch[1], flags);
    }
    return new RegExp(escapeRegExpLiteral(patternStr), 'g');
  } catch {
    return null;
  }
}

export function resolveBindingPatches(binding, library = []) {
  if (!binding || !Array.isArray(binding.patches)) return [];
  const resolved = [];

  for (const bound of binding.patches) {
    if (!bound || typeof bound !== 'object') continue;
    if (bound.source === 'inline' && bound.patch) {
      resolved.push({
        type: bound.patch.type || 'append',
        enabled: bound.patch.enabled !== false,
        value: bound.patch.value || '',
        replacement: bound.patch.replacement ?? '',
        use_regex: Boolean(bound.patch.use_regex),
        label: bound.patch.label || '',
      });
    } else if (bound.source === 'library' && bound.entry_id) {
      const entry = library.find((item) => item.id === bound.entry_id);
      if (entry && entry.patch) {
        resolved.push({
          type: entry.patch.type || 'append',
          enabled: bound.enabled !== false && entry.patch.enabled !== false,
          value: entry.patch.value || '',
          replacement: entry.patch.replacement ?? '',
          use_regex: Boolean(entry.patch.use_regex),
          label: entry.name || entry.patch.label || '',
        });
      }
    }
  }
  return resolved;
}

export function applySinglePatch(currentText, patch) {
  if (!patch || !patch.enabled || !patch.value) return currentText;

  switch (patch.type) {
    case 'append':
      return currentText
        ? `${currentText}\n${expandMacros(patch.value)}`
        : expandMacros(patch.value);

    case 'prepend':
      return currentText
        ? `${expandMacros(patch.value)}\n${currentText}`
        : expandMacros(patch.value);

    case 'delete': {
      if (patch.use_regex) {
        const regex = parsePatchRegExp(patch.value);
        return regex ? currentText.replace(regex, '') : currentText;
      }
      const target = expandMacros(patch.value);
      return target ? currentText.split(target).join('') : currentText;
    }

    case 'replace': {
      const replacementText = expandMacros(patch.replacement || '');
      if (patch.use_regex) {
        const regex = parsePatchRegExp(patch.value);
        return regex ? currentText.replace(regex, replacementText) : currentText;
      }
      const target = expandMacros(patch.value);
      return target ? currentText.split(target).join(replacementText) : currentText;
    }

    default:
      return currentText;
  }
}

export function applyPatchList(baseText, resolvedPatches) {
  return resolvedPatches.reduce((acc, patch) => applySinglePatch(acc, patch), baseText);
}

/**
 * 按「角色级补丁 -> 聊天级补丁」顺序计算最终发往模型的 Persona 文本
 */
export function computePatchedPersona(
  expandedBasePersona,
  charName,
  chatId,
  tweakerConfig,
  options = {}
) {
  if (!tweakerConfig || tweakerConfig.enabled === false) {
    return expandedBasePersona;
  }
  if (!charName) return expandedBasePersona;

  const charBinding = options.skipCharPatches ? null : tweakerConfig.characters?.[charName];
  const chatKey = chatId ? `${charName}::${chatId}` : '';
  const chatBinding = chatKey ? tweakerConfig.chats?.[chatKey] : null;
  const library = Array.isArray(tweakerConfig.library) ? tweakerConfig.library : [];

  let result = expandedBasePersona || '';
  if (charBinding) {
    result = applyPatchList(result, resolveBindingPatches(charBinding, library));
  }
  if (chatBinding) {
    result = applyPatchList(result, resolveBindingPatches(chatBinding, library));
  }
  return result;
}

export function countEnabledPatches(binding, library = []) {
  return resolveBindingPatches(binding, library).filter((p) => p.enabled && p.value).length;
}

/**
 * 行级 LCS 差异计算（供微调预览与生成润色对比共用）
 */
export function computeLineDiff(oldText = '', newText = '') {
  const oldLines = String(oldText).replace(/\r\n/g, '\n').split('\n');
  const newLines = String(newText).replace(/\r\n/g, '\n').split('\n');
  const oldTrimmed = oldLines.map((l) => l.trimEnd());
  const newTrimmed = newLines.map((l) => l.trimEnd());
  const m = oldLines.length;
  const n = newLines.length;

  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      if (oldTrimmed[i - 1] === newTrimmed[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = dp[i - 1][j] >= dp[i][j - 1] ? dp[i - 1][j] : dp[i][j - 1];
      }
    }
  }

  const lcs = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (oldTrimmed[i - 1] === newTrimmed[j - 1]) {
      lcs.unshift(newTrimmed[j - 1]);
      i -= 1;
      j -= 1;
    } else if (dp[i - 1][j] > dp[i][j - 1]) {
      i -= 1;
    } else {
      j -= 1;
    }
  }

  const chunks = [];
  let oi = 0;
  let ni = 0;
  let li = 0;

  while (oi < m || ni < n) {
    if (
      li < lcs.length &&
      oi < m &&
      ni < n &&
      oldTrimmed[oi] === lcs[li] &&
      newTrimmed[ni] === lcs[li]
    ) {
      chunks.push({ type: 'same', text: newLines[ni] });
      oi += 1;
      ni += 1;
      li += 1;
    } else if (oi < m && (li >= lcs.length || oldTrimmed[oi] !== lcs[li])) {
      chunks.push({ type: 'removed', text: oldLines[oi] });
      oi += 1;
    } else if (ni < n && (li >= lcs.length || newTrimmed[ni] !== lcs[li])) {
      chunks.push({ type: 'added', text: newLines[ni] });
      ni += 1;
    }
  }

  return chunks;
}
