/**
 * 多通道 LLM 请求客户端
 * 支持三类通道：
 * 1. 'main'    — 跟随酒馆当前主对话 API（context.generateRaw）
 * 2. 'shared'  — 复用柏宝箱 / 柏宝书共享渠道（baibai_api_channels）
 * 3. 'builtin' — 使用本插件内置独立副 API
 *
 * 副 API 请求优先走酒馆原生 /api/backends/chat-completions/generate 转发（零跨域、支持 SSE 流式与 reasoning_effort 透传）；
 * 若运行在无该端点的特殊精简客户端环境下（返回 404），自动平滑回退至标准 OpenAI /chat/completions 直连请求。
 */

import { getSTContext } from './tavern-adapter.js';
import { getSettings } from './storage.js';
import { getSharedChannelById, getSharedChannels } from './shared-channels.js';

const ST_GENERATE_URL = '/api/backends/chat-completions/generate';
const ST_STATUS_URL = '/api/backends/chat-completions/status';
const DEFAULT_TIMEOUT_SEC = 180;

export class PhubApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'PhubApiError';
    this.status = status;
  }
}

export function normalizeEndpointUrl(url) {
  const val = String(url || '').trim().replace(/\/+$/, '');
  if (!val) return '';
  if (/\/chat\/completions$/i.test(val)) {
    return val.replace(/\/chat\/completions$/i, '');
  }
  if (/^https?:\/\/[^/?#]+$/i.test(val)) {
    return `${val}/v1`;
  }
  return val;
}

function alternateEndpointUrl(url) {
  return /\/v1$/i.test(url) ? url.replace(/\/v1$/i, '') : `${url}/v1`;
}

async function withTimeout(timeoutSec, externalSignal, task) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();

  if (externalSignal?.aborted) {
    abort();
  } else if (externalSignal) {
    externalSignal.addEventListener('abort', abort, { once: true });
  }

  const sec = Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.floor(timeoutSec) : DEFAULT_TIMEOUT_SEC;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(2000, sec * 1000));

  try {
    return await task(controller.signal);
  } catch (err) {
    if (timedOut) {
      throw new PhubApiError(`API 请求超时（>${sec}秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abort);
  }
}

function extractCompletionContent(data) {
  return String(
    data?.choices?.[0]?.message?.content ??
      data?.choices?.[0]?.text ??
      data?.content ??
      ''
  ).trim();
}

async function readSseStream(response, onDelta) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = extractCompletionContent(await response.json().catch(() => null));
    if (text && typeof onDelta === 'function') onDelta(text, text);
    return text;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload);
        if (parsed?.error) {
          throw new PhubApiError(parsed.error.message || '副 API 流式返回错误');
        }
        const delta =
          parsed?.choices?.[0]?.delta?.content ??
          parsed?.choices?.[0]?.message?.content ??
          parsed?.choices?.[0]?.text;
        if (typeof delta === 'string' && delta) {
          fullText += delta;
          if (typeof onDelta === 'function') {
            onDelta(delta, fullText);
          }
        }
      } catch (err) {
        if (err instanceof PhubApiError) throw err;
      }
    }
  }
  return fullText.trim();
}

/**
 * 构造与柏宝箱 / 柏宝书一致的 SillyTavern 后端代理请求体
 */
export function buildSTProxyRequestBody(channel, messages, reverseProxy, resolvedMaxTokens) {
  const effort = String(channel.reasoningEffort || '').trim();
  const common = {
    model: channel.model,
    messages,
    temperature: channel.temperature ?? 0.8,
    max_tokens: resolvedMaxTokens ?? channel.maxTokens ?? 65535,
    stream: Boolean(channel.stream),
    presence_penalty: 0,
    frequency_penalty: 0,
  };

  const body = effort
    ? {
        chat_completion_source: 'custom',
        custom_url: reverseProxy,
        custom_include_headers: JSON.stringify({
          Authorization: `Bearer ${channel.key || ''}`,
        }),
        custom_include_body: JSON.stringify({
          reasoning_effort: effort,
        }),
        ...common,
      }
    : {
        chat_completion_source: 'openai',
        reverse_proxy: reverseProxy,
        proxy_password: channel.key || '',
        ...common,
      };

  for (const param of channel.excludeParams || []) {
    const k = String(param || '').trim();
    if (k) delete body[k];
  }
  return body;
}

async function requestChannelAtUrl(channel, messages, baseUrl, options = {}) {
  const { signal, onDelta, minMaxTokens = 0 } = options;
  const ctx = getSTContext();

  if (!String(channel.url || '').trim() || !String(channel.model || '').trim()) {
    throw new PhubApiError('副 API 渠道尚未填写完整的 API 地址或模型名称');
  }

  const finalMessages =
    channel.prefill === false && messages.at(-1)?.role === 'assistant'
      ? messages.slice(0, -1)
      : messages;

  const baseMax = Number(channel.maxTokens) > 0 ? Math.floor(Number(channel.maxTokens)) : 65535;
  const targetMaxTokens = minMaxTokens > baseMax ? minMaxTokens : baseMax;
  const effectiveTimeout =
    minMaxTokens > 0 ? Math.max(Number(channel.timeoutSec) || 180, 300) : channel.timeoutSec;

  const executeWithMaxTokens = (maxTok) =>
    withTimeout(effectiveTimeout, signal, async (reqSignal) => {
      // 1. 优先走酒馆原生 /api/backends/chat-completions/generate 转发
      if (ctx && typeof ctx.getRequestHeaders === 'function') {
        const stBody = buildSTProxyRequestBody(channel, finalMessages, baseUrl, maxTok);
        const res = await fetch(ST_GENERATE_URL, {
          method: 'POST',
          headers: ctx.getRequestHeaders(),
          body: JSON.stringify(stBody),
          signal: reqSignal,
        });

        if (res.ok) {
          const content = channel.stream
            ? await readSseStream(res, onDelta)
            : extractCompletionContent(await res.json());
          if (!content) throw new PhubApiError('副 API 返回内容为空');
          return content;
        }

        if (res.status !== 404) {
          const errText = await res.text().catch(() => '');
          throw new PhubApiError(
            `副 API 请求失败 (${res.status})：${errText.slice(0, 260)}`,
            res.status
          );
        }
      }

      // 2. 纯 WebView 直连兜底（当宿主不含 /api/backends/chat-completions/generate 时）
      const directBody = {
        model: channel.model,
        messages: finalMessages,
        temperature: channel.temperature ?? 0.8,
        max_tokens: maxTok,
        stream: Boolean(channel.stream),
      };
      if (channel.reasoningEffort) {
        directBody.reasoning_effort = channel.reasoningEffort;
      }
      const headers = { 'Content-Type': 'application/json' };
      if (channel.key) {
        headers.Authorization = `Bearer ${channel.key}`;
      }

      const directRes = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(directBody),
        signal: reqSignal,
      });
      if (!directRes.ok) {
        const errText = await directRes.text().catch(() => '');
        throw new PhubApiError(
          `直连副 API 请求失败 (${directRes.status})：${errText.slice(0, 260)}`,
          directRes.status
        );
      }
      const content = channel.stream
        ? await readSseStream(directRes, onDelta)
        : extractCompletionContent(await directRes.json());
      if (!content) throw new PhubApiError('副 API 返回内容为空');
      return content;
    });

  try {
    return await executeWithMaxTokens(targetMaxTokens);
  } catch (err) {
    // 若部分严格反代模型上限低于 targetMaxTokens 导致 400 max_tokens 报错，自动回退至渠道原值或 16384/8192 重试
    if (
      err instanceof PhubApiError &&
      err.status === 400 &&
      /max_tokens|max_completion_tokens|maximum/i.test(err.message)
    ) {
      const fallbackTok = baseMax < targetMaxTokens ? baseMax : 16384;
      try {
        return await executeWithMaxTokens(fallbackTok);
      } catch {
        return executeWithMaxTokens(8192);
      }
    }
    throw err;
  }
}

export async function requestViaChannel(channel, messages, options = {}) {
  const baseUrl = normalizeEndpointUrl(channel.url);
  return requestChannelAtUrl(channel, messages, baseUrl, options);
}

export async function requestViaMainSTApi(messages, options = {}) {
  const { signal, onDelta } = options;
  const ctx = getSTContext();
  if (typeof ctx?.generateRaw !== 'function') {
    throw new PhubApiError('当前客户端环境不支持跟随主 API（generateRaw 不可用），请切换至共享渠道或内置副 API');
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const raw = await ctx.generateRaw({
    prompt: messages,
    responseLength: 65535,
  });
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const text = String(raw || '').trim();
  if (!text) throw new PhubApiError('主 API 返回内容为空');
  if (typeof onDelta === 'function') {
    onDelta(text, text);
  }
  return text;
}

/**
 * 解析当前生效的渠道说明与执行统一的文本生成请求
 */
export function resolveActiveApiSummary() {
  const { api } = getSettings();
  if (api.mode === 'shared') {
    const ch = getSharedChannelById(api.sharedChannelId) || getSharedChannels()[0] || null;
    if (ch) {
      return {
        mode: 'shared',
        label: `共享渠道：${ch.name} (${ch.model || '未填模型'})`,
        channel: ch,
      };
    }
    return {
      mode: 'shared',
      label: '共享渠道（尚未选择或暂无柏宝箱共享渠道）',
      channel: null,
    };
  }
  if (api.mode === 'builtin') {
    const ch = api.builtinChannel;
    return {
      mode: 'builtin',
      label: `内置副 API (${ch.model || '未配置模型'})`,
      channel: ch,
    };
  }
  return {
    mode: 'main',
    label: '跟随酒馆主 API',
    channel: null,
  };
}

export async function runChatCompletion(messages, options = {}) {
  const active = resolveActiveApiSummary();
  if (active.mode === 'main') {
    return requestViaMainSTApi(messages, options);
  }
  if (!active.channel) {
    throw new PhubApiError('当前选择了共享渠道模式，但未找到可用的柏宝箱/柏宝书共享渠道，请先在「渠道与设置」中选择或新建渠道');
  }
  return requestViaChannel(active.channel, messages, options);
}

export async function testApiChannel(channel) {
  const primaryUrl = normalizeEndpointUrl(channel.url);
  const testMsg = [{ role: 'user', content: '请只回复 ok 两个字母。' }];
  try {
    const reply = await requestChannelAtUrl({ ...channel, stream: false }, testMsg, primaryUrl);
    return { ok: true, normalizedUrl: primaryUrl, message: `连通成功：${reply.slice(0, 40)}` };
  } catch (err) {
    if (!(err instanceof PhubApiError) || (err.status !== 404 && err.status !== 405)) {
      return { ok: false, normalizedUrl: primaryUrl, message: err instanceof Error ? err.message : String(err) };
    }
    const altUrl = alternateEndpointUrl(primaryUrl);
    try {
      const reply = await requestChannelAtUrl({ ...channel, stream: false }, testMsg, altUrl);
      return {
        ok: true,
        normalizedUrl: altUrl,
        message: `连通成功（已自动修正路径为 ${altUrl}）：${reply.slice(0, 40)}`,
      };
    } catch {
      return { ok: false, normalizedUrl: primaryUrl, message: err.message };
    }
  }
}

export async function fetchChannelModels(channel) {
  const baseUrl = normalizeEndpointUrl(channel.url);
  if (!baseUrl) throw new PhubApiError('请先填写 API 地址');
  const ctx = getSTContext();

  return withTimeout(channel.timeoutSec || 30, undefined, async (signal) => {
    if (ctx && typeof ctx.getRequestHeaders === 'function') {
      const res = await fetch(ST_STATUS_URL, {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({
          chat_completion_source: 'openai',
          reverse_proxy: baseUrl,
          proxy_password: channel.key || '',
        }),
        signal,
      });
      if (res.ok) {
        const data = await res.json();
        const list = data?.data ?? data?.models ?? [];
        if (Array.isArray(list)) {
          return list
            .map((item) => (typeof item === 'string' ? item : item?.id))
            .filter((id) => typeof id === 'string' && id)
            .sort();
        }
      }
    }

    // WebView 直连 /models 兜底
    const headers = {};
    if (channel.key) headers.Authorization = `Bearer ${channel.key}`;
    const directRes = await fetch(`${baseUrl}/models`, { method: 'GET', headers, signal });
    if (!directRes.ok) {
      throw new PhubApiError(`拉取模型列表失败 (${directRes.status})`);
    }
    const data = await directRes.json();
    const list = data?.data ?? data?.models ?? [];
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => (typeof item === 'string' ? item : item?.id))
      .filter((id) => typeof id === 'string' && id)
      .sort();
  });
}
