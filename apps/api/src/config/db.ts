import mongoose from 'mongoose';
import { config } from './env';

let pendingConnection: Promise<void> | null = null;

export interface RedactedDatabaseMetadata {
  connected: boolean;
  readyState: number;
  dbName: string | null;
  protocol: string | null;
  tlsEnabled: boolean;
}

export function getDatabaseMetadata(): RedactedDatabaseMetadata {
  let protocol: string | null = null;
  let tlsEnabled = false;
  let dbName: string | null = mongoose.connection.name || null;

  try {
    const parsed = new URL(config.mongodb.uri);
    protocol = parsed.protocol.replace(/:$/, '');
    tlsEnabled =
      parsed.protocol === 'mongodb+srv:' ||
      parsed.searchParams.get('tls') === 'true' ||
      parsed.searchParams.get('ssl') === 'true';
    if (!dbName) {
      const pathName = parsed.pathname.replace(/^\//, '').trim();
      dbName = pathName || null;
    }
  } catch {
    // Keep redacted defaults if URI cannot be parsed
  }

  return {
    connected: mongoose.connection.readyState === 1,
    readyState: mongoose.connection.readyState,
    dbName,
    protocol,
    tlsEnabled,
  };
}

export async function connectDatabase(): Promise<void> {
  if (mongoose.connection.readyState === 1) {
    return;
  }
  if (pendingConnection) {
    return pendingConnection;
  }

  pendingConnection = (async () => {
    try {
      mongoose.set('strictQuery', true);
      const parsed = new URL(config.mongodb.uri);
      const useTls =
        parsed.protocol === 'mongodb+srv:' ||
        parsed.searchParams.get('tls') === 'true' ||
        parsed.searchParams.get('ssl') === 'true';

      await mongoose.connect(config.mongodb.uri, {
        serverSelectionTimeoutMS: 5000,
        socketTimeoutMS: 20000,
        connectTimeoutMS: 5000,
        maxPoolSize: config.isVercel ? 5 : 10,
        minPoolSize: 0,
        maxIdleTimeMS: 30000,
        ...(useTls && {
          tls: true,
          tlsAllowInvalidCertificates: false,
          tlsAllowInvalidHostnames: false,
        }),
      });

      const meta = getDatabaseMetadata();
      console.log(
        `[MongoDB] Connected (db=${meta.dbName || 'unknown'}, protocol=${meta.protocol}, tls=${meta.tlsEnabled}).`
      );
    } catch {
      console.error('[MongoDB] Connection failed. Verify database configuration, TLS, and network access rules.');
      if (config.isStrictEnv) {
        throw new Error('MongoDB connection failed');
      }
    } finally {
      pendingConnection = null;
    }
  })();

  return pendingConnection;
}

export async function pingDatabase(): Promise<boolean> {
  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      return false;
    }
    const result = await mongoose.connection.db.admin().ping();
    return Boolean(result?.ok === 1);
  } catch {
    return false;
  }
}

export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
