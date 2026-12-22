/**
 * 分块 Diff 对比合并引擎（用于 AI 润色/重写人设后的逐块选择性采纳）
 */

import { computeLineDiff } from '../tweaker/patch-engine.js';

/**
 * 将行级 LCS 差异聚合为连续的「未改动块 (same)」与「变更块 (change)」
 * - 自动过滤纯空行增删噪音
 * - 为每个真实变更块分配连续递增序号 changeNo (1, 2, 3...)
 * - 对超过 6 行的未改动块默认开启折叠预览 (collapsed: true)，保持对比界面紧凑清爽
 */
export function buildInteractiveDiffBlocks(oldText, newText) {
  const lineChunks = computeLineDiff(oldText, newText);
  const blocks = [];
  let blockId = 0;
  let changeNo = 0;

  let i = 0;
  while (i < lineChunks.length) {
    if (lineChunks[i].type === 'same') {
      const lines = [];
      while (i < lineChunks.length && lineChunks[i].type === 'same') {
        lines.push(lineChunks[i].text);
        i += 1;
      }
      blocks.push({
        id: `same_${++blockId}`,
        kind: 'same',
        lines,
        collapsed: lines.length > 6,
      });
    } else {
      const removedLines = [];
      const addedLines = [];
      while (i < lineChunks.length && lineChunks[i].type !== 'same') {
        if (lineChunks[i].type === 'removed') {
          removedLines.push(lineChunks[i].text);
        } else if (lineChunks[i].type === 'added') {
          addedLines.push(lineChunks[i].text);
        }
        i += 1;
      }

      // 若该变更块仅仅是空行数量变化（无任何实质文字改动），直接归入未改动空行，避免产生空白框
      const hasRealRemoved = removedLines.some((l) => l.trim().length > 0);
      const hasRealAdded = addedLines.some((l) => l.trim().length > 0);
      if (!hasRealRemoved && !hasRealAdded) {
        blocks.push({
          id: `same_${++blockId}`,
          kind: 'same',
          lines: addedLines,
          collapsed: false,
        });
      } else {
        changeNo += 1;
        blocks.push({
          id: `chg_${++blockId}`,
          changeNo,
          kind: 'change',
          removedLines,
          addedLines,
          accepted: true,
        });
      }
    }
  }
  return blocks;
}

/**
 * 根据用户在各个变更块上的采纳/拒绝状态，拼装最终合并文本
 */
export function assembleMergedTextFromBlocks(blocks) {
  const outputLines = [];
  for (const block of blocks) {
    if (block.kind === 'same') {
      outputLines.push(...block.lines);
    } else if (block.accepted) {
      outputLines.push(...block.addedLines);
    } else {
      outputLines.push(...block.removedLines);
    }
  }
  return outputLines.join('\n');
}
