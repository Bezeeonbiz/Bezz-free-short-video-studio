export type PipelineErrorCode =
  | 'AUTH_ERROR'
  | 'RATE_LIMIT'
  | 'CORS_PROXY_ERROR'
  | 'SCHEMA_PARSE_ERROR'
  | 'AGNES_TASK_FAILED'
  | 'FFMPEG_STITCH_ERROR'
  | 'NETWORK_ERROR';

export interface PipelineErrorOptions {
  sceneNumber?: number;
  retryable?: boolean;
  cause?: unknown;
}

export interface SerializedPipelineError {
  name: 'PipelineError';
  code: PipelineErrorCode;
  sceneNumber?: number;
  userMessage: string;
  technicalDetail: string;
  retryable: boolean;
  stack?: string;
}

/** A serializable, UI-safe error with enough detail for diagnostics. */
export class PipelineError extends Error {
  readonly code: PipelineErrorCode;
  readonly sceneNumber?: number;
  readonly userMessage: string;
  readonly technicalDetail: string;
  readonly retryable: boolean;

  constructor(
    code: PipelineErrorCode,
    userMessage: string,
    technicalDetail = '',
    options: PipelineErrorOptions = {},
  ) {
    super(userMessage);
    this.name = 'PipelineError';
    this.code = code;
    this.sceneNumber = options.sceneNumber;
    this.userMessage = userMessage;
    this.technicalDetail = technicalDetail || userMessage;
    this.retryable = options.retryable ?? (
      code === 'RATE_LIMIT' || code === 'NETWORK_ERROR' || code === 'CORS_PROXY_ERROR'
    );
    if (options.cause !== undefined) {
      // Error.cause is not available in every supported browser target.
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }

  toJSON(): SerializedPipelineError {
    return serializePipelineError(this);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const candidates = [error.status, error.statusCode, error.httpStatus];
  if (isRecord(error.response)) candidates.push(error.response.status);
  const status = candidates.find((value) => typeof value === 'number');
  return typeof status === 'number' ? status : undefined;
}

function errorCode(error: unknown): string {
  if (!isRecord(error)) return '';
  return typeof error.code === 'string' ? error.code.toLowerCase() : '';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return String(error || 'Unknown error');
}

function technicalDetail(error: unknown): string {
  if (error instanceof Error) return error.stack || error.message;
  if (isRecord(error)) {
    if (typeof error.stack === 'string') return error.stack;
    try {
      return JSON.stringify(error);
    } catch {
      return errorMessage(error);
    }
  }
  return String(error || 'Unknown error');
}

export function isRetryablePipelineCode(code: PipelineErrorCode): boolean {
  return code === 'RATE_LIMIT' || code === 'NETWORK_ERROR';
}

/** Classify Agnes, proxy, parser, and FFmpeg failures without losing the raw error. */
export function toPipelineError(
  error: unknown,
  sceneNumber?: number,
  fallbackCode: PipelineErrorCode = 'AGNES_TASK_FAILED',
): PipelineError {
  if (error instanceof PipelineError) {
    return new PipelineError(
      error.code,
      error.userMessage,
      error.technicalDetail,
      {
        sceneNumber: error.sceneNumber ?? sceneNumber,
        retryable: error.retryable,
        cause: error,
      },
    );
  }
  // Checkpoints are serialized plain objects rather than class instances.
  if (isRecord(error) && typeof error.code === 'string'
    && ['AUTH_ERROR', 'RATE_LIMIT', 'CORS_PROXY_ERROR', 'SCHEMA_PARSE_ERROR', 'AGNES_TASK_FAILED', 'FFMPEG_STITCH_ERROR', 'NETWORK_ERROR'].includes(error.code)
    && typeof error.userMessage === 'string') {
    const restored = deserializePipelineError(error);
    if (restored) {
      return new PipelineError(restored.code, restored.userMessage, restored.technicalDetail, {
        sceneNumber: restored.sceneNumber ?? sceneNumber,
        retryable: restored.retryable,
        cause: error,
      });
    }
  }

  const status = errorStatus(error);
  const code = errorCode(error);

  if ((status === 401 || status === 403 || code.includes('invalid_api_key') || code.includes('auth'))
    && !code.includes('download') && !code.includes('proxy') && !code.includes('cors')) {
    return new PipelineError(
      'AUTH_ERROR',
      'Agnes rejected the API key. Check the key in Studio settings and try again.',
      technicalDetail(error),
      { sceneNumber, retryable: false, cause: error },
    );
  }
  if (status === 429 || code.includes('rate_limit') || code.includes('queue_full')) {
    return new PipelineError(
      'RATE_LIMIT',
      'Agnes is rate limited. The queue will pause briefly and retry automatically.',
      technicalDetail(error),
      { sceneNumber, retryable: true, cause: error },
    );
  }
  if (status === 502 || status === 503 || status === 504
    || code.includes('network') || code.includes('offline') || code.includes('unreachable')
    || code.includes('fetch') || error instanceof TypeError) {
    return new PipelineError(
      'NETWORK_ERROR',
      'The network connection was interrupted. The queue will retry transient failures automatically.',
      technicalDetail(error),
      { sceneNumber, retryable: true, cause: error },
    );
  }
  if ((code.includes('download_error') || code.includes('cors') || code.includes('proxy'))
    && status !== 502 && status !== 503 && status !== 504) {
    return new PipelineError(
      'CORS_PROXY_ERROR',
      'The video could not be downloaded through the Cloudflare proxy. Check the proxy deployment and retry this scene.',
      technicalDetail(error),
      { sceneNumber, retryable: true, cause: error },
    );
  }
  if (code.includes('ffmpeg') || code.includes('concat') || fallbackCode === 'FFMPEG_STITCH_ERROR') {
    return new PipelineError(
      'FFMPEG_STITCH_ERROR',
      'The browser video stitcher could not assemble the clips. Your completed scene checkpoints are safe; retry assembly.',
      technicalDetail(error),
      { sceneNumber, retryable: true, cause: error },
    );
  }
  if (code.includes('schema') || code.includes('json') || code.includes('parse')
    || fallbackCode === 'SCHEMA_PARSE_ERROR') {
    return new PipelineError(
      'SCHEMA_PARSE_ERROR',
      'The script could not be parsed. Check the highlighted JSON or Markdown fields and try again.',
      technicalDetail(error),
      { sceneNumber, retryable: false, cause: error },
    );
  }
  return new PipelineError(
    fallbackCode,
    fallbackCode === 'AGNES_TASK_FAILED'
      ? 'Agnes could not complete this scene. Review the technical detail, then retry, edit, or skip it.'
      : 'The production pipeline could not complete this step. Review the technical detail and try again.',
    technicalDetail(error),
    { sceneNumber, retryable: false, cause: error },
  );
}

export function serializePipelineError(error: PipelineError): SerializedPipelineError {
  return {
    name: 'PipelineError',
    code: error.code,
    ...(error.sceneNumber !== undefined ? { sceneNumber: error.sceneNumber } : {}),
    userMessage: error.userMessage,
    technicalDetail: error.technicalDetail,
    retryable: error.retryable,
    ...(error.stack ? { stack: error.stack } : {}),
  };
}

export function deserializePipelineError(value: unknown): PipelineError | null {
  if (!isRecord(value) || typeof value.code !== 'string') return null;
  const allowed: PipelineErrorCode[] = [
    'AUTH_ERROR', 'RATE_LIMIT', 'CORS_PROXY_ERROR', 'SCHEMA_PARSE_ERROR',
    'AGNES_TASK_FAILED', 'FFMPEG_STITCH_ERROR', 'NETWORK_ERROR',
  ];
  if (!allowed.includes(value.code as PipelineErrorCode)) return null;
  return new PipelineError(
    value.code as PipelineErrorCode,
    typeof value.userMessage === 'string' ? value.userMessage : 'A pipeline step failed.',
    typeof value.technicalDetail === 'string' ? value.technicalDetail : '',
    {
      sceneNumber: typeof value.sceneNumber === 'number' ? value.sceneNumber : undefined,
      retryable: typeof value.retryable === 'boolean' ? value.retryable : undefined,
    },
  );
}
