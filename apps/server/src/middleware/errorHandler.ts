import { type Request, type Response, type NextFunction } from 'express';
import { logger } from '../monitoring/logger';

export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  /* eslint-disable-next-line @typescript-eslint/no-unused-vars */
  _next: NextFunction
): void {
  const reqUser = (req as Request & { user?: { userId?: string; id?: string } }).user;
  const errObj = err as { status?: number; statusCode?: number; message?: string } | undefined;

  // Log full error internally for monitoring & debugging
  logger.error('Unhandled request error', err, {
    method: req.method,
    path: req.path,
    userId: reqUser?.userId ?? reqUser?.id ?? 'unauthenticated',
  });

  // Never expose implementation details, file paths, or internal stacks to clients
  const statusCode = errObj?.status ?? errObj?.statusCode ?? 500;
  const is500 = statusCode === 500;

  res.status(statusCode).json({
    error: is500 ? 'INTERNAL_SERVER_ERROR' : (errObj?.message ?? 'ERROR'),
  });
}

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: 'NOT_FOUND',
    path: req.path,
  });
}
