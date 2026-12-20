export type PipelineErrorCode =
  | 'AUTH_ERROR'
  | 'RATE_LIMIT'
  | 'CORS_PROXY_ERROR'
  | 'SCHEMA_PARSE_ERROR'
  | 'AGNES_TASK_FAILED'
  | 'FFMPEG_STITCH_ERROR'
  | 'NETWORK_ERROR';

export interface PipelineErrorDiagnostics {
  httpStatus?: number;
  /** Alias for httpStatus, matching VideoApiError. */
  status?: number;
  /** Method and path, for example `POST /v1/videos`. */
  endpoint?: string;
  model?: string;
  /** Exact upstream response text, before JSON parsing. */
  rawResponseBody?: string;
  /** Alias for rawResponseBody, matching VideoApiError. */
  rawBody?: string;
  timestamp?: string;
}

export interface PipelineErrorOptions extends PipelineErrorDiagnostics {
  sceneNumber?: number;
  retryable?: boolean;
  cause?: unknown;
  stack?: string;
  /** Used when restoring an already formatted checkpoint error. */
  formatted?: boolean;
}

export interface SerializedPipelineError extends PipelineErrorDiagnostics {
  name: 'PipelineError';
  code: PipelineErrorCode;
  sceneNumber?: number;
  userMessage: string;
  technicalDetail: string;
  retryable: boolean;
  timestamp: string;
  stack?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function firstString(values: unknown[], preserveEmpty = false): string | undefined {
  return values.find((value): value is string => (
    typeof value === 'string' && (preserveEmpty || value.length > 0)
  ));
}

/** Read HTTP status from common Fetch and upstream error shapes. */
export function getPipelineErrorStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const candidates = [error.status, error.statusCode, error.httpStatus];
  if (isRecord(error.response)) candidates.push(error.response.status);
  const status = candidates
    .map((value) => (
      typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() !== ''
          ? Number(value)
          : Number.NaN
    ))
    .find((value) => Number.isFinite(value) && value > 0);
  return status;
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

function rawErrorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error)) {
    if (typeof error.message === 'string') return error.message;
    if (typeof error.stack === 'string' && !error.message) return error.stack;
    try {
      return JSON.stringify(error, (key, value: unknown) => key === 'stack' ? undefined : value)
        || errorMessage(error);
    } catch {
      return errorMessage(error);
    }
  }
  return errorMessage(error);
}

function errorStack(error: unknown): string | undefined {
  if (error instanceof Error) return error.stack || undefined;
  if (isRecord(error) && typeof error.stack === 'string') return error.stack;
  return undefined;
}

function looksLikeStack(value: string): boolean {
  return /(^|\n)\s*at\s+/.test(value);
}

function diagnosticsFrom(
  error: unknown,
  context: PipelineErrorDiagnostics,
): PipelineErrorDiagnostics {
  const record = isRecord(error) ? error : {};
  const response = isRecord(record.response) ? record.response : {};
  const request = isRecord(record.request) ? record.request : {};
  const rawResponseBody = firstString([
    record.rawResponseBody,
    record.rawBody,
    record.responseBody,
    request.rawResponseBody,
    request.rawBody,
    response.rawResponseBody,
    response.rawBody,
    response.body,
    typeof record.response === 'string' ? record.response : undefined,
    typeof record.body === 'string' ? record.body : undefined,
    context.rawResponseBody,
    context.rawBody,
  ], true);
  const httpStatus = getPipelineErrorStatus(error) ?? context.httpStatus ?? context.status;
  const endpoint = firstString([
    record.endpoint,
    record.requestEndpoint,
    request.endpoint,
    request.url,
    response.endpoint,
    context.endpoint,
  ]);
  const model = firstString([record.model, request.model, response.model, context.model]);
  const timestamp = firstString([record.timestamp, response.timestamp, context.timestamp])
    || new Date().toISOString();
  return {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(model ? { model } : {}),
    ...(rawResponseBody !== undefined ? { rawResponseBody } : {}),
    timestamp,
  };
}

/**
 * Human-readable diagnostics with the original stack last. The raw response is
 * deliberately not JSON-stringified again: upstream JSON and plain text remain
 * exactly as received.
 */
export function formatPipelineErrorDetail(
  detail: string,
  diagnostics: PipelineErrorDiagnostics = {},
  stack?: string,
): string {
  const timestamp = diagnostics.timestamp || new Date().toISOString();
  const httpStatus = diagnostics.httpStatus ?? diagnostics.status;
  const rawBody = diagnostics.rawResponseBody ?? diagnostics.rawBody;
  const lines = [
    `Timestamp: ${timestamp}`,
    `HTTP Status: ${httpStatus !== undefined ? httpStatus : 'N/A'}`,
    `Request Endpoint: ${diagnostics.endpoint || 'N/A'}`,
    `Model: ${diagnostics.model || 'N/A'}`,
    'Raw API Response Body:',
    rawBody !== undefined ? rawBody : '(no response body)',
  ];
  if (detail && detail !== stack) lines.push(`Details: ${detail}`);
  lines.push(`Error Stack: ${stack || 'No stack trace available.'}`);
  return lines.join('\n');
}

/** A serializable, UI-safe error with enough detail for diagnostics. */
export class PipelineError extends Error {
  readonly code: PipelineErrorCode;
  readonly sceneNumber?: number;
  readonly userMessage: string;
  readonly technicalDetail: string;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly endpoint?: string;
  readonly model?: string;
  readonly rawResponseBody?: string;
  readonly timestamp: string;

  /** Alias matching VideoApiError for callers that inspect errors directly. */
  get status(): number | undefined {
    return this.httpStatus;
  }

  get rawBody(): string | undefined {
    return this.rawResponseBody;
  }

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
    const causeDiagnostics: PipelineErrorDiagnostics = options.cause !== undefined
      ? diagnosticsFrom(options.cause, {})
      : {};
    this.httpStatus = options.httpStatus ?? options.status
      ?? causeDiagnostics.httpStatus ?? causeDiagnostics.status;
    this.endpoint = options.endpoint ?? causeDiagnostics.endpoint;
    this.model = options.model ?? causeDiagnostics.model;
    this.rawResponseBody = options.rawResponseBody ?? options.rawBody
      ?? causeDiagnostics.rawResponseBody ?? causeDiagnostics.rawBody;
    this.timestamp = options.timestamp || causeDiagnostics.timestamp || new Date().toISOString();
    this.retryable = options.retryable ?? (
      code === 'RATE_LIMIT' || code === 'NETWORK_ERROR' || code === 'CORS_PROXY_ERROR'
    );
    const causeStack = options.cause instanceof Error ? options.cause.stack : undefined;
    const stack = options.stack || causeStack || this.stack;
    const detail = technicalDetail || userMessage;
    const preserveFormattedDetail = options.formatted === true && detail.startsWith('Timestamp:');
    this.technicalDetail = preserveFormattedDetail
      ? detail
      : formatPipelineErrorDetail(detail, {
        httpStatus: this.httpStatus,
        endpoint: this.endpoint,
        model: this.model,
        rawResponseBody: this.rawResponseBody,
        timestamp: this.timestamp,
      }, stack);
    if (options.cause !== undefined) {
      // Error.cause is not available in every supported browser target.
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }

  toJSON(): SerializedPipelineError {
    return serializePipelineError(this);
  }
}

export function isRetryablePipelineCode(code: PipelineErrorCode): boolean {
  return code === 'RATE_LIMIT' || code === 'NETWORK_ERROR';
}

function isHardUpstreamCode(code: string, status?: number): boolean {
  return status === 400
    || status === 422
    || status === 451
    || code === 'bad_request'
    || code === 'invalid_model'
    || code === 'invalid_payload'
    || code.includes('model')
    || code.includes('payload')
    || code.includes('content')
    || code.includes('sensitive')
    || code.includes('inappropriate')
    || code.includes('filter')
    || code.includes('moderation')
    || code.includes('safety')
    || code.includes('policy');
}

/** Classify Agnes, proxy, parser, and FFmpeg failures without losing the raw error. */
export function toPipelineError(
  error: unknown,
  sceneNumber?: number,
  fallbackCode: PipelineErrorCode = 'AGNES_TASK_FAILED',
  context: PipelineErrorDiagnostics = {},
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
        httpStatus: error.httpStatus,
        endpoint: error.endpoint,
        model: error.model,
        rawResponseBody: error.rawResponseBody,
        timestamp: error.timestamp,
        stack: error.stack,
        formatted: true,
      },
    );
  }
  // Checkpoints are serialized plain objects rather than class instances.
  if (isRecord(error) && typeof error.code === 'string'
    && ['AUTH_ERROR', 'RATE_LIMIT', 'CORS_PROXY_ERROR', 'SCHEMA_PARSE_ERROR', 'AGNES_TASK_FAILED', 'FFMPEG_STITCH_ERROR', 'NETWORK_ERROR'].includes(error.code)
    && typeof error.userMessage === 'string') {
    const restored = deserializePipelineError(error);
    if (restored) {
      return new PipelineError(
        restored.code,
        restored.userMessage,
        restored.technicalDetail,
        {
          sceneNumber: restored.sceneNumber ?? sceneNumber,
          retryable: restored.retryable,
          cause: error,
          httpStatus: restored.httpStatus,
          endpoint: restored.endpoint,
          model: restored.model,
          rawResponseBody: restored.rawResponseBody,
          timestamp: restored.timestamp,
          stack: restored.stack,
          formatted: true,
        },
      );
    }
  }

  const status = getPipelineErrorStatus(error);
  const code = errorCode(error);
  const diagnostics = diagnosticsFrom(error, context);
  const detail = rawErrorDetail(error);
  const stack = errorStack(error);
  const options: PipelineErrorOptions = {
    ...diagnostics,
    sceneNumber,
    cause: error,
    stack,
  };

  if ((status === 401 || status === 403 || code.includes('invalid_api_key') || code.includes('auth'))
    && !code.includes('download') && !code.includes('proxy') && !code.includes('cors')) {
    return new PipelineError(
      'AUTH_ERROR',
      'Agnes rejected the API key. Check the key in Studio settings and try again.',
      detail,
      { ...options, retryable: false },
    );
  }
  if (isHardUpstreamCode(code, status)) {
    return new PipelineError(
      'AGNES_TASK_FAILED',
      'Agnes rejected the request or content policy. Review the raw response and try again.',
      detail,
      { ...options, retryable: false },
    );
  }
  if (status === 429 || code.includes('rate_limit') || code.includes('queue_full')) {
    return new PipelineError(
      'RATE_LIMIT',
      'Agnes is rate limited. The queue will pause briefly and retry automatically.',
      detail,
      { ...options, retryable: true },
    );
  }
  if (status === 502 || status === 503 || status === 504
    || code.includes('network') || code.includes('offline') || code.includes('unreachable')
    || code.includes('fetch') || error instanceof TypeError) {
    return new PipelineError(
      'NETWORK_ERROR',
      'The network connection was interrupted. The queue will retry transient failures automatically.',
      detail,
      { ...options, retryable: true },
    );
  }
  if ((code.includes('download_error') || code.includes('cors') || code.includes('proxy'))
    && status !== 502 && status !== 503 && status !== 504) {
    return new PipelineError(
      'CORS_PROXY_ERROR',
      'The video could not be downloaded through the Cloudflare proxy. Check the proxy deployment and retry this scene.',
      detail,
      { ...options, retryable: true },
    );
  }
  if (code.includes('ffmpeg') || code.includes('concat') || fallbackCode === 'FFMPEG_STITCH_ERROR') {
    return new PipelineError(
      'FFMPEG_STITCH_ERROR',
      'The browser video stitcher could not assemble the clips. Your completed scene checkpoints are safe; retry assembly.',
      detail,
      { ...options, retryable: true },
    );
  }
  if (code.includes('schema') || code.includes('json') || code.includes('parse')
    || fallbackCode === 'SCHEMA_PARSE_ERROR') {
    return new PipelineError(
      'SCHEMA_PARSE_ERROR',
      'The script could not be parsed. Check the highlighted JSON or Markdown fields and try again.',
      detail,
      { ...options, retryable: false },
    );
  }

  return new PipelineError(
    fallbackCode,
    fallbackCode === 'AGNES_TASK_FAILED'
      ? 'Agnes could not complete this scene. Review the technical detail, then retry, edit, or skip it.'
      : 'The production pipeline could not complete this step. Review the technical detail and try again.',
    detail,
    { ...options, retryable: false },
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
    ...(error.httpStatus !== undefined
      ? { httpStatus: error.httpStatus, status: error.httpStatus }
      : {}),
    ...(error.endpoint ? { endpoint: error.endpoint } : {}),
    ...(error.model ? { model: error.model } : {}),
    ...(error.rawResponseBody !== undefined
      ? { rawResponseBody: error.rawResponseBody, rawBody: error.rawResponseBody }
      : {}),
    timestamp: error.timestamp,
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
  const timestamp = typeof value.timestamp === 'string' ? value.timestamp : undefined;
  const technicalDetail = typeof value.technicalDetail === 'string' ? value.technicalDetail : '';
  const stack = typeof value.stack === 'string' ? value.stack : undefined;
  // Version-1 checkpoints predate structured diagnostics and sometimes stored
  // the stack itself as technicalDetail. Move that stack to the final section.
  const embeddedStack = !timestamp && !stack && looksLikeStack(technicalDetail)
    ? technicalDetail
    : undefined;
  const detail = embeddedStack || (stack && technicalDetail === stack) ? '' : technicalDetail;
  return new PipelineError(
    value.code as PipelineErrorCode,
    typeof value.userMessage === 'string' ? value.userMessage : 'A pipeline step failed.',
    detail,
    {
      sceneNumber: typeof value.sceneNumber === 'number' ? value.sceneNumber : undefined,
      retryable: typeof value.retryable === 'boolean' ? value.retryable : undefined,
      httpStatus: typeof value.httpStatus === 'number'
        ? value.httpStatus
        : typeof value.status === 'number' ? value.status : undefined,
      endpoint: typeof value.endpoint === 'string' ? value.endpoint : undefined,
      model: typeof value.model === 'string' ? value.model : undefined,
      rawResponseBody: typeof value.rawResponseBody === 'string'
        ? value.rawResponseBody
        : typeof value.rawBody === 'string' ? value.rawBody : undefined,
      timestamp,
      stack: stack || embeddedStack,
      // Older checkpoints contain only a raw detail/stack and need upgrading.
      formatted: Boolean(timestamp),
    },
  );
}
