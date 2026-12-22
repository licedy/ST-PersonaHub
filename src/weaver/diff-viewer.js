/**
 * 分块 Diff 对比合并引擎（用于 AI 润色/重写人设后的逐块选择性采纳）
 */

import { computeLineDiff } from '../tweaker/patch-engine.js';

/**
 * 将行级 LCS 差异聚合为连续的「未改动块 (same)」与「变更块 (change)」
 */
export function buildInteractiveDiffBlocks(oldText, newText) {
  const lineChunks = computeLineDiff(oldText, newText);
  const blocks = [];
  let blockId = 0;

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
      blocks.push({
        id: `chg_${++blockId}`,
        kind: 'change',
        removedLines,
        addedLines,
        accepted: true, // 默认采纳新润色结果，用户可点击切换保留原文
      });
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
