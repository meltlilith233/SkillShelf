import type { ErrorCode, IpcError, IpcResult } from '@shared/contracts';

/** An error that is safe and useful to show to the user. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return new AppError('FS_ERROR', '文件或目录不存在。', { cause: error.message });
    if (code === 'EACCES' || code === 'EPERM') {
      return new AppError('FS_ERROR', '没有足够的文件系统权限完成该操作。', { cause: error.message });
    }
    return new AppError('INTERNAL', error.message || '发生了未预期的错误。');
  }
  return new AppError('INTERNAL', '发生了未预期的错误。');
}

export function toIpcError(error: unknown): IpcError {
  const appError = toAppError(error);
  return {
    code: appError.code,
    message: appError.message,
    ...(appError.details ? { details: appError.details } : {}),
  };
}

export async function asIpcResult<T>(operation: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return { ok: true, data: await operation() };
  } catch (error) {
    return { ok: false, error: toIpcError(error) };
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
