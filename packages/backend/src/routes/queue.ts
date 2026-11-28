import { Router, type Request, type Response } from 'express';
import { requireBearerToken, requireValidSession, getAuditContext } from '../middlewares/auth.js';
import { requirePermission } from '../middlewares/permission.js';
import {
  allocateQueueItem,
  completeQueueItem,
  enqueueSong,
  getSongByPublicId,
  listQueue,
  QueueError,
  requeueItem,
  removeQueueItem,
  searchSongs,
  skipQueueItem,
  startQueueItem,
  type QueueActor,
} from '../data/queue.js';
import {
  IdempotencyError,
  requestFingerprint,
  runIdempotently,
} from '../data/idempotency.js';
import type { QueueStatus } from '@tkk-music/api-client';

const queueRouter = Router();

type AsyncHandler = (request: Request, response: Response) => Promise<void>;

const respondWithError = (response: Response, error: unknown): void => {
  if (error instanceof QueueError || error instanceof IdempotencyError) {
    response.status(error.status).json({ error: error.code });
    return;
  }
  console.error('Queue API request failed', error);
  response.status(500).json({ error: 'internal_server_error' });
};

const safely = (handler: AsyncHandler) => async (request: Request, response: Response): Promise<void> => {
  try {
    await handler(request, response);
  } catch (error) {
    respondWithError(response, error);
  }
};

const actorFor = (request: Request): QueueActor => {
  if (!request.userInfo) throw new QueueError(401, 'unauthorised');
  return {
    type: 'user',
    userId: request.userInfo.databaseId,
    auditContext: getAuditContext(request),
  };
};

const parsePublicId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/i.test(value)) {
    throw new QueueError(400, 'invalid_public_id');
  }
  return value.toLowerCase();
};

const parseLimit = (value: unknown): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new QueueError(400, 'invalid_limit');
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new QueueError(400, 'invalid_limit');
  }
  return limit;
};

const parseCursor = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new QueueError(400, 'invalid_cursor');
  }
  return value;
};

const parseSongSearchQuery = (request: Request) => {
  const rawTerm = request.query['q'];
  if (typeof rawTerm !== 'string' || rawTerm.trim().length === 0) {
    throw new QueueError(400, 'search_term_required');
  }
  const cursor = parseCursor(request.query['cursor']);
  const limit = parseLimit(request.query['limit']);
  return {
    q: rawTerm,
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
};

const parseQueueQuery = (request: Request) => {
  const query = request.query;
  const rawStatus = query['status'];
  let status: QueueStatus | QueueStatus[] | undefined;
  if (rawStatus !== undefined) {
    const statusValues = Array.isArray(rawStatus) ? rawStatus : [rawStatus];
    const allowedStatuses: QueueStatus[] = ['queued', 'allocated', 'playing', 'played', 'skipped', 'removed'];
    if (statusValues.some(value => typeof value !== 'string' || !allowedStatuses.includes(value as QueueStatus))) {
      throw new QueueError(400, 'invalid_queue_filter');
    }
    status = statusValues as QueueStatus[];
  }
  let dynamicScheduleEntryId: number | undefined;
  const rawEntryId = query['dynamicScheduleEntryId'];
  if (rawEntryId !== undefined) {
    if (typeof rawEntryId !== 'string' || !/^\d+$/.test(rawEntryId)) {
      throw new QueueError(400, 'invalid_dynamic_schedule_entry_id');
    }
    dynamicScheduleEntryId = Number(rawEntryId);
    if (!Number.isSafeInteger(dynamicScheduleEntryId) || dynamicScheduleEntryId < 1) {
      throw new QueueError(400, 'invalid_dynamic_schedule_entry_id');
    }
  }
  const cursor = parseCursor(query['cursor']);
  const limit = parseLimit(query['limit']);
  return {
    ...(status === undefined ? {} : { status }),
    ...(dynamicScheduleEntryId === undefined ? {} : { dynamicScheduleEntryId }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
};

const mutation = (
  operation: string,
  successStatus: number,
  execute: (request: Request, actor: QueueActor) => Promise<unknown>,
) => safely(async (request, response) => {
  const actor = actorFor(request);
  const clientKey = request.get('Idempotency-Key');
  if (!clientKey) throw new IdempotencyError(400, 'idempotency_key_required');
  if (!/^[\x20-\x7e]{1,128}$/.test(clientKey)) {
    throw new IdempotencyError(400, 'idempotency_key_invalid');
  }

  const body = request.body;
  const fingerprint = requestFingerprint(request.method, request.path, body);
  const result = await runIdempotently(
    actor.userId!,
    operation,
    clientKey,
    fingerprint,
    async () => {
      try {
        return { status: successStatus, body: await execute(request, actor) };
      } catch (error) {
        if (error instanceof QueueError) {
          return { status: error.status, body: { error: error.code } };
        }
        throw error;
      }
    },
  );
  response.status(result.status).json(result.body);
});

queueRouter.get(
  '/songs',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.view'),
  safely(async (request, response) => {
    const page = await searchSongs(parseSongSearchQuery(request));
    response.json(page);
  }),
);

queueRouter.get(
  '/songs/:publicId',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.view'),
  safely(async (request, response) => {
    response.json(await getSongByPublicId(parsePublicId(request.params['publicId'])));
  }),
);

queueRouter.get(
  '/queue',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.view'),
  safely(async (request, response) => {
    response.json(await listQueue(parseQueueQuery(request)));
  }),
);

queueRouter.post(
  '/queue',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.manage'),
  mutation('queue.enqueue', 201, async (request, actor) => {
    const body = request.body as { songPublicId?: unknown } | undefined;
    const songPublicId = parsePublicId(body?.songPublicId);
    return enqueueSong(songPublicId, actor);
  }),
);

queueRouter.post(
  '/queue/:queueId/allocate',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.manage'),
  mutation('queue.allocate', 200, (request, actor) =>
    allocateQueueItem(parsePublicId(request.params['queueId']), actor),
  ),
);

queueRouter.post(
  '/queue/:queueId/start',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.manage'),
  mutation('queue.start', 200, (request, actor) =>
    startQueueItem(parsePublicId(request.params['queueId']), actor),
  ),
);

queueRouter.post(
  '/queue/:queueId/complete',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.manage'),
  mutation('queue.complete', 200, (request, actor) =>
    completeQueueItem(parsePublicId(request.params['queueId']), actor),
  ),
);

queueRouter.post(
  '/queue/:queueId/skip',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.manage'),
  mutation('queue.skip', 200, (request, actor) =>
    skipQueueItem(parsePublicId(request.params['queueId']), actor),
  ),
);

queueRouter.post(
  '/queue/:queueId/remove',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.manage'),
  mutation('queue.remove', 200, (request, actor) =>
    removeQueueItem(parsePublicId(request.params['queueId']), actor),
  ),
);

queueRouter.post(
  '/queue/:queueId/requeue',
  requireBearerToken,
  requireValidSession,
  requirePermission('queue.manage'),
  mutation('queue.requeue', 200, (request, actor) =>
    requeueItem(parsePublicId(request.params['queueId']), actor),
  ),
);

export default queueRouter;
