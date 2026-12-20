export function sanitizeUrl(url: string): string {
  const queryStart = url.indexOf('?');
  return queryStart >= 0 ? url.slice(0, queryStart) : url;
}

export function sanitizeError(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  const cleanMessage = error.message.replace(/(https?:\/\/[^\s?,"')]+)\?[^\s,"')]+/g, '$1?[redacted]');
  if (cleanMessage === error.message) {
    return error;
  }
  const sanitized = new Error(cleanMessage) as Error & Record<string, unknown>;
  sanitized.name = error.name;
  for (const key of [ 'code', 'errno', 'type' ]) {
    if ((error as unknown as Record<string, unknown>)[key] !== undefined) {
      sanitized[key] = (error as unknown as Record<string, unknown>)[key];
    }
  }
  if (error.stack) {
    sanitized.stack = error.stack.replace(/(https?:\/\/[^\s?,"')]+)\?[^\s,"')]+/g, '$1?[redacted]');
  }
  return sanitized;
}

export default class YouTubeCastReceiverError extends Error {

  cause?: any;
  info?: Record<string, any>;

  constructor(message: string, cause?: any, info?: Record<string, any>) {
    super(message);
    this.name = 'YouTubeCastReceiverError';
    if (cause) {
      this.cause = sanitizeError(cause);
    }
    if (info) {
      this.info = info;
    }
  }

  getCauses(): Array<any> {
    const causes = [];
    let c = this.cause;
    while (c) {
      causes.push(c);
      c = c instanceof YouTubeCastReceiverError ? c.cause : null;
    }
    return causes;
  }
}

export class ConnectionError extends YouTubeCastReceiverError {
  constructor(message: string, url: string, cause?: any) {
    super(message, cause, { url: sanitizeUrl(url) });
    this.name = 'ConnectionError';
  }
}

export class AbortError extends YouTubeCastReceiverError {
  constructor(message: string, url: string) {
    super(message, undefined, { url: sanitizeUrl(url) });
    this.name = 'AbortError';
  }
}

export class BadResponseError extends YouTubeCastReceiverError {
  constructor(message: string, url: string, response: {status: number, statusText: string}) {
    super(message, undefined, { url: sanitizeUrl(url), response: { status: response.status, statusText: response.statusText } });
    this.name = 'BadResponseError';
  }
}

export class DataError extends YouTubeCastReceiverError {
  constructor(message: string, cause?: any, data?: any) {
    super(message, cause, { data });
    this.name = 'DataError';
  }
}

export class IncompleteAPIDataError extends YouTubeCastReceiverError {
  constructor(message: string, missing?: string[]) {
    super(message, undefined, { missing });
    this.name = 'IncompleteAPIDataError';
  }
}

export class SessionError extends YouTubeCastReceiverError {
  constructor(message: string, cause?: any) {
    super(message, cause);
    this.name = 'SessionError';
  }
}

export class AppError extends YouTubeCastReceiverError {
  constructor(message: string, cause?: any) {
    super(message, cause);
    this.name = 'AppError';
  }
}

export class DialServerError extends YouTubeCastReceiverError {
  constructor(message: string, cause?: any) {
    super(message, cause);
    this.name = 'DialServerError';
  }
}

export class SenderConnectionError extends YouTubeCastReceiverError {
  constructor(message: string, cause?: any, action?: 'connect' | 'disconnect' | 'unknown') {
    super(message, cause, { action: action || 'unknown' });
    this.name = 'SenderConnectionError';
  }
}
