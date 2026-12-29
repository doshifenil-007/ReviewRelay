import type { Request, Response } from 'express';
import { createApp } from './app';
import { connectDatabase } from './config/db';
import { redisService } from './config/redis';

const app = createApp();
let initialization: Promise<void> | undefined;

function initializeServices(): Promise<void> {
  if (!initialization) {
    initialization = (async () => {
      await Promise.all([redisService.connect(), connectDatabase()]);
    })().catch((error) => {
      initialization = undefined;
      throw error;
    });
  }

  return initialization;
}

export async function handleVercelRequest(req: Request, res: Response): Promise<void> {
  await initializeServices();
  await new Promise<void>((resolve, reject) => {
    res.once('finish', resolve);
    res.once('close', resolve);
    try {
      app(req, res, (err?: any) => {
        if (err) reject(err);
        else resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

export default handleVercelRequest;
