import { createHash, randomUUID } from 'node:crypto';
import { createClient } from 'redis';

const resultKeyPrefix = 'tkk-music:idempotency:';
const lockDurationMs = 60_000;
let redisClient: ReturnType<typeof createClient> | null = null;

export type IdempotentResult = {
  status: number;
  body: unknown;
};

type StoredResult = IdempotentResult & {
  fingerprint: string;
};

type StoredLock = {
  fingerprint: string;
  token: string;
};

export class IdempotencyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'IdempotencyError';
  }
}

const waitBriefly = (): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, 50));

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const properties = Object.keys(record)
      .sort()
      .map(propertyName => `${JSON.stringify(propertyName)}:${canonicalJson(record[propertyName])}`);
    return `{${properties.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

export const requestFingerprint = (
  method: string,
  path: string,
  body: unknown,
): string =>
  createHash('sha256')
    .update(`${method.toUpperCase()}\n${path}\n${canonicalJson(body)}`)
    .digest('hex');

export const initialiseIdempotencyStore = (url: string | undefined): void => {
  if (!url) {
    console.warn('REDIS_URL is not set; queue mutations will be unavailable');
    return;
  }

  const client = createClient({
    url,
    socket: {
      reconnectStrategy: retryCount => Math.min(retryCount * 250, 5_000),
    },
  }) as unknown as ReturnType<typeof createClient>;
  client.on('error', error => console.error('Redis client error', error.message));
  client.on('ready', () => console.info('Redis idempotency store ready'));
  redisClient = client;
  void client.connect().catch(error => {
    console.error('Redis connection failed; queue writes will return 503', error);
  });
};

const getReadyClient = async (): Promise<ReturnType<typeof createClient>> => {
  if (!redisClient) throw new IdempotencyError(503, 'idempotency_store_unavailable');
  if (!redisClient.isReady && !redisClient.isOpen) {
    try {
      await redisClient.connect();
    } catch {
      throw new IdempotencyError(503, 'idempotency_store_unavailable');
    }
  }
  if (!redisClient.isReady) throw new IdempotencyError(503, 'idempotency_store_unavailable');
  return redisClient;
};

const parseStoredResult = (serialized: string): StoredResult => {
  try {
    const result = JSON.parse(serialized) as Partial<StoredResult>;
    if (
      typeof result.fingerprint !== 'string' ||
      typeof result.status !== 'number' ||
      !Number.isInteger(result.status) ||
      !('body' in result)
    ) {
      throw new Error('invalid stored result');
    }
    return result as StoredResult;
  } catch {
    throw new IdempotencyError(503, 'idempotency_store_unavailable');
  }
};

const readResult = async (
  client: ReturnType<typeof createClient>,
  resultKey: string,
  fingerprint: string,
): Promise<IdempotentResult | null> => {
  const serialized = await client.get(resultKey);
  if (serialized === null) return null;
  const stored = parseStoredResult(serialized);
  if (stored.fingerprint !== fingerprint) {
    throw new IdempotencyError(409, 'idempotency_key_conflict');
  }
  return { status: stored.status, body: stored.body };
};

const acquireLock = async (
  client: ReturnType<typeof createClient>,
  lockKey: string,
  fingerprint: string,
): Promise<string> => {
  while (true) {
    const existingLock = await client.get(lockKey);
    if (existingLock !== null) {
      let lock: StoredLock;
      try {
        lock = JSON.parse(existingLock) as StoredLock;
      } catch {
        throw new IdempotencyError(503, 'idempotency_store_unavailable');
      }
      if (lock.fingerprint !== fingerprint) {
        throw new IdempotencyError(409, 'idempotency_key_conflict');
      }
      await waitBriefly();
      continue;
    }

    const token = randomUUID();
    const lock: StoredLock = { fingerprint, token };
    const result = await client.set(lockKey, JSON.stringify(lock), {
      NX: true,
      PX: lockDurationMs,
    });
    if (result === 'OK') return token;
  }
};

const releaseLock = async (
  client: ReturnType<typeof createClient>,
  lockKey: string,
  token: string,
): Promise<void> => {
  await client.eval(
    "if redis.call('GET', KEYS[1]) then local lock = cjson.decode(redis.call('GET', KEYS[1])); if lock.token == ARGV[1] then return redis.call('DEL', KEYS[1]); end end; return 0;",
    { keys: [lockKey], arguments: [token] },
  );
};

export const runIdempotently = async (
  userId: number,
  operation: string,
  clientKey: string,
  fingerprint: string,
  work: () => Promise<IdempotentResult>,
): Promise<IdempotentResult> => {
  let client: ReturnType<typeof createClient>;
  let resultKey: string;
  let lockKey: string;
  let lockToken: string;
  try {
    client = await getReadyClient();
    const scope = createHash('sha256')
      .update(`${userId}\0${operation}\0${clientKey}`)
      .digest('hex');
    resultKey = `${resultKeyPrefix}${scope}`;
    lockKey = `${resultKey}:lock`;
    const cached = await readResult(client, resultKey, fingerprint);
    if (cached) return cached;
    lockToken = await acquireLock(client, lockKey, fingerprint);
  } catch (error) {
    if (error instanceof IdempotencyError) throw error;
    throw new IdempotencyError(503, 'idempotency_store_unavailable');
  }

  try {
    let storedAfterLock: IdempotentResult | null;
    try {
      storedAfterLock = await readResult(client, resultKey, fingerprint);
    } catch (error) {
      if (error instanceof IdempotencyError) throw error;
      throw new IdempotencyError(503, 'idempotency_store_unavailable');
    }
    if (storedAfterLock) return storedAfterLock;
    const result = await work();
    const stored: StoredResult = { ...result, fingerprint };
    try {
      await client.set(resultKey, JSON.stringify(stored));
    } catch {
      throw new IdempotencyError(503, 'idempotency_store_unavailable');
    }
    return result;
  } finally {
    try {
      await releaseLock(client, lockKey, lockToken);
    } catch {
      // An expired lock is safe; the result key is persistent and has no TTL.
    }
  }
};
