/**
 * 世界书（World Info / Lorebook）检测与一键人设条目同步
 * 优先走酒馆原生接口 (/scripts/world-info.js 或 /api/worldinfo/get & edit)，
 * 若用户同时装有 TavernHelper 也可无缝兼容，不强制依赖任何前置插件。
 */

import { getSTContext, getCurrentCharacterCardSummary, getNativePersonasSnapshot } from '../core/tavern-adapter.js';

export async function listAvailableWorldBooks() {
  const books = new Set();

  // 1. 从页面原生世界书下拉列表读取（无网络开销，兼容所有桌面/移动 WebView）
  if (typeof document !== 'undefined') {
    const selects = document.querySelectorAll('#world_info option, #character_world option, #persona_lorebook option');
    for (const opt of selects) {
      const val = (opt.textContent || opt.value || '').trim();
      if (val && !val.startsWith('---') && val.toLowerCase() !== 'none') {
        books.add(val);
      }
    }
  }

  // 2. 尝试通过原生 world-info 模块读取 world_names
  try {
    const wiMod = await import('/scripts/world-info.js');
    if (Array.isArray(wiMod.world_names)) {
      for (const name of wiMod.world_names) {
        if (typeof name === 'string' && name.trim()) {
          books.add(name.trim());
        }
      }
    }
  } catch {
    // ignore
  }

  // 3. 检测当前角色绑定的主世界书与当前人设绑定的世界书
  const charSummary = getCurrentCharacterCardSummary();
  const ctx = getSTContext();
  const chObj =
    ctx?.characterId !== undefined && ctx?.characterId !== null && ctx?.characterId !== ''
      ? ctx?.characters?.[Number(ctx.characterId)]
      : null;
  const charBook = chObj?.data?.extensions?.world || '';
  if (charBook) books.add(charBook);

  const personaBook = getNativePersonasSnapshot().items.find((p) => p.isActive)?.lorebook || '';
  if (personaBook) books.add(personaBook);

  return {
    books: [...books].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    recommendedBook: personaBook || charBook || [...books][0] || '',
    charBook,
    personaBook,
  };
}

/**
 * 将当前人设内容作为常驻/关键词条目写入指定世界书
 */
export async function syncPersonaToWorldBook({ bookName, personaName, content, constant = true }) {
  if (!bookName || !bookName.trim()) {
    throw new Error('请先选择目标世界书');
  }
  if (!content || !content.trim()) {
    throw new Error('待同步的人设内容不能为空');
  }

  const cleanBook = bookName.trim();
  const cleanName = (personaName || 'User').trim();
  const entryComment = `[User人设] ${cleanName}`;
  const keywords = [cleanName, '{{user}}'].filter(Boolean);

  // 1. 优先使用酒馆原生 /api/worldinfo/get 与 /api/worldinfo/edit
  const ctx = getSTContext();
  if (ctx && typeof ctx.getRequestHeaders === 'function') {
    const getRes = await fetch('/api/worldinfo/get', {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify({ name: cleanBook }),
    });

    if (getRes.ok) {
      const bookData = await getRes.json();
      const entries = bookData && typeof bookData.entries === 'object' && bookData.entries ? bookData.entries : {};

      // 查找是否已有同名 [User人设] 条目，若有则原地更新，避免重复堆叠
      let targetUid = null;
      for (const [uid, entry] of Object.entries(entries)) {
        if (entry && entry.comment === entryComment) {
          targetUid = uid;
          break;
        }
      }

      if (targetUid === null) {
        const numericKeys = Object.keys(entries)
          .map((k) => Number(k))
          .filter((n) => Number.isFinite(n));
        targetUid = String(numericKeys.length > 0 ? Math.max(...numericKeys) + 1 : 0);
        entries[targetUid] = {
          uid: Number(targetUid),
          key: keywords,
          keysecondary: [],
          comment: entryComment,
          content: content.trim(),
          constant: Boolean(constant),
          selective: true,
          order: 100,
          position: 0,
          disable: false,
          excludeRecursion: true,
          preventRecursion: true,
          probability: 100,
          useProbability: true,
        };
      } else {
        entries[targetUid].content = content.trim();
        entries[targetUid].key = keywords;
        entries[targetUid].constant = Boolean(constant);
        entries[targetUid].disable = false;
      }

      const saveRes = await fetch('/api/worldinfo/edit', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ name: cleanBook, data: { ...bookData, entries } }),
      });

      if (!saveRes.ok) {
        const errText = await saveRes.text().catch(() => '');
        throw new Error(`写入世界书失败 (${saveRes.status})：${errText.slice(0, 160)}`);
      }

      return { updatedExisting: true, entryComment, bookName: cleanBook };
    }
  }

  // 2. 兼容回退：若宿主存在 TavernHelper createOrReplaceWorldbookEntries 接口
  if (typeof globalThis.TavernHelper?.createWorldbookEntries === 'function') {
    await globalThis.TavernHelper.createWorldbookEntries(cleanBook, [
      {
        name: entryComment,
        enabled: true,
        strategy: { type: constant ? 'constant' : 'selective', keys: keywords },
        content: content.trim(),
      },
    ]);
    return { updatedExisting: false, entryComment, bookName: cleanBook };
  }

  throw new Error('当前环境无法读取世界书接口，请确认已创建至少一本世界书');
}
