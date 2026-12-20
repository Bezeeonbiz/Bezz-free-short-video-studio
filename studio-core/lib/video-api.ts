// Agnes Video API 封装（前端直连）
// 用于逐场景文生视频，复用 demo 的提交+轮询逻辑，并增加与原项目一致的重试策略。
//
// 重试策略：
//   - 提交：与单镜同一套忙轨（fast-retry）。503/408/425/429 继续打；
//     401、参数错误、5xx（非队列）、网络失败立即抛出。
//   - 轮询：连续失败 10 次才放弃，单次失败继续重试（间隔 POLL_INTERVAL）
//
// ⚠️ CORS 说明：
//   Agnes 视频产出域名（platform-outputs.agnes-ai.space）不返回 CORS 头，
//   前端 fetch 下载会被浏览器拦截。因此 downloadVideoBlob 改用
//   <video> + captureStream + MediaRecorder 录制为 blob（不受 CORS 限制）。

import type { VideoMode, VideoRatio } from './demo-types';
import { buildVideoSubmitPayload } from './submit-payload';
import { DEFAULT_STUDIO_VIDEO_MODEL, type StudioVideoModelId } from './video-models';
import { fetchWithDomainFailback } from './api-domains';
import { infistarBase, usesInfistar } from './lanes';
import { sleep } from './rate-limiter';
import {
  EMPTY_FAST_RETRY_RUN,
  loadFastRetrySettings,
  noteBusyAndDecide,
  type FastRetryRun,
} from './fast-retry';
import {
  browserOnline,
  classifySubmitStatus,
  classifyTransportFailure,
} from './submit-errors';

const VIDEO_SUBMIT_PATH = '/v1/videos';
const VIDEO_STATUS_PATH = '/agnesapi';

export interface VideoApiErrorDiagnostics {
  /** Method and path, for example `POST /v1/videos`. */
  endpoint?: string;
  model?: string;
  /** Exact response text, before JSON parsing. */
  rawBody?: string;
  rawResponseBody?: string;
  timestamp?: string;
}

/** Video API 自定义错误 */
export class VideoApiError extends Error {
  code: string;
  /** HTTP 状态码（网络错误时为 0） */
  status: number;
  endpoint?: string;
  model?: string;
  rawBody: string;
  rawResponseBody: string;
  timestamp: string;

  constructor(
    code: string,
    message: string,
    status = 0,
    diagnostics: VideoApiErrorDiagnostics = {},
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.endpoint = diagnostics.endpoint;
    this.model = diagnostics.model;
    this.rawBody = diagnostics.rawBody ?? diagnostics.rawResponseBody ?? '';
    this.rawResponseBody = this.rawBody;
    this.timestamp = diagnostics.timestamp ?? new Date().toISOString();
    this.name = 'VideoApiError';
  }
}

/** 与单镜忙轨一致：503/408/425（queue_full）和 429（rate_limited）才继续打 */
function isBusyRailError(e: unknown): e is VideoApiError {
  return e instanceof VideoApiError && (e.code === 'queue_full' || e.code === 'rate_limited');
}

export interface VideoSubmissionOptions {
  /** Force a lane when a workflow needs Agnes even if the global provider is Infistar. */
  lane?: 'agnes' | 'infistar';
  /** Agnes reference mode is named `image` in the shared payload builder. */
  mode?: VideoMode;
  referenceImages?: readonly string[];
  firstFrame?: string;
  lastFrame?: string;
  signal?: AbortSignal;
}

/** 单次提交视频生成任务（不含重试） */
async function submitOnce(
  apiKey: string,
  prompt: string,
  ratio: VideoRatio,
  duration: number = 5,
  model: StudioVideoModelId = DEFAULT_STUDIO_VIDEO_MODEL,
  base: string = 'https://apihub.agnes-ai.com',
  options: VideoSubmissionOptions = {},
): Promise<{ videoId: string }> {
  // Use the same payload builder as the single-shot panel. Besides avoiding a
  // second protocol implementation, this preserves keyframe's deliberate
  // omission of aspect_ratio and reference mode's images[] field.
  const paid = options.lane ? options.lane === 'infistar' : usesInfistar('video');
  const body = buildVideoSubmitPayload({
    model,
    prompt,
    mode: options.mode ?? 'text',
    ratio,
    duration: String(duration),
    refImages: options.referenceImages,
    firstFrame: options.firstFrame,
    lastFrame: options.lastFrame,
    lane: paid ? 'infistar' : 'agnes',
  });
  const endpoint = `POST ${VIDEO_SUBMIT_PATH}`;
  const diagnostics: VideoApiErrorDiagnostics = { endpoint, model };
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  let resp: Response;
  try {
    resp = await (paid
      ? fetch(`${infistarBase()}${VIDEO_SUBMIT_PATH}`, init)
      : fetchWithDomainFailback(VIDEO_SUBMIT_PATH, init, base));
  } catch {
    if (options.signal?.aborted) {
      throw new VideoApiError('aborted', 'Cancelled', 0, diagnostics);
    }
    const code = classifyTransportFailure(browserOnline());
    throw new VideoApiError(code, code, 0, diagnostics);
  }

  // Read text first so the exact upstream body survives both JSON and
  // non-JSON failures. Response bodies are single-use streams.
  let rawBody = '';
  try {
    rawBody = await resp.text();
  } catch {
    if (resp.ok) {
      throw new VideoApiError('bad_response', 'Response body could not be read', resp.status, diagnostics);
    }
  }
  if (resp.ok && !rawBody.trim()) {
    throw new VideoApiError('bad_response', 'Response was not JSON', resp.status, { ...diagnostics, rawBody });
  }
  let data: any;
  try {
    data = rawBody.trim() ? JSON.parse(rawBody) : null;
  } catch {
    if (resp.ok) {
      throw new VideoApiError('bad_response', 'Response was not JSON', resp.status, { ...diagnostics, rawBody });
    }
    data = rawBody;
  }

  if (!resp.ok) {
    const failure = classifySubmitStatus(resp.status, data);
    throw new VideoApiError(
      failure.code,
      failure.detail || `HTTP ${resp.status}`,
      resp.status,
      { ...diagnostics, rawBody },
    );
  }
  const videoId = data?.video_id || data?.task_id || data?.id;
  if (!videoId) {
    throw new VideoApiError('no_video_id', 'No video_id returned', resp.status, { ...diagnostics, rawBody });
  }
  return { videoId: String(videoId) };
}

/** 提交参数（模型与 API 域名由 StudioClient 传入） */
export interface SubmitVideoParams {
  apiKey: string;
  prompt: string;
  ratio: VideoRatio;
  duration: number;
  model: StudioVideoModelId;
  /** API 域名 base（如 https://apihub.agnes-ai.com） */
  base: string;
  lane?: 'agnes' | 'infistar';
  mode?: VideoMode;
  referenceImages?: readonly string[];
  firstFrame?: string;
  lastFrame?: string;
  onAttempt?: (attempt: number, delayMs: number) => void;
  signal?: AbortSignal;
}

/**
 * 提交视频生成任务（含重试）。节奏与单镜 VideoPanel 的忙轨相同：
 * 读本地快速重试设置，队列满 / 限速交给 noteBusyAndDecide。
 * 必须串行——下一次提交要等本轮间隔睡完，因此用递归而不是 for + await。
 */
export async function submitVideoWithRetry(
  params: SubmitVideoParams,
): Promise<{ videoId: string }> {
  const {
    apiKey, prompt, ratio, duration, model, base, onAttempt, signal,
    lane, mode, referenceImages, firstFrame, lastFrame,
  } = params;
  const run: FastRetryRun = { ...EMPTY_FAST_RETRY_RUN };
  let retries = 0;

  const attemptOnce = async (): Promise<{ videoId: string }> => {
    if (signal?.aborted) {
      throw new VideoApiError('aborted', 'Cancelled', 0, {
        endpoint: `POST ${VIDEO_SUBMIT_PATH}`,
        model,
      });
    }
    try {
      return await submitOnce(apiKey, prompt, ratio, duration, model, base, {
        lane,
        mode,
        referenceImages,
        firstFrame,
        lastFrame,
        signal,
      });
    } catch (e) {
      if (!isBusyRailError(e)) throw e;
      const decision = noteBusyAndDecide(run, loadFastRetrySettings());
      if (decision.mode === 'exhausted') {
        throw new VideoApiError('queue_full', e.message, e.status, {
          endpoint: e.endpoint,
          model: e.model,
          rawBody: e.rawBody,
          timestamp: e.timestamp,
        });
      }
      retries += 1;
      onAttempt?.(retries, decision.intervalMs);
      const ok = await sleep(decision.intervalMs, signal);
      if (!ok) {
        throw new VideoApiError('aborted', 'Cancelled', 0, {
          endpoint: e.endpoint,
          model: e.model,
          rawBody: e.rawBody,
          timestamp: e.timestamp,
        });
      }
      return attemptOnce();
    }
  };

  return attemptOnce();
}

/** 保留无重试版本以兼容旧调用 */
export const submitVideo = submitOnce;

/** 查询视频状态（2.5 系列轮询需带 model_name） */
export async function checkVideoStatus(
  apiKey: string,
  videoId: string,
  model: StudioVideoModelId = DEFAULT_STUDIO_VIDEO_MODEL,
  base: string = 'https://apihub.agnes-ai.com',
  /** 提交该任务时实际使用的 base（付费档传 infistarBase()）——轮询必须复用它 */
  submitBase: string = '',
  signal?: AbortSignal,
  forceAgnes = false,
): Promise<{
  status: string;
  progress: number;
  videoUrl: string | null;
  /** Raw response metadata for pipeline diagnostics; optional for test mocks. */
  httpStatus?: number;
  rawBody?: string;
}> {
  const modelParam = `&model_name=${encodeURIComponent(model)}`;
  // v8.4：付费档只有 REST 端点（GET /v1/videos/{id}），免费档走 Agnes 老网关
  // v8.5：端点风格由**提交时**决定（付费档只有 REST）。若此处读当前配置，
  // 用户在任务运行中切了供应商就会用错误的端点与域名轮询。
  const paid = !forceAgnes && (submitBase ? submitBase.includes('infistar') : usesInfistar('video'));
  const statusPath = paid
    ? `/v1/videos/${encodeURIComponent(videoId)}`
    : `${VIDEO_STATUS_PATH}?video_id=${encodeURIComponent(videoId)}${modelParam}`;
  const diagnostics: VideoApiErrorDiagnostics = { endpoint: `GET ${statusPath}`, model };
  let resp: Response;
  try {
    resp = await (paid
      ? fetch(`${submitBase || infistarBase()}${statusPath}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        ...(signal ? { signal } : {}),
      })
      : fetchWithDomainFailback(
        statusPath,
        { headers: { Authorization: `Bearer ${apiKey}` }, ...(signal ? { signal } : {}) },
        base,
      ));
  } catch {
    if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled', 0, diagnostics);
    const code = classifyTransportFailure(browserOnline());
    throw new VideoApiError(code, code, 0, diagnostics);
  }

  let rawBody = '';
  try {
    rawBody = await resp.text();
  } catch {
    if (resp.ok) {
      throw new VideoApiError('bad_response', 'Response body could not be read', resp.status, diagnostics);
    }
  }
  if (!resp.ok) {
    throw new VideoApiError('poll_error', `HTTP ${resp.status}`, resp.status, { ...diagnostics, rawBody });
  }

  if (resp.ok && !rawBody.trim()) {
    throw new VideoApiError('bad_response', 'Response was not JSON', resp.status, { ...diagnostics, rawBody });
  }
  let data: any;
  try {
    data = rawBody.trim() ? JSON.parse(rawBody) : null;
  } catch {
    throw new VideoApiError('bad_response', 'Response was not JSON', resp.status, { ...diagnostics, rawBody });
  }
  const apiStatus = (data?.status || 'pending').toLowerCase();
  const apiProgress = data?.progress ?? 0;

  let videoUrl: string | null = null;
  if (apiStatus === 'completed') {
    videoUrl =
      data?.video_url
      || data?.url
      || data?.data?.video_url
      || data?.data?.url
      || data?.result?.video_url
      || data?.result?.url
      // v8.4：Infistar REST 端点把成品地址放在 metadata.url
      || data?.metadata?.url
      || data?.metadata?.video_url
      || null;
  }

  return { status: apiStatus, progress: apiProgress, videoUrl, httpStatus: resp.status, rawBody };
}

/**
 * 通过 Cloudflare Pages Function 代理下载远端视频为 Blob。
 *
 * 为什么需要代理？Agnes 视频产出域名（platform-outputs.agnes-ai.space）
 * 不返回 CORS 头，前端直接 fetch 会被浏览器拦截。
 * Cloudflare Pages Function（functions/api/video-download）在边缘服务端 fetch
 * 并附带 CORS 头返回，绕过浏览器跨域限制。
 *
 * 本地 `next dev` 没有 Pages Function，此代理会 404，
 * 此时降级为直接 fetch（仅本地或支持 CORS 的 URL 可用）。
 *
 * @param videoUrl 远端视频 URL
 * @param signal AbortSignal
 * @param onProgress 进度回调（0-1）
 */
export async function downloadVideoBlob(
  videoUrl: string,
  signal?: AbortSignal,
  onProgress?: (ratio: number) => void,
): Promise<Blob> {
  let lastStatus = 0;
  let retryStatus = 0;
  let lastDiagnostics: VideoApiErrorDiagnostics = { endpoint: `GET ${videoUrl}` };
  let retryDiagnostics: VideoApiErrorDiagnostics | null = null;
  const rememberResponse = async (resp: Response, endpoint: string) => {
    lastStatus = resp.status;
    const diagnostics: VideoApiErrorDiagnostics = {
      endpoint,
      rawBody: await resp.text().catch(() => ''),
      timestamp: new Date().toISOString(),
    };
    lastDiagnostics = diagnostics;
    if ([429, 502, 503, 504].includes(resp.status)) {
      if (!retryStatus) retryStatus = resp.status;
      // Keep status and body paired even when the two download strategies
      // return different failures.
      if (resp.status === retryStatus) retryDiagnostics = diagnostics;
    }
  };

  // 方案1：通过 Cloudflare Pages Function 代理下载（生产环境可用）
  const proxyUrl = `/api/video-download?url=${encodeURIComponent(videoUrl)}`;
  try {
    const resp = await fetch(proxyUrl, { signal });
    if (resp.ok) {
      const blob = await resp.blob();
      if (blob.size > 0) return blob;
    } else {
      await rememberResponse(resp, 'GET /api/video-download');
    }
  } catch {
    if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled', 0, lastDiagnostics);
    // 代理不可用（本地 dev 无 Pages Function），降级
  }

  // 方案2：直接 fetch（仅支持 CORS 的 URL 可用）
  try {
    const resp = await fetch(videoUrl, { signal });
    if (resp.ok) {
      const blob = await resp.blob();
      if (blob.size > 0) return blob;
    } else {
      await rememberResponse(resp, `GET ${videoUrl}`);
    }
  } catch {
    if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled', 0, lastDiagnostics);
    // CORS 拦截，继续降级
  }

  // 保留 transient HTTP status so the pipeline can apply its visible backoff.
  throw new VideoApiError(
    'download_error',
    'Video download failed (CORS). In production ensure the Cloudflare Pages Function is deployed; for local dev set NEXT_PUBLIC_VIDEO_PROXY in .env.local or download manually.',
    retryStatus || lastStatus,
    retryStatus && retryDiagnostics ? retryDiagnostics : lastDiagnostics,
  );
}

/** 轮询 / 重试配置导出（供组件使用），直接由 types 透出 */
export {
  POLL_INTERVAL,
  MAX_POLL_TIME,
  MAX_CONSECUTIVE_FAILURES,
  MAX_SUBMIT_RETRIES,
  RETRY_BASE_DELAY,
} from '../types';
