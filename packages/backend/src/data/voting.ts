import type { PoolConnection } from 'mariadb';
import type {
  SongPage,
  VotingBallot,
  VotingPoll,
  VotingResults,
  VotingSettings,
} from '@tkk-music/api-client';
import { getPool } from './db.js';
import { tryWriteAuditLog, writeAuditLog, type AuditContext } from './auditlog.js';
import {
  allocateQueuedSongsThroughDate,
  effectiveSongDurationSql,
  enqueueVotingSelections,
  getVotingScheduleCapacity,
  loadSongSummaries,
  searchSongs,
  withQueueTransaction,
  type QueueActor,
} from './queue.js';
import {
  addCalendarDays,
  dateTimeToSqlUtc,
  isCalendarDate,
  localDateAt,
  localDateTimeToUtc,
  planVotingAllocations,
  rankCandidates,
  VOTING_TIME_ZONE,
  weekdayIndexMondayFirst,
  type RankedBallot,
  type RankedCandidate,
} from './votingLogic.js';

const defaultSettings: VotingSettings = { maxRankedSongs: 5, showLiveResults: false };

type SettingsRow = {
  max_ranked_songs: number;
  show_live_results: number | boolean;
};

type PollRow = {
  daily_voting_poll_id: number;
  target_date: string;
  state_code: VotingPoll['state'];
  max_ranked_songs: number;
  generation_error: string | null;
  ballot_cutoff_at: Date;
};

type StaticBlockRow = {
  static_schedule_block_id: number;
  day_of_week: number | null;
  start_time: string;
  end_time: string;
};

type CandidateRow = {
  song_id: number;
  title: string;
  duration_ms: number | bigint | string;
};

export class VotingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'VotingError';
  }
}

class ScheduleGenerationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ScheduleGenerationError';
  }
}

const withTransaction = async <Result>(
  operation: (connection: PoolConnection) => Promise<Result>,
): Promise<Result> => {
  const connection = await getPool().getConnection();
  let started = false;
  try {
    await connection.beginTransaction();
    started = true;
    const result = await operation(connection);
    await connection.commit();
    started = false;
    return result;
  } catch (error) {
    if (started) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const getSettings = async (connection: PoolConnection): Promise<VotingSettings> => {
  const rows = await connection.query<SettingsRow[]>(
    `SELECT max_ranked_songs, show_live_results
     FROM voting_settings
     WHERE voting_settings_id = 1;`,
  );
  const row = rows[0];
  if (!row) return defaultSettings;
  return {
    maxRankedSongs: Number(row.max_ranked_songs),
    showLiveResults: Boolean(row.show_live_results),
  };
};

export const getVotingSettings = async (): Promise<VotingSettings> => {
  const connection = await getPool().getConnection();
  try {
    return await getSettings(connection);
  } finally {
    connection.release();
  }
};

export const updateVotingSettings = async (
  settings: VotingSettings,
  userId: number,
  context: AuditContext = {},
): Promise<VotingSettings> => {
  if (!Number.isInteger(settings.maxRankedSongs) || settings.maxRankedSongs < 1 || settings.maxRankedSongs > 20) {
    throw new VotingError(400, 'invalid_max_ranked_songs');
  }
  return withTransaction(async connection => {
    const oldSettings = await getSettings(connection);
    await connection.query(
      `UPDATE voting_settings
       SET max_ranked_songs = ?, show_live_results = ?, updated_by_user_id = ?
       WHERE voting_settings_id = 1;`,
      [settings.maxRankedSongs, settings.showLiveResults, userId],
    );
    await writeAuditLog(
      {
        action: 'voting.settings.update',
        actorType: 'user',
        actorUserId: userId,
        targetType: 'voting_settings',
        targetId: 1,
        oldValue: oldSettings,
        newValue: settings,
        ...context,
      },
      connection,
    );
    return settings;
  });
};

const systemActorId = async (connection: PoolConnection): Promise<number> => {
  const rows = await connection.query<{ actor_type_id: number }[]>(
    `SELECT actor_type_id FROM actor_types WHERE actor_type_code = 'system';`,
  );
  if (rows.length !== 1) throw new Error('Missing system actor type');
  return Number(rows[0]!.actor_type_id);
};

const playableStatusId = async (connection: PoolConnection): Promise<number> => {
  const rows = await connection.query<{ dynamic_schedule_entry_status_id: number }[]>(
    `SELECT dynamic_schedule_entry_status_id
     FROM dynamic_schedule_entry_statuses
     WHERE status_code = 'playable';`,
  );
  if (rows.length !== 1) throw new Error('Missing playable schedule status');
  return Number(rows[0]!.dynamic_schedule_entry_status_id);
};

const pollForDate = async (
  connection: PoolConnection,
  targetDate: string,
  lock = false,
): Promise<PollRow | null> => {
  const rows = await connection.query<PollRow[]>(
    `SELECT daily_voting_poll_id, DATE_FORMAT(target_date, '%Y-%m-%d') AS target_date,
            state_code, max_ranked_songs, generation_error, ballot_cutoff_at
     FROM daily_voting_polls
     WHERE target_date = ?${lock ? ' FOR UPDATE' : ''};`,
    [targetDate],
  );
  return rows[0] ?? null;
};

const ensureScheduleEntries = async (
  connection: PoolConnection,
  targetDate: string,
): Promise<'created' | 'existing' | 'no_schedule'> => {
  const existing = await connection.query<{ count: number }[]>(
    `SELECT COUNT(*) AS count FROM dynamic_schedule_entries WHERE schedule_date = ?;`,
    [targetDate],
  );
  if (Number(existing[0]?.count ?? 0) > 0) return 'existing';

  const weekday = weekdayIndexMondayFirst(targetDate);
  const blocks = await connection.query<StaticBlockRow[]>(
    `SELECT static_schedule_block_id, day_of_week, TIME_FORMAT(start_time, '%H:%i:%s') AS start_time,
            TIME_FORMAT(end_time, '%H:%i:%s') AS end_time
     FROM static_schedule_blocks
     WHERE is_active = TRUE AND (day_of_week = ? OR day_of_week IS NULL)
     ORDER BY start_time, static_schedule_block_id
     FOR UPDATE;`,
    [weekday],
  );
  if (blocks.length === 0) return 'no_schedule';

  const intervals = blocks.map(block => {
    const start = localDateTimeToUtc(targetDate, block.start_time);
    const endDate = block.end_time <= block.start_time ? addCalendarDays(targetDate, 1) : targetDate;
    const end = localDateTimeToUtc(endDate, block.end_time);
    if (end <= start) throw new ScheduleGenerationError('invalid_schedule_interval');
    return { block, start, end };
  });
  const sorted = [...intervals].sort((left, right) => left.start.getTime() - right.start.getTime());
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index - 1]!.end > sorted[index]!.start) {
      throw new ScheduleGenerationError('overlapping_static_blocks');
    }
  }

  const previousDate = addCalendarDays(targetDate, -1);
  const previousOvernight = await connection.query<{ scheduled_start_at: Date; scheduled_end_at: Date }[]>(
    `SELECT scheduled_start_at, scheduled_end_at
     FROM dynamic_schedule_entries
     WHERE schedule_date = ? AND scheduled_end_at > ?;`,
    [previousDate, dateTimeToSqlUtc(sorted[0]!.start)],
  );
  for (const previous of previousOvernight) {
    if (sorted.some(interval => previous.scheduled_start_at < interval.end && previous.scheduled_end_at > interval.start)) {
      throw new ScheduleGenerationError('overlapping_static_blocks');
    }
  }

  const statusId = await playableStatusId(connection);
  const actorId = await systemActorId(connection);
  for (const interval of intervals) {
    await connection.query(
      `INSERT INTO dynamic_schedule_entries
         (static_schedule_block_id, schedule_date, scheduled_start_at, scheduled_end_at,
          dynamic_schedule_entry_status_id, updated_by_actor_type_id)
       VALUES (?, ?, ?, ?, ?, ?);`,
      [
        interval.block.static_schedule_block_id,
        targetDate,
        dateTimeToSqlUtc(interval.start),
        dateTimeToSqlUtc(interval.end),
        statusId,
        actorId,
      ],
    );
  }
  return 'created';
};

const createPollRow = async (
  connection: PoolConnection,
  targetDate: string,
  state: VotingPoll['state'],
  maxRankedSongs: number,
  generationError: string | null,
): Promise<void> => {
  const openedAt = localDateTimeToUtc(addCalendarDays(targetDate, -1), '00:00:00');
  const cutoffAt = localDateTimeToUtc(targetDate, '00:00:00');
  await connection.query(
    `INSERT INTO daily_voting_polls
       (target_date, state_code, max_ranked_songs, generation_error, opened_at, ballot_cutoff_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       state_code = VALUES(state_code),
       max_ranked_songs = VALUES(max_ranked_songs),
       generation_error = VALUES(generation_error),
       opened_at = VALUES(opened_at),
       ballot_cutoff_at = VALUES(ballot_cutoff_at);`,
    [targetDate, state, maxRankedSongs, generationError, dateTimeToSqlUtc(openedAt), dateTimeToSqlUtc(cutoffAt)],
  );
};

export const ensureVotingPoll = async (targetDate: string): Promise<void> => {
  if (!isCalendarDate(targetDate)) throw new VotingError(400, 'invalid_date');
  try {
    await withTransaction(async connection => {
      const existing = await pollForDate(connection, targetDate, true);
      if (existing) {
        if (!['no_schedule', 'generation_failed'].includes(existing.state_code)) return;
        const cutoffRows = await connection.query<{ is_before_cutoff: number }[]>(
          `SELECT CURRENT_TIMESTAMP(6) < ballot_cutoff_at AS is_before_cutoff
           FROM daily_voting_polls WHERE daily_voting_poll_id = ?;`,
          [existing.daily_voting_poll_id],
        );
        if (!Boolean(cutoffRows[0]?.is_before_cutoff)) return;
      }
      const settings = await getSettings(connection);
      const schedule = await ensureScheduleEntries(connection, targetDate);
      const missedBallotWindow = localDateAt(new Date()) >= targetDate;
      await createPollRow(
        connection,
        targetDate,
        schedule === 'no_schedule' ? 'no_schedule' : 'open',
        settings.maxRankedSongs,
        schedule === 'no_schedule'
          ? 'no_active_schedule_blocks'
          : missedBallotWindow
            ? 'poll_created_after_ballot_cutoff'
            : null,
      );
    });
  } catch (error) {
    if (!(error instanceof ScheduleGenerationError)) throw error;
    await withTransaction(async connection => {
      const existing = await pollForDate(connection, targetDate, true);
      if (existing && !['no_schedule', 'generation_failed'].includes(existing.state_code)) return;
      const settings = await getSettings(connection);
      await createPollRow(connection, targetDate, 'generation_failed', settings.maxRankedSongs, error.code);
    });
  }
};

export const ensureCurrentDaySchedule = async (targetDate: string): Promise<void> => {
  if (!isCalendarDate(targetDate)) throw new VotingError(400, 'invalid_date');
  try {
    await withTransaction(connection => ensureScheduleEntries(connection, targetDate));
  } catch (error) {
    console.error('Current day schedule generation failed', { targetDate, error });
  }
};

export const getVotingPoll = async (
  targetDate: string,
  includeGenerationError: boolean,
): Promise<{ poll: VotingPoll | null }> => {
  const connection = await getPool().getConnection();
  try {
    const row = await pollForDate(connection, targetDate);
    if (!row || row.state_code === 'no_schedule' || row.state_code === 'generation_failed') {
      if (!row) return { poll: null };
      return {
        poll: includeGenerationError
          ? {
              targetDate: row.target_date,
              state: row.state_code,
              maxRankedSongs: Number(row.max_ranked_songs),
              ballotCutoffAt: row.ballot_cutoff_at,
              generationError: row.generation_error,
            }
          : null,
      };
    }
    return {
      poll: {
        targetDate: row.target_date,
        state: row.state_code,
        maxRankedSongs: Number(row.max_ranked_songs),
        ballotCutoffAt: row.ballot_cutoff_at,
        generationError: includeGenerationError ? row.generation_error : null,
      },
    };
  } finally {
    connection.release();
  }
};

export const searchVotingCandidates = async (
  targetDate: string,
  query: { q: string; cursor?: string; limit?: number },
): Promise<SongPage> => {
  const connection = await getPool().getConnection();
  try {
    const poll = await pollForDate(connection, targetDate);
    if (!poll || poll.state_code !== 'open' || new Date(poll.ballot_cutoff_at).getTime() <= Date.now()) {
      throw new VotingError(409, 'voting_closed');
    }
  } finally {
    connection.release();
  }
  return searchSongs(query);
};

const ballotForUser = async (
  connection: PoolConnection,
  pollId: number,
  userId: number,
): Promise<VotingBallot> => {
  const rows = await connection.query<{ song_public_id: string | null; submitted_at: Date }[]>(
    `SELECT LOWER(HEX(s.public_id)) AS song_public_id, b.submitted_at
     FROM daily_voting_ballots AS b
     LEFT JOIN daily_voting_ballot_items AS i
       ON i.daily_voting_poll_id = b.daily_voting_poll_id AND i.user_id = b.user_id
     LEFT JOIN songs AS s ON s.song_id = i.song_id
     WHERE b.daily_voting_poll_id = ? AND b.user_id = ?
     ORDER BY i.rank_position;`,
    [pollId, userId],
  );
  return rows.length === 0
    ? { songPublicIds: [], submittedAt: null }
    : {
        songPublicIds: rows.flatMap(row => (row.song_public_id === null ? [] : [row.song_public_id.toLowerCase()])),
        submittedAt: rows[0]!.submitted_at,
      };
};

export const getVotingBallot = async (targetDate: string, userId: number): Promise<VotingBallot> => {
  const connection = await getPool().getConnection();
  try {
    const poll = await pollForDate(connection, targetDate);
    if (!poll) return { songPublicIds: [], submittedAt: null };
    return ballotForUser(connection, poll.daily_voting_poll_id, userId);
  } finally {
    connection.release();
  }
};

export const replaceVotingBallot = async (
  targetDate: string,
  userId: number,
  songPublicIds: readonly string[],
  context: AuditContext = {},
): Promise<VotingBallot> => {
  if (!isCalendarDate(targetDate)) throw new VotingError(400, 'invalid_date');
  return withTransaction(async connection => {
    const poll = await pollForDate(connection, targetDate, true);
    if (!poll || poll.state_code !== 'open') throw new VotingError(409, 'voting_closed');
    const cutoffRows = await connection.query<{ is_open: number }[]>(
      `SELECT CURRENT_TIMESTAMP(6) < ballot_cutoff_at AS is_open
       FROM daily_voting_polls WHERE daily_voting_poll_id = ?;`,
      [poll.daily_voting_poll_id],
    );
    if (!Boolean(cutoffRows[0]?.is_open)) throw new VotingError(409, 'voting_closed');
    if (songPublicIds.length > Number(poll.max_ranked_songs)) throw new VotingError(400, 'too_many_ranked_songs');
    if (new Set(songPublicIds).size !== songPublicIds.length) throw new VotingError(400, 'duplicate_song');

    if (songPublicIds.length === 0) {
      await connection.query(
        `DELETE FROM daily_voting_ballots
         WHERE daily_voting_poll_id = ? AND user_id = ?;`,
        [poll.daily_voting_poll_id, userId],
      );
      await tryWriteAuditLog(
        {
          action: 'voting.ballot.submit',
          actorType: 'user',
          actorUserId: userId,
          targetType: 'daily_voting_poll',
          targetId: poll.daily_voting_poll_id,
          newValue: { withdrawn: true, rankedSongCount: 0 },
          ...context,
        },
        connection,
      );
      return { songPublicIds: [], submittedAt: null };
    }

    const validSongs = await connection.query<{ song_id: number }[]>(
      `SELECT songs.song_id
       FROM songs
       JOIN song_statuses ON song_statuses.song_status_id = songs.song_status_id
       WHERE songs.public_id IN (${songPublicIds.map(() => 'UNHEX(?)').join(', ')})
         AND song_statuses.status_code = 'active'
         AND ${effectiveSongDurationSql('songs')} > 0
         AND EXISTS (
           SELECT 1
           FROM song_audio_files AS audio
           JOIN audio_file_statuses AS audio_status ON audio_status.audio_file_status_id = audio.audio_file_status_id
           JOIN storage_backends AS backend ON backend.storage_backend_id = audio.storage_backend_id
           WHERE audio.song_id = songs.song_id AND audio_status.status_code = 'ready'
             AND backend.backend_code = 'external_url'
             AND (audio.storage_location LIKE 'https://%' OR audio.storage_location LIKE 'http://%')
         );`,
      songPublicIds,
    );
    if (validSongs.length !== songPublicIds.length) throw new VotingError(400, 'song_not_queueable');
    const songIdsByPublicId = await connection.query<{ song_id: number; public_id: string }[]>(
      `SELECT song_id, LOWER(HEX(public_id)) AS public_id FROM songs WHERE public_id IN (${songPublicIds.map(() => 'UNHEX(?)').join(', ')});`,
      songPublicIds,
    );
    const songIdMap = new Map(songIdsByPublicId.map(row => [row.public_id.toLowerCase(), Number(row.song_id)]));
    const orderedSongIds = songPublicIds.map(publicId => songIdMap.get(publicId.toLowerCase()));
    if (orderedSongIds.some(songId => songId === undefined)) throw new VotingError(400, 'song_not_queueable');

    await connection.query(
      `INSERT INTO daily_voting_ballots (daily_voting_poll_id, user_id)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE submitted_at = CURRENT_TIMESTAMP(6);`,
      [poll.daily_voting_poll_id, userId],
    );
    await connection.query(
      `DELETE FROM daily_voting_ballot_items
       WHERE daily_voting_poll_id = ? AND user_id = ?;`,
      [poll.daily_voting_poll_id, userId],
    );
    for (const [index, songId] of orderedSongIds.entries()) {
      await connection.query(
        `INSERT INTO daily_voting_ballot_items
           (daily_voting_poll_id, user_id, song_id, rank_position)
         VALUES (?, ?, ?, ?);`,
        [poll.daily_voting_poll_id, userId, songId, index + 1],
      );
    }
    await tryWriteAuditLog(
      {
        action: 'voting.ballot.submit',
        actorType: 'user',
        actorUserId: userId,
        targetType: 'daily_voting_poll',
        targetId: poll.daily_voting_poll_id,
        newValue: { withdrawn: false, rankedSongCount: orderedSongIds.length },
        ...context,
      },
      connection,
    );
    return ballotForUser(connection, poll.daily_voting_poll_id, userId);
  });
};

const getRankedCandidates = async (connection: PoolConnection): Promise<RankedCandidate[]> => {
  const rows = await connection.query<CandidateRow[]>(
    `SELECT songs.song_id, songs.title, ${effectiveSongDurationSql('songs')} AS duration_ms
     FROM songs
     JOIN song_statuses ON song_statuses.song_status_id = songs.song_status_id
     WHERE song_statuses.status_code = 'active'
       AND ${effectiveSongDurationSql('songs')} > 0
       AND EXISTS (
         SELECT 1
         FROM song_audio_files AS audio
         JOIN audio_file_statuses AS audio_status ON audio_status.audio_file_status_id = audio.audio_file_status_id
         JOIN storage_backends AS backend ON backend.storage_backend_id = audio.storage_backend_id
         WHERE audio.song_id = songs.song_id AND audio_status.status_code = 'ready'
           AND backend.backend_code = 'external_url'
           AND (audio.storage_location LIKE 'https://%' OR audio.storage_location LIKE 'http://%')
       )
     ORDER BY LOWER(songs.title), songs.public_id;`,
  );
  return rows.map(row => ({ songId: Number(row.song_id), title: row.title, durationMs: Number(row.duration_ms) }));
};

const getRankedBallots = async (connection: PoolConnection, pollId: number): Promise<RankedBallot[]> => {
  const rows = await connection.query<{ user_id: number; song_id: number; rank_position: number }[]>(
    `SELECT user_id, song_id, rank_position
     FROM daily_voting_ballot_items
     WHERE daily_voting_poll_id = ?
     ORDER BY user_id, rank_position;`,
    [pollId],
  );
  const byUser = new Map<number, number[]>();
  for (const row of rows) {
    const songIds = byUser.get(Number(row.user_id)) ?? [];
    songIds.push(Number(row.song_id));
    byUser.set(Number(row.user_id), songIds);
  }
  return [...byUser.values()].map(songIds => ({ songIds }));
};

export const getVotingResults = async (targetDate: string): Promise<VotingResults> => {
  const connection = await getPool().getConnection();
  try {
    const poll = await pollForDate(connection, targetDate);
    if (!poll || poll.state_code === 'no_schedule' || poll.state_code === 'generation_failed') {
      throw new VotingError(404, 'voting_poll_not_found');
    }
    const settings = await getSettings(connection);
    if (poll.state_code !== 'closed' && !settings.showLiveResults) {
      return { targetDate, resultsAvailable: false, items: [] };
    }
    if (poll.state_code === 'closed') {
      const rows = await connection.query<{
        song_id: number;
        final_rank: number;
        total_points: number;
        first_place_votes: number;
        selected_for_queue: number | boolean;
      }[]>(
        `SELECT song_id, final_rank, total_points, first_place_votes, selected_for_queue
         FROM daily_voting_results
         WHERE daily_voting_poll_id = ?
         ORDER BY final_rank;`,
        [poll.daily_voting_poll_id],
      );
      const summaries = await loadSongSummaries(connection, rows.map(row => Number(row.song_id)));
      return {
        targetDate,
        resultsAvailable: true,
        items: rows.flatMap(row => {
          const song = summaries.get(Number(row.song_id));
          return song
            ? [{
                song,
                rank: Number(row.final_rank),
                totalPoints: Number(row.total_points),
                firstPlaceVotes: Number(row.first_place_votes),
                selectedForQueue: Boolean(row.selected_for_queue),
              }]
            : [];
        }),
      };
    }
    const candidates = await getRankedCandidates(connection);
    const ballots = await getRankedBallots(connection, poll.daily_voting_poll_id);
    const ranking = rankCandidates(candidates, ballots, Number(poll.max_ranked_songs));
    const summaries = await loadSongSummaries(connection, ranking.map(candidate => candidate.songId));
    return {
      targetDate,
      resultsAvailable: true,
      items: ranking.flatMap(result => {
        const song = summaries.get(result.songId);
        return song
          ? [{
              song,
              rank: result.rank,
              totalPoints: result.totalPoints,
              firstPlaceVotes: result.firstPlaceVotes,
              selectedForQueue: false,
            }]
          : [];
      }),
    };
  } finally {
    connection.release();
  }
};

export const finalizeVotingPoll = async (targetDate: string): Promise<boolean> => {
  await allocateQueuedSongsThroughDate(targetDate);
  return withQueueTransaction(async connection => {
    const poll = await pollForDate(connection, targetDate, true);
    if (!poll || poll.state_code === 'closed' || poll.state_code === 'no_schedule' || poll.state_code === 'generation_failed') return false;
    const cutoffRows = await connection.query<{ is_due: number }[]>(
      `SELECT CURRENT_TIMESTAMP(6) >= ballot_cutoff_at AS is_due
       FROM daily_voting_polls WHERE daily_voting_poll_id = ?;`,
      [poll.daily_voting_poll_id],
    );
    if (!Boolean(cutoffRows[0]?.is_due)) return false;
    await connection.query(
      `UPDATE daily_voting_polls SET state_code = 'filling'
       WHERE daily_voting_poll_id = ?;`,
      [poll.daily_voting_poll_id],
    );

    const candidates = await getRankedCandidates(connection);
    const ballots = await getRankedBallots(connection, poll.daily_voting_poll_id);
    const ranked = rankCandidates(candidates, ballots, Number(poll.max_ranked_songs));
    const capacities = await getVotingScheduleCapacity(connection, targetDate);
    const allocations = planVotingAllocations(
      ranked,
      capacities.map(entry => ({
        dynamicScheduleEntryId: entry.dynamicScheduleEntryId,
        availableDurationMs: entry.availableDurationMs,
        activeSongIds: entry.activeSongIds,
      })),
    );
    const selectedSongIds = new Set(allocations.map(item => item.songId));
    await connection.query(`DELETE FROM daily_voting_results WHERE daily_voting_poll_id = ?;`, [poll.daily_voting_poll_id]);
    for (const result of ranked) {
      await connection.query(
        `INSERT INTO daily_voting_results
           (daily_voting_poll_id, song_id, final_rank, total_points, first_place_votes, selected_for_queue)
         VALUES (?, ?, ?, ?, ?, ?);`,
        [
          poll.daily_voting_poll_id,
          result.songId,
          result.rank,
          result.totalPoints,
          result.firstPlaceVotes,
          selectedSongIds.has(result.songId),
        ],
      );
    }
    const actor: QueueActor = { type: 'system', userId: null };
    await enqueueVotingSelections(connection, poll.daily_voting_poll_id, allocations, actor);
    await connection.query(
      `UPDATE daily_voting_polls
       SET state_code = 'closed', closed_at = CURRENT_TIMESTAMP(6)
       WHERE daily_voting_poll_id = ?;`,
      [poll.daily_voting_poll_id],
    );
    await writeAuditLog(
      {
        action: 'voting.poll.close',
        actorType: 'system',
        targetType: 'daily_voting_poll',
        targetId: poll.daily_voting_poll_id,
        newValue: { targetDate, allocatedSongs: allocations.length },
      },
      connection,
    );
    return true;
  });
};

export const runVotingMaintenance = async (now = new Date()): Promise<void> => {
  const today = localDateAt(now, VOTING_TIME_ZONE);
  const tomorrow = addCalendarDays(today, 1);
  await ensureCurrentDaySchedule(today);
  await ensureVotingPoll(today);
  await ensureVotingPoll(tomorrow);
  await finalizeVotingPoll(today);
};

export const startVotingWorker = (intervalMs = 30_000): (() => void) => {
  let running = false;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      await runVotingMaintenance();
    } catch (error) {
      console.error('Voting maintenance failed', error);
    } finally {
      running = false;
    }
  };
  const interval = setInterval(() => void tick(), intervalMs);
  void tick();
  return () => {
    stopped = true;
    clearInterval(interval);
  };
};
