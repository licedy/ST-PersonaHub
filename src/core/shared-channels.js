/**
 * 柏宝箱 (ST-BaiBai-Tools) / 柏宝书 (ST-BaiBai-Book) 共享副 API 渠道协议适配层
 * 严格遵循 baibai_api_channels 存储键与 st-baibai-api-channels:changed 跨插件同步事件规范，
 * 同时兼容旧版 baibai_book.channels 只读回退。
 */

import {
  BAIBAI_SHARED_CHANNELS_KEY,
  BAIBAI_LEGACY_BOOK_KEY,
  BAIBAI_SHARED_CHANNELS_EVENT,
  BAIBAI_SHARED_SCHEMA_VERSION,
  PLUGIN_FOLDER_NAME,
  PHUB_STATE_CHANGED_EVENT,
} from '../constants.js';
import { getSTContext } from './tavern-adapter.js';

let channelSeq = 0;
let revision = 0;
let lastFingerprint = '';
let listenerBound = false;
let sharedChannelsCache = [];
let sharingMode = 'standalone'; // 'shared' | 'legacy-readonly' | 'standalone'

export function normalizeSharedChannel(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const rawExclude = c.excludeParams;
  const excludeParams = Array.isArray(rawExclude)
    ? rawExclude.filter((item) => typeof item === 'string')
    : typeof rawExclude === 'string'
      ? rawExclude
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];

  return {
    id: typeof c.id === 'string' && c.id ? c.id : `ch_${Date.now()}_${++channelSeq}`,
    name: typeof c.name === 'string' && c.name ? c.name : '新共享渠道',
    url: typeof c.url === 'string' ? c.url : '',
    key: typeof c.key === 'string' ? c.key : '',
    model: typeof c.model === 'string' ? c.model : '',
    temperature:
      typeof c.temperature === 'number' && Number.isFinite(c.temperature) ? c.temperature : 1,
    maxTokens:
      typeof c.maxTokens === 'number' && Number.isFinite(c.maxTokens) ? c.maxTokens : 65535,
    timeoutSec:
      typeof c.timeoutSec === 'number' && Number.isFinite(c.timeoutSec) && c.timeoutSec > 0
        ? Math.floor(c.timeoutSec)
        : 180,
    stream: typeof c.stream === 'boolean' ? c.stream : false,
    prefill: typeof c.prefill === 'boolean' ? c.prefill : true,
    excludeParams,
    reasoningEffort: typeof c.reasoningEffort === 'string' ? c.reasoningEffort.trim() : '',
  };
}

function cloneChannel(ch) {
  return JSON.parse(JSON.stringify(ch));
}

function readSharedStore() {
  const raw = getSTContext()?.extensionSettings?.[BAIBAI_SHARED_CHANNELS_KEY];
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.channels)) {
    return null;
  }
  return {
    schemaVersion: BAIBAI_SHARED_SCHEMA_VERSION,
    revision:
      typeof raw.revision === 'number' && Number.isFinite(raw.revision)
        ? Math.max(0, Math.floor(raw.revision))
        : 0,
    channels: raw.channels.map(normalizeSharedChannel),
  };
}

function readLegacyBookChannels() {
  const raw = getSTContext()?.extensionSettings?.[BAIBAI_LEGACY_BOOK_KEY];
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.channels)) {
    return [];
  }
  return raw.channels.map(normalizeSharedChannel);
}

export function hydrateSharedChannels() {
  const stored = readSharedStore();
  if (stored) {
    revision = Math.max(revision, stored.revision);
    sharedChannelsCache = stored.channels.map(cloneChannel);
    lastFingerprint = JSON.stringify(sharedChannelsCache);
    sharingMode = 'shared';
    return sharedChannelsCache;
  }

  const legacy = readLegacyBookChannels();
  if (legacy.length > 0) {
    sharedChannelsCache = legacy.map(cloneChannel);
    lastFingerprint = JSON.stringify(sharedChannelsCache);
    // 若检测到老版本柏宝书且未升级共享协议，则保持只读兼容，绝不破坏对方旧存储
    const bookApi = globalThis.STBaiBaiBook;
    if (bookApi && bookApi.capabilities?.sharedApiChannels !== true) {
      sharingMode = 'legacy-readonly';
      return sharedChannelsCache;
    }
  }

  sharingMode = 'standalone';
  return sharedChannelsCache;
}

export function initSharedChannelsSync() {
  hydrateSharedChannels();
  if (!listenerBound && typeof window !== 'undefined') {
    listenerBound = true;
    window.addEventListener(BAIBAI_SHARED_CHANNELS_EVENT, () => {
      if (sharingMode === 'legacy-readonly') return;
      const stored = readSharedStore();
      if (!stored) return;
      revision = Math.max(revision, stored.revision);
      const nextFp = JSON.stringify(stored.channels);
      if (nextFp === lastFingerprint) return;
      lastFingerprint = nextFp;
      sharedChannelsCache = stored.channels.map(cloneChannel);
      window.dispatchEvent(
        new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'shared-channels-sync' } })
      );
    });
  }
  return sharedChannelsCache;
}

export function getSharedChannels() {
  hydrateSharedChannels();
  return sharedChannelsCache.map(cloneChannel);
}

export function getSharedChannelById(id) {
  if (!id) return null;
  const list = getSharedChannels();
  return list.find((c) => c.id === id) || null;
}

export function getSharedChannelsMode() {
  return sharingMode;
}

export function canEditSharedChannels() {
  return sharingMode !== 'legacy-readonly';
}

export function upsertSharedChannel(rawChannel) {
  if (!canEditSharedChannels()) {
    throw new Error('当前检测到旧版柏宝书只读渠道模式，请先升级柏宝书或使用本插件内置独立副 API');
  }
  const ctx = getSTContext();
  if (!ctx?.extensionSettings) {
    throw new Error('SillyTavern 扩展设置上下文尚未就绪');
  }
  hydrateSharedChannels();
  const normalized = normalizeSharedChannel(rawChannel);
  const idx = sharedChannelsCache.findIndex((c) => c.id === normalized.id);
  if (idx >= 0) {
    sharedChannelsCache[idx] = normalized;
  } else {
    sharedChannelsCache.push(normalized);
  }

  revision += 1;
  const store = {
    schemaVersion: BAIBAI_SHARED_SCHEMA_VERSION,
    revision,
    channels: sharedChannelsCache.map(cloneChannel),
  };
  ctx.extensionSettings[BAIBAI_SHARED_CHANNELS_KEY] = store;
  lastFingerprint = JSON.stringify(store.channels);
  sharingMode = 'shared';
  ctx.saveSettingsDebounced?.();

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(BAIBAI_SHARED_CHANNELS_EVENT, {
        detail: { revision, source: PLUGIN_FOLDER_NAME },
      })
    );
    window.dispatchEvent(
      new CustomEvent(PHUB_STATE_CHANGED_EVENT, { detail: { reason: 'shared-channel-saved' } })
    );
  }
  return normalized;
}
