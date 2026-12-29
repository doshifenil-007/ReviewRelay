import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import mongoose from 'mongoose';
import { config } from '../config/env';

export function errorHandler(
  err: any,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      details: err.errors.map((e) => ({
        path: e.path.join('.'),
        message: e.message,
      })),
    });
    return;
  }

  if (err instanceof mongoose.Error.CastError) {
    res.status(400).json({ error: 'Invalid identifier format' });
    return;
  }

  const statusCode = Number(err?.status || err?.statusCode) || 500;
  const exposeMessage = statusCode < 500 || !config.isStrictEnv;
  const message = exposeMessage
    ? err?.message || 'An unexpected error occurred'
    : 'Internal server error';

  // Log only safe error summary (never full request headers/cookies/secrets)
  console.error(`[Error] ${statusCode} - ${err?.name || 'Error'}: ${err?.message || 'unknown'}`);

  res.status(statusCode).json({
    error: message,
    ...(config.env === 'development' && err?.stack ? { stack: err.stack } : {}),
  });
}
