import { Router, type Request, type Response } from 'express';
import { getAuditContext, requireBearerToken, requireValidSession } from '../middlewares/auth.js';
import { requirePermission } from '../middlewares/permission.js';
import { getUserPermissions } from '../data/permissions.js';
import {
  getVotingBallot,
  getVotingPoll,
  getVotingResults,
  getVotingSettings,
  replaceVotingBallot,
  searchVotingCandidates,
  updateVotingSettings,
  VotingError,
} from '../data/voting.js';
import { isCalendarDate } from '../data/votingLogic.js';
import { QueueError } from '../data/queue.js';

const votingRouter = Router();

type AsyncHandler = (request: Request, response: Response) => Promise<void>;

const respondWithError = (response: Response, error: unknown): void => {
  if (error instanceof VotingError || error instanceof QueueError) {
    response.status(error.status).json({ error: error.code });
    return;
  }
  console.error('Voting API request failed', error);
  response.status(500).json({ error: 'internal_server_error' });
};

const safely = (handler: AsyncHandler) => async (request: Request, response: Response): Promise<void> => {
  try {
    await handler(request, response);
  } catch (error) {
    respondWithError(response, error);
  }
};

const actorId = (request: Request): number => {
  if (!request.userInfo) throw new VotingError(401, 'unauthorised');
  return request.userInfo.databaseId;
};

const parseDate = (value: unknown): string => {
  if (typeof value !== 'string' || !isCalendarDate(value)) throw new VotingError(400, 'invalid_date');
  return value;
};

const parsePageQuery = (request: Request) => {
  const rawTerm = request.query['q'];
  if (typeof rawTerm !== 'string' || rawTerm.trim().length === 0) {
    throw new VotingError(400, 'search_term_required');
  }
  const rawLimit = request.query['limit'];
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit)) throw new VotingError(400, 'invalid_limit');
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new VotingError(400, 'invalid_limit');
  }
  const rawCursor = request.query['cursor'];
  if (rawCursor !== undefined && (typeof rawCursor !== 'string' || rawCursor.length === 0)) {
    throw new VotingError(400, 'invalid_cursor');
  }
  return {
    q: rawTerm,
    ...(typeof rawCursor === 'string' ? { cursor: rawCursor } : {}),
    ...(limit === undefined ? {} : { limit }),
  };
};

const parseBallot = (value: unknown): string[] => {
  const body = value as { songPublicIds?: unknown } | undefined;
  if (!Array.isArray(body?.songPublicIds) || body.songPublicIds.length > 20) {
    throw new VotingError(400, 'invalid_ballot');
  }
  const songPublicIds = body.songPublicIds.map(songPublicId => {
    if (typeof songPublicId !== 'string' || !/^[0-9a-f]{32}$/i.test(songPublicId)) {
      throw new VotingError(400, 'invalid_public_id');
    }
    return songPublicId.toLowerCase();
  });
  if (new Set(songPublicIds).size !== songPublicIds.length) throw new VotingError(400, 'duplicate_song');
  return songPublicIds;
};

const parseSettings = (value: unknown) => {
  const body = value as { maxRankedSongs?: unknown; showLiveResults?: unknown } | undefined;
  if (
    !body ||
    !Number.isInteger(body.maxRankedSongs) ||
    Number(body.maxRankedSongs) < 1 ||
    Number(body.maxRankedSongs) > 20 ||
    typeof body.showLiveResults !== 'boolean'
  ) {
    throw new VotingError(400, 'invalid_voting_settings');
  }
  return { maxRankedSongs: Number(body.maxRankedSongs), showLiveResults: body.showLiveResults };
};

votingRouter.get(
  '/polls/:date',
  requireBearerToken,
  requireValidSession,
  safely(async (request, response) => {
    const date = parseDate(request.params['date']);
    const permissions = await getUserPermissions(request.userInfo!.userPublicId);
    response.json(await getVotingPoll(date, permissions.has('voting.manage')));
  }),
);

votingRouter.get(
  '/polls/:date/candidates',
  requireBearerToken,
  requireValidSession,
  safely(async (request, response) => {
    response.json(await searchVotingCandidates(parseDate(request.params['date']), parsePageQuery(request)));
  }),
);

votingRouter.get(
  '/polls/:date/ballot',
  requireBearerToken,
  requireValidSession,
  safely(async (request, response) => {
    response.json(await getVotingBallot(parseDate(request.params['date']), actorId(request)));
  }),
);

votingRouter.put(
  '/polls/:date/ballot',
  requireBearerToken,
  requireValidSession,
  safely(async (request, response) => {
    response.json(
      await replaceVotingBallot(
        parseDate(request.params['date']),
        actorId(request),
        parseBallot(request.body),
        getAuditContext(request),
      ),
    );
  }),
);

votingRouter.get(
  '/polls/:date/results',
  requireBearerToken,
  requireValidSession,
  safely(async (request, response) => {
    response.json(await getVotingResults(parseDate(request.params['date'])));
  }),
);

votingRouter.get(
  '/settings',
  requireBearerToken,
  requireValidSession,
  safely(async (_request, response) => {
    response.json(await getVotingSettings());
  }),
);

votingRouter.patch(
  '/settings',
  requireBearerToken,
  requireValidSession,
  requirePermission('voting.manage'),
  safely(async (request, response) => {
    response.json(await updateVotingSettings(parseSettings(request.body), actorId(request), getAuditContext(request)));
  }),
);

export default votingRouter;
