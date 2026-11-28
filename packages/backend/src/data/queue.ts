import { randomUUIDv7 } from 'node:crypto';
import type { PoolConnection } from 'mariadb';
import type {
  AuditActorCode,
  AuditContext,
  QueueItem,
  QueuePage,
  QueueQuery,
  QueueStatus,
  SongPage,
  SongSearchQuery,
  SongSummary,
} from '@tkk-music/api-client';
import { getPool } from './db.js';
import { writeAuditLog } from './auditlog.js';

const defaultPageSize = 50;
const maximumPageSize = 100;
const queueLockName = 'tkk_music_queue_mutation';

export type QueueActor = {
  type: AuditActorCode;
  userId: number | null;
  auditContext?: AuditContext;
};

type QueueStatusRecord = {
  queue_status_id: number;
  status_code: QueueStatus;
};

type SongStatusRecord = {
  song_id: number;
  status_code: string;
  duration_ms: number | null;
};

type SongSummaryRecord = {
  song_id: number;
  public_id: string;
  title: string;
  duration_ms: number | null;
  album_public_id: string | null;
  album_title: string | null;
};

type SongArtistRecord = {
  song_id: number;
  public_id: string;
  display_name: string;
};

type AudioFileRecord = {
  song_id: number;
  format: string;
  bitrate_kbps: number | null;
  sample_rate_hz: number | null;
  channels: number | null;
  duration_ms: number | null;
  file_size_bytes: number | bigint | string | null;
  is_primary: number | boolean;
  storage_location: string;
};

type QueueItemRecord = {
  queue_id: number;
  public_id: string;
  status_code: QueueStatus;
  queue_position: number;
  allocated_dynamic_schedule_entry_id: number | null;
  allocated_position: number | null;
  added_at: Date;
  song_id: number;
};

export type VotingScheduleCapacity = {
  dynamicScheduleEntryId: number;
  availableDurationMs: number;
  activeSongIds: number[];
};

type QueueCursor = {
  position: number;
  queueId: number;
};

type SongCursor = {
  title: string;
  publicId: string;
};

type DynamicEntryRecord = {
  dynamic_schedule_entry_id: number;
  scheduled_start_at: Date;
  scheduled_end_at: Date;
  duration_ms: number | string;
};

type QueueEntryForAllocation = {
  queue_id: number;
  public_id: string;
  song_id: number;
  duration_ms: number | null;
  queue_position: number;
};

export type QueueAllocationCandidate = {
  queueId: number;
  songId: number;
  durationMs: number | null;
};

export type ScheduleAllocationCandidate = {
  dynamicScheduleEntryId: number;
  durationMs: number;
  allocatedDurationMs: number;
  activeSongIds: number[];
};

export type PlannedQueueAllocation = {
  queueId: number;
  songId: number;
  dynamicScheduleEntryId: number;
};

export type QueueAllocationPlan = {
  allocations: PlannedQueueAllocation[];
  blockedByDuplicateSong: boolean;
};

export class QueueError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'QueueError';
  }
}

const makePublicId = (): string => randomUUIDv7().replace(/-/g, '');

const pageSize = (limit: number | undefined): number =>
  Math.min(Math.max(limit ?? defaultPageSize, 1), maximumPageSize);

export const planFifoAllocations = (
  queueItems: readonly QueueAllocationCandidate[],
  scheduleEntries: readonly ScheduleAllocationCandidate[],
  maximumItems = Number.POSITIVE_INFINITY,
): QueueAllocationPlan => {
  const allocations: PlannedQueueAllocation[] = [];
  let queueItemIndex = 0;
  for (const scheduleEntry of scheduleEntries) {
    let remainingDuration = scheduleEntry.durationMs - scheduleEntry.allocatedDurationMs;
    if (remainingDuration <= 0) continue;
    const scheduledSongIds = new Set(scheduleEntry.activeSongIds);
    while (queueItemIndex < queueItems.length && allocations.length < maximumItems) {
      const queueItem = queueItems[queueItemIndex]!;
      if (queueItem.durationMs === null || !Number.isFinite(queueItem.durationMs) || queueItem.durationMs <= 0) {
        return { allocations, blockedByDuplicateSong: false };
      }
      if (scheduledSongIds.has(queueItem.songId) || queueItem.durationMs > remainingDuration) break;
      allocations.push({
        queueId: queueItem.queueId,
        songId: queueItem.songId,
        dynamicScheduleEntryId: scheduleEntry.dynamicScheduleEntryId,
      });
      scheduledSongIds.add(queueItem.songId);
      remainingDuration -= queueItem.durationMs;
      queueItemIndex++;
    }
    if (allocations.length >= maximumItems) break;
  }
  const oldestQueueItem = queueItems[0];
  const blockedByDuplicateSong =
    allocations.length === 0 &&
    oldestQueueItem !== undefined &&
    oldestQueueItem.durationMs !== null &&
    Number.isFinite(oldestQueueItem.durationMs) &&
    oldestQueueItem.durationMs > 0 &&
    scheduleEntries.length > 0 &&
    scheduleEntries.every(scheduleEntry => scheduleEntry.activeSongIds.includes(oldestQueueItem.songId));
  return { allocations, blockedByDuplicateSong };
};

const escapeLikeTerm = (value: string): string =>
  value.replace(/[!%_]/g, character => `!${character}`);

const parseQueueCursor = (cursor: string | undefined): QueueCursor | null => {
  if (cursor === undefined) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<QueueCursor>;
    if (
      typeof value.position !== 'number' ||
      !Number.isSafeInteger(value.position) ||
      typeof value.queueId !== 'number' ||
      !Number.isSafeInteger(value.queueId) ||
      value.position < 0 ||
      value.queueId < 1
    ) {
      throw new Error('invalid cursor payload');
    }
    return { position: value.position, queueId: value.queueId };
  } catch {
    throw new QueueError(400, 'invalid_cursor');
  }
};

const parseSongCursor = (cursor: string | undefined): SongCursor | null => {
  if (cursor === undefined) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<SongCursor>;
    if (
      typeof value.title !== 'string' ||
      typeof value.publicId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(value.publicId)
    ) {
      throw new Error('invalid cursor payload');
    }
    return { title: value.title, publicId: value.publicId };
  } catch {
    throw new QueueError(400, 'invalid_cursor');
  }
};

const encodeCursor = (value: QueueCursor | SongCursor): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const safeNumber = (value: number | bigint | string | null): number | null => {
  if (value === null) return null;
  const converted = Number(value);
  return Number.isSafeInteger(converted) && converted >= 0 ? converted : null;
};

const parseExternalUrl = (value: string): string | null => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
};

const placeholdersFor = (values: readonly unknown[]): string =>
  values.map(() => '?').join(', ');

export const effectiveSongDurationSql = (songAlias: string): string =>
  `COALESCE(NULLIF(${songAlias}.duration_ms, 0), (
     SELECT audio.duration_ms
     FROM song_audio_files AS audio
     JOIN audio_file_statuses AS file_statuses ON file_statuses.audio_file_status_id = audio.audio_file_status_id
     JOIN storage_backends AS backends ON backends.storage_backend_id = audio.storage_backend_id
     WHERE audio.song_id = ${songAlias}.song_id
       AND file_statuses.status_code = 'ready'
       AND backends.backend_code = 'external_url'
       AND audio.duration_ms > 0
       AND (audio.storage_location LIKE 'https://%' OR audio.storage_location LIKE 'http://%')
     ORDER BY audio.is_primary DESC, audio.song_audio_file_id
     LIMIT 1
   ))`;

export const withQueueTransaction = async <Result>(
  operation: (connection: PoolConnection) => Promise<Result>,
): Promise<Result> => {
  const connection = await getPool().getConnection();
  let transactionStarted = false;
  let queueLockAcquired = false;
  try {
    const lockRows = await connection.query<{ acquired: number | null }[]>(
      'SELECT GET_LOCK(?, 15) AS acquired;',
      [queueLockName],
    );
    queueLockAcquired = Number(lockRows[0]?.acquired) === 1;
    if (!queueLockAcquired) throw new QueueError(503, 'queue_busy');
    await connection.beginTransaction();
    transactionStarted = true;
    const result = await operation(connection);
    await connection.commit();
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) await connection.rollback();
    throw error;
  } finally {
    if (queueLockAcquired) {
      await connection.query('SELECT RELEASE_LOCK(?);', [queueLockName]).catch(() => undefined);
    }
    connection.release();
  }
};

const statusIds = async (
  connection: PoolConnection,
): Promise<Map<QueueStatus, number>> => {
  const rows = await connection.query<QueueStatusRecord[]>(
    'SELECT queue_status_id, status_code FROM queue_statuses;',
  );
  return new Map(rows.map(row => [row.status_code, Number(row.queue_status_id)]));
};

const actorTypeId = async (
  connection: PoolConnection,
  actorType: AuditActorCode,
): Promise<number> => {
  const rows = await connection.query<{ actor_type_id: number }[]>(
    'SELECT actor_type_id FROM actor_types WHERE actor_type_code = ?;',
    [actorType],
  );
  if (rows.length !== 1) throw new Error(`Unknown actor type: ${actorType}`);
  return Number(rows[0]!.actor_type_id);
};

export const loadSongSummaries = async (
  connection: PoolConnection,
  songIds: readonly number[],
): Promise<Map<number, SongSummary>> => {
  if (songIds.length === 0) return new Map();
  const placeholders = placeholdersFor(songIds);
  const [songRows, artistRows, audioRows] = await Promise.all([
    connection.query<SongSummaryRecord[]>(
      `SELECT s.song_id, LOWER(HEX(s.public_id)) AS public_id, s.title, s.duration_ms,
              LOWER(HEX(albums.public_id)) AS album_public_id, albums.title AS album_title
       FROM songs AS s
       LEFT JOIN albums ON albums.album_id = s.album_id
       WHERE s.song_id IN (${placeholders});`,
      songIds,
    ),
    connection.query<SongArtistRecord[]>(
      `SELECT song_artists.song_id, LOWER(HEX(artists.public_id)) AS public_id, artists.display_name
       FROM song_artists
       JOIN artists ON artists.artist_id = song_artists.artist_id
       WHERE song_artists.song_id IN (${placeholders})
       ORDER BY song_artists.song_id, song_artists.sort_order, artists.display_name;`,
      songIds,
    ),
    connection.query<AudioFileRecord[]>(
      `SELECT song_audio_files.song_id, audio_formats.format_code AS format,
              song_audio_files.bitrate_kbps, song_audio_files.sample_rate_hz,
              song_audio_files.channels, song_audio_files.duration_ms,
              song_audio_files.file_size_bytes, song_audio_files.is_primary,
              song_audio_files.storage_location
       FROM song_audio_files
       JOIN audio_formats ON audio_formats.audio_format_id = song_audio_files.audio_format_id
       JOIN audio_file_statuses ON audio_file_statuses.audio_file_status_id = song_audio_files.audio_file_status_id
       JOIN storage_backends ON storage_backends.storage_backend_id = song_audio_files.storage_backend_id
       WHERE song_audio_files.song_id IN (${placeholders})
         AND audio_file_statuses.status_code = 'ready'
         AND storage_backends.backend_code = 'external_url'
       ORDER BY song_audio_files.song_id, song_audio_files.is_primary DESC,
                song_audio_files.song_audio_file_id;`,
      songIds,
    ),
  ]);

  const artistsBySong = new Map<number, SongSummary['artists']>();
  for (const row of artistRows) {
    const artists = artistsBySong.get(row.song_id) ?? [];
    artists.push({ publicId: row.public_id.toLowerCase(), displayName: row.display_name });
    artistsBySong.set(row.song_id, artists);
  }

  const audioBySong = new Map<number, SongSummary['audioFiles']>();
  for (const row of audioRows) {
    const url = parseExternalUrl(row.storage_location);
    if (!url) continue;
    const audioFiles = audioBySong.get(row.song_id) ?? [];
    audioFiles.push({
      format: row.format,
      bitrateKbps: row.bitrate_kbps === null ? null : Number(row.bitrate_kbps),
      sampleRateHz: row.sample_rate_hz === null ? null : Number(row.sample_rate_hz),
      channels: row.channels === null ? null : Number(row.channels),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      fileSizeBytes: safeNumber(row.file_size_bytes),
      isPrimary: Boolean(row.is_primary),
      url,
    });
    audioBySong.set(row.song_id, audioFiles);
  }

  const songs = new Map<number, SongSummary>();
  for (const row of songRows) {
    const audioFiles = audioBySong.get(Number(row.song_id)) ?? [];
    const songDurationMs = row.duration_ms === null ? null : Number(row.duration_ms);
    songs.set(Number(row.song_id), {
      publicId: row.public_id.toLowerCase(),
      title: row.title,
      artists: artistsBySong.get(Number(row.song_id)) ?? [],
      album:
        row.album_public_id === null || row.album_title === null
          ? null
          : { publicId: row.album_public_id.toLowerCase(), title: row.album_title },
      durationMs:
        songDurationMs !== null && songDurationMs > 0
          ? songDurationMs
          : audioFiles.find(audioFile => audioFile.durationMs !== null && audioFile.durationMs > 0)?.durationMs ?? null,
      audioFiles,
    });
  }
  return songs;
};

const queueItemFromRecord = async (
  connection: PoolConnection,
  row: QueueItemRecord,
): Promise<QueueItem> => {
  const songs = await loadSongSummaries(connection, [Number(row.song_id)]);
  const song = songs.get(Number(row.song_id));
  if (!song) throw new Error(`Missing song ${row.song_id} for queue item ${row.queue_id}`);
  return {
    id: row.public_id.toLowerCase(),
    status: row.status_code,
    addedAt: row.added_at,
    queuePosition: Number(row.queue_position),
    dynamicScheduleEntryId:
      row.allocated_dynamic_schedule_entry_id === null
        ? null
        : Number(row.allocated_dynamic_schedule_entry_id),
    allocatedPosition:
      row.allocated_position === null ? null : Number(row.allocated_position),
    song,
  };
};

const getQueueItemRecord = async (
  connection: PoolConnection,
  publicId: string,
  lockRow = false,
): Promise<QueueItemRecord | null> => {
  const rows = await connection.query<QueueItemRecord[]>(
    `SELECT song_queue.queue_id, LOWER(HEX(song_queue.public_id)) AS public_id,
            queue_statuses.status_code, song_queue.queue_position,
            song_queue.allocated_dynamic_schedule_entry_id,
            song_queue.allocated_position, song_queue.added_at, song_queue.song_id
     FROM song_queue
     JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
     WHERE song_queue.public_id = UNHEX(?)${lockRow ? ' FOR UPDATE' : ''};`,
    [publicId],
  );
  return rows[0] ?? null;
};

const writeQueueAudit = async (
  connection: PoolConnection,
  actor: QueueActor,
  action: 'queue.enqueue' | 'queue.allocate' | 'queue.start' | 'queue.complete' | 'queue.skip' | 'queue.remove' | 'queue.requeue',
  queuePublicId: string,
  oldValue: unknown,
  newValue: unknown,
): Promise<void> => {
  await writeAuditLog(
    {
      action,
      actorType: actor.type,
      actorUserId: actor.userId,
      targetType: 'queue_item',
      targetId: queuePublicId,
      oldValue,
      newValue,
      ...actor.auditContext,
    },
    connection,
  );
};

const nextQueuePosition = async (connection: PoolConnection): Promise<number> => {
  const rows = await connection.query<{ next_position: number | bigint }[]>(
    'SELECT COALESCE(MAX(queue_position), 0) + 1 AS next_position FROM song_queue;',
  );
  return Number(rows[0]!.next_position);
};

const queueItemBySongId = async (
  connection: PoolConnection,
  queueId: number,
): Promise<QueueItem> => {
  const rows = await connection.query<QueueItemRecord[]>(
    `SELECT song_queue.queue_id, LOWER(HEX(song_queue.public_id)) AS public_id,
            queue_statuses.status_code, song_queue.queue_position,
            song_queue.allocated_dynamic_schedule_entry_id,
            song_queue.allocated_position, song_queue.added_at, song_queue.song_id
     FROM song_queue
     JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
     WHERE song_queue.queue_id = ?;`,
    [queueId],
  );
  if (rows.length !== 1) throw new Error(`Missing queue item ${queueId}`);
  return queueItemFromRecord(connection, rows[0]!);
};

export const enqueueSong = async (
  songPublicId: string,
  actor: QueueActor,
): Promise<QueueItem> =>
  withQueueTransaction(async connection => {
    const songRows = await connection.query<SongStatusRecord[]>(
      `SELECT songs.song_id, song_statuses.status_code,
              ${effectiveSongDurationSql('songs')} AS duration_ms
       FROM songs
       JOIN song_statuses ON song_statuses.song_status_id = songs.song_status_id
       WHERE songs.public_id = UNHEX(?);`,
      [songPublicId],
    );
    if (songRows.length === 0) throw new QueueError(404, 'song_not_found');
    const song = songRows[0]!;
    const playableAudioRows = await connection.query<{ storage_location: string }[]>(
      `SELECT song_audio_files.storage_location
       FROM song_audio_files
       JOIN audio_file_statuses ON audio_file_statuses.audio_file_status_id = song_audio_files.audio_file_status_id
       JOIN storage_backends ON storage_backends.storage_backend_id = song_audio_files.storage_backend_id
       WHERE song_audio_files.song_id = ?
         AND audio_file_statuses.status_code = 'ready'
         AND storage_backends.backend_code = 'external_url';`,
      [song.song_id],
    );
    const hasPlayableAudio = playableAudioRows.some(row => parseExternalUrl(row.storage_location) !== null);
    if (song.status_code !== 'active' || !hasPlayableAudio || Number(song.duration_ms ?? 0) <= 0) {
      throw new QueueError(409, 'song_not_queueable');
    }

    const statuses = await statusIds(connection);
    const queuedStatusId = statuses.get('queued');
    if (queuedStatusId === undefined) throw new Error('Missing queue status: queued');
    const publicId = makePublicId();
    const actorType = await actorTypeId(connection, actor.type);
    const position = await nextQueuePosition(connection);
    const result = await connection.query<{ insertId: number | bigint }>(
      `INSERT INTO song_queue
         (public_id, song_id, queue_status_id, queue_position, added_by_user_id, added_by_actor_type_id)
       VALUES (UNHEX(?), ?, ?, ?, ?, ?);`,
      [publicId, song.song_id, queuedStatusId, position, actor.userId, actorType],
    );
    const item = await queueItemBySongId(connection, Number(result.insertId));
    await writeQueueAudit(connection, actor, 'queue.enqueue', publicId, null, {
      status: 'queued',
      songPublicId,
      queuePosition: position,
    });
    return item;
  });

export const getSongByPublicId = async (publicId: string): Promise<SongSummary> => {
  const connection = await getPool().getConnection();
  try {
    const rows = await connection.query<{ song_id: number }[]>(
      `SELECT songs.song_id
       FROM songs
       JOIN song_statuses ON song_statuses.song_status_id = songs.song_status_id
       WHERE songs.public_id = UNHEX(?) AND song_statuses.status_code = 'active';`,
      [publicId],
    );
    if (rows.length === 0) throw new QueueError(404, 'song_not_found');
    const songs = await loadSongSummaries(connection, [Number(rows[0]!.song_id)]);
    const song = songs.get(Number(rows[0]!.song_id));
    if (!song) throw new QueueError(404, 'song_not_found');
    return song;
  } finally {
    connection.release();
  }
};

export const searchSongs = async (query: SongSearchQuery): Promise<SongPage> => {
  if (!query.q.trim()) throw new QueueError(400, 'search_term_required');
  const cursor = parseSongCursor(query.cursor);
  const limit = pageSize(query.limit);
  const pattern = `%${escapeLikeTerm(query.q.trim().toLowerCase())}%`;
  const where: string[] = [
    "song_statuses.status_code = 'active'",
    "EXISTS (SELECT 1 FROM song_audio_files AS candidate_audio JOIN audio_file_statuses AS candidate_status ON candidate_status.audio_file_status_id = candidate_audio.audio_file_status_id JOIN storage_backends AS candidate_backend ON candidate_backend.storage_backend_id = candidate_audio.storage_backend_id WHERE candidate_audio.song_id = songs.song_id AND candidate_status.status_code = 'ready' AND candidate_backend.backend_code = 'external_url' AND (candidate_audio.storage_location LIKE 'https://%' OR candidate_audio.storage_location LIKE 'http://%'))",
    `${effectiveSongDurationSql('songs')} > 0`,
    "(LOWER(songs.title) LIKE ? ESCAPE '!' OR LOWER(artists.display_name) LIKE ? ESCAPE '!' OR LOWER(albums.title) LIKE ? ESCAPE '!')",
  ];
  const parameters: unknown[] = [pattern, pattern, pattern];
  if (cursor) {
    where.push('(LOWER(songs.title) > ? OR (LOWER(songs.title) = ? AND songs.public_id > UNHEX(?)))');
    parameters.push(cursor.title, cursor.title, cursor.publicId);
  }
  parameters.push(limit + 1);

  const connection = await getPool().getConnection();
  try {
    const rows = await connection.query<{
      song_id: number;
      title_order: string;
      public_id: string;
    }[]>(
      `SELECT DISTINCT songs.song_id, LOWER(songs.title) AS title_order,
              LOWER(HEX(songs.public_id)) AS public_id
       FROM songs
       JOIN song_statuses ON song_statuses.song_status_id = songs.song_status_id
       LEFT JOIN albums ON albums.album_id = songs.album_id
       LEFT JOIN song_artists ON song_artists.song_id = songs.song_id
       LEFT JOIN artists ON artists.artist_id = song_artists.artist_id
       WHERE ${where.join(' AND ')}
       ORDER BY title_order, songs.public_id
       LIMIT ?;`,
      parameters,
    );
    const hasNextPage = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const songs = await loadSongSummaries(connection, pageRows.map(row => Number(row.song_id)));
    const items = pageRows.flatMap(row => {
      const song = songs.get(Number(row.song_id));
      return song ? [song] : [];
    });
    const lastRow = pageRows.at(-1);
    return {
      items,
      nextCursor:
        hasNextPage && lastRow
          ? encodeCursor({ title: lastRow.title_order, publicId: lastRow.public_id.toLowerCase() })
          : null,
    };
  } finally {
    connection.release();
  }
};

export const listQueue = async (query: QueueQuery = {}): Promise<QueuePage> => {
  const cursor = parseQueueCursor(query.cursor);
  const limit = pageSize(query.limit);
  const where: string[] = [];
  const parameters: unknown[] = [];
  const requestedStatuses = query.status === undefined
    ? []
    : Array.isArray(query.status)
      ? query.status
      : [query.status];
  if (requestedStatuses.length > 0) {
    where.push(`queue_statuses.status_code IN (${placeholdersFor(requestedStatuses)})`);
    parameters.push(...requestedStatuses);
  }
  if (query.dynamicScheduleEntryId !== undefined) {
    where.push('song_queue.allocated_dynamic_schedule_entry_id = ?');
    parameters.push(query.dynamicScheduleEntryId);
  }
  if (cursor) {
    where.push('(song_queue.queue_position > ? OR (song_queue.queue_position = ? AND song_queue.queue_id > ?))');
    parameters.push(cursor.position, cursor.position, cursor.queueId);
  }
  parameters.push(limit + 1);

  const connection = await getPool().getConnection();
  try {
    const rows = await connection.query<QueueItemRecord[]>(
      `SELECT song_queue.queue_id, LOWER(HEX(song_queue.public_id)) AS public_id,
              queue_statuses.status_code, song_queue.queue_position,
              song_queue.allocated_dynamic_schedule_entry_id,
              song_queue.allocated_position, song_queue.added_at, song_queue.song_id
       FROM song_queue
       JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY song_queue.queue_position, song_queue.queue_id
       LIMIT ?;`,
      parameters,
    );
    const hasNextPage = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const songs = await loadSongSummaries(connection, pageRows.map(row => Number(row.song_id)));
    const items = pageRows.flatMap(row => {
      const song = songs.get(Number(row.song_id));
      return song
        ? [{
            id: row.public_id.toLowerCase(),
            status: row.status_code,
            addedAt: row.added_at,
            queuePosition: Number(row.queue_position),
            dynamicScheduleEntryId:
              row.allocated_dynamic_schedule_entry_id === null
                ? null
                : Number(row.allocated_dynamic_schedule_entry_id),
            allocatedPosition:
              row.allocated_position === null ? null : Number(row.allocated_position),
            song,
          } satisfies QueueItem]
        : [];
    });
    const lastRow = pageRows.at(-1);
    return {
      items,
      nextCursor:
        hasNextPage && lastRow
          ? encodeCursor({ position: Number(lastRow.queue_position), queueId: Number(lastRow.queue_id) })
          : null,
    };
  } finally {
    connection.release();
  }
};

const getPendingQueueRows = async (
  connection: PoolConnection,
): Promise<QueueEntryForAllocation[]> =>
  connection.query<QueueEntryForAllocation[]>(
    `SELECT song_queue.queue_id, LOWER(HEX(song_queue.public_id)) AS public_id,
            song_queue.song_id, ${effectiveSongDurationSql('songs')} AS duration_ms, song_queue.queue_position
     FROM song_queue
     JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
     JOIN songs ON songs.song_id = song_queue.song_id
     WHERE queue_statuses.status_code = 'queued'
     ORDER BY song_queue.queue_position, song_queue.queue_id;`,
  );

const getLatestAllocatedEntry = async (
  connection: PoolConnection,
  throughScheduleDate?: string,
): Promise<{ dynamicScheduleEntryId: number; scheduledStartAt: Date } | null> => {
  const dateFilter = throughScheduleDate === undefined ? '' : 'AND dynamic_schedule_entries.schedule_date <= ?';
  const rows = await connection.query<{
    dynamic_schedule_entry_id: number;
    scheduled_start_at: Date;
  }[]>(
    `SELECT dynamic_schedule_entries.dynamic_schedule_entry_id,
            dynamic_schedule_entries.scheduled_start_at
     FROM song_queue
     JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
     JOIN dynamic_schedule_entries ON dynamic_schedule_entries.dynamic_schedule_entry_id = song_queue.allocated_dynamic_schedule_entry_id
     WHERE song_queue.allocated_dynamic_schedule_entry_id IS NOT NULL
       AND queue_statuses.status_code <> 'removed'
       ${dateFilter}
     ORDER BY song_queue.queue_position DESC, song_queue.queue_id DESC
     LIMIT 1;`,
    throughScheduleDate === undefined ? [] : [throughScheduleDate],
  );
  const row = rows[0];
  return row
    ? {
        dynamicScheduleEntryId: Number(row.dynamic_schedule_entry_id),
        scheduledStartAt: row.scheduled_start_at,
      }
    : null;
};

const getAvailableEntries = async (
  connection: PoolConnection,
  firstEntry: { dynamicScheduleEntryId: number; scheduledStartAt: Date } | null,
  throughScheduleDate?: string,
): Promise<DynamicEntryRecord[]> => {
  const parameters: unknown[] = [];
  const dateFilter = throughScheduleDate === undefined ? '' : 'AND dynamic_schedule_entries.schedule_date <= ?';
  if (throughScheduleDate !== undefined) parameters.push(throughScheduleDate);
  let firstEntryFilter = '';
  if (firstEntry) {
    firstEntryFilter = `AND (dynamic_schedule_entries.scheduled_start_at > ? OR
          (dynamic_schedule_entries.scheduled_start_at = ? AND dynamic_schedule_entries.dynamic_schedule_entry_id >= ?))`;
    parameters.push(firstEntry.scheduledStartAt, firstEntry.scheduledStartAt, firstEntry.dynamicScheduleEntryId);
  }
  return connection.query<DynamicEntryRecord[]>(
    `SELECT dynamic_schedule_entries.dynamic_schedule_entry_id,
            dynamic_schedule_entries.scheduled_start_at,
            dynamic_schedule_entries.scheduled_end_at,
            TIMESTAMPDIFF(
              MICROSECOND,
              GREATEST(dynamic_schedule_entries.scheduled_start_at, CURRENT_TIMESTAMP(6)),
              dynamic_schedule_entries.scheduled_end_at
            ) / 1000 AS duration_ms
     FROM dynamic_schedule_entries
     JOIN dynamic_schedule_entry_statuses
       ON dynamic_schedule_entry_statuses.dynamic_schedule_entry_status_id = dynamic_schedule_entries.dynamic_schedule_entry_status_id
     WHERE dynamic_schedule_entry_statuses.status_code = 'playable'
       AND dynamic_schedule_entries.scheduled_end_at > CURRENT_TIMESTAMP(6)
       ${dateFilter}
       ${firstEntryFilter}
     ORDER BY dynamic_schedule_entries.scheduled_start_at,
              dynamic_schedule_entries.dynamic_schedule_entry_id
     FOR UPDATE;`,
    parameters,
  );
};

const allocatedDuration = async (
  connection: PoolConnection,
  dynamicScheduleEntryId: number,
): Promise<number> => {
  const rows = await connection.query<{ duration_ms: number | bigint | string | null }[]>(
    `SELECT COALESCE(SUM(${effectiveSongDurationSql('songs')}), 0) AS duration_ms
     FROM song_queue
     JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
     JOIN songs ON songs.song_id = song_queue.song_id
     WHERE song_queue.allocated_dynamic_schedule_entry_id = ?
       AND queue_statuses.status_code IN ('allocated', 'playing');`,
    [dynamicScheduleEntryId],
  );
  return Number(rows[0]?.duration_ms ?? 0);
};

const activeSongIdsInEntry = async (
  connection: PoolConnection,
  dynamicScheduleEntryId: number,
): Promise<number[]> => {
  const rows = await connection.query<{ song_id: number }[]>(
    `SELECT song_queue.song_id
     FROM song_queue
     JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
     WHERE song_queue.allocated_dynamic_schedule_entry_id = ?
       AND queue_statuses.status_code IN ('allocated', 'playing');`,
    [dynamicScheduleEntryId],
  );
  return rows.map(row => Number(row.song_id));
};

const nextAllocatedPosition = async (
  connection: PoolConnection,
  dynamicScheduleEntryId: number,
): Promise<number> => {
  const rows = await connection.query<{ next_position: number | bigint }[]>(
    `SELECT COALESCE(MAX(allocated_position), 0) + 1 AS next_position
     FROM song_queue
     WHERE allocated_dynamic_schedule_entry_id = ?;`,
    [dynamicScheduleEntryId],
  );
  return Number(rows[0]!.next_position);
};

const allocatePendingRows = async (
  connection: PoolConnection,
  actor: QueueActor,
  maximumItems = Number.POSITIVE_INFINITY,
  throughScheduleDate?: string,
): Promise<{ allocatedCount: number; blockedByDuplicateSong: boolean }> => {
  const pendingRows = await getPendingQueueRows(connection);
  if (pendingRows.length === 0) return { allocatedCount: 0, blockedByDuplicateSong: false };
  const latestEntry = await getLatestAllocatedEntry(connection, throughScheduleDate);
  const entries = await getAvailableEntries(connection, latestEntry, throughScheduleDate);
  const queueCandidates = pendingRows.map(row => ({
    queueId: Number(row.queue_id),
    songId: Number(row.song_id),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
  }));
  const scheduleCandidates: ScheduleAllocationCandidate[] = [];
  for (const entry of entries) {
    const dynamicScheduleEntryId = Number(entry.dynamic_schedule_entry_id);
    scheduleCandidates.push({
      dynamicScheduleEntryId,
      durationMs: Number(entry.duration_ms),
      allocatedDurationMs: await allocatedDuration(connection, dynamicScheduleEntryId),
      activeSongIds: await activeSongIdsInEntry(connection, dynamicScheduleEntryId),
    });
  }
  const plan = planFifoAllocations(queueCandidates, scheduleCandidates, maximumItems);
  if (plan.allocations.length === 0) {
    return { allocatedCount: 0, blockedByDuplicateSong: plan.blockedByDuplicateSong };
  }
  const statuses = await statusIds(connection);
  const allocatedStatusId = statuses.get('allocated');
  if (allocatedStatusId === undefined) throw new Error('Missing queue status: allocated');
  const rowsByQueueId = new Map(pendingRows.map(row => [Number(row.queue_id), row]));
  for (const allocation of plan.allocations) {
    const pendingItem = rowsByQueueId.get(allocation.queueId);
    if (!pendingItem) throw new Error(`Missing queued item ${allocation.queueId}`);
    const position = await nextAllocatedPosition(connection, allocation.dynamicScheduleEntryId);
    await connection.query(
      `UPDATE song_queue
       SET queue_status_id = ?, allocated_dynamic_schedule_entry_id = ?,
           allocated_position = ?, allocated_at = CURRENT_TIMESTAMP(6)
       WHERE queue_id = ?;`,
      [allocatedStatusId, allocation.dynamicScheduleEntryId, position, allocation.queueId],
    );
    await writeQueueAudit(
      connection,
      actor,
      'queue.allocate',
      pendingItem.public_id.toLowerCase(),
      { status: 'queued' },
      {
        status: 'allocated',
        dynamicScheduleEntryId: allocation.dynamicScheduleEntryId,
        allocatedPosition: position,
      },
    );
  }
  return { allocatedCount: plan.allocations.length, blockedByDuplicateSong: false };
};

export const allocateQueuedSongs = async (): Promise<number> =>
  withQueueTransaction(async connection => {
    const result = await allocatePendingRows(connection, { type: 'system', userId: null });
    return result.allocatedCount;
  });

export const allocateQueuedSongsThroughDate = async (targetDate: string): Promise<number> =>
  withQueueTransaction(async connection => {
    const result = await allocatePendingRows(
      connection,
      { type: 'system', userId: null },
      Number.POSITIVE_INFINITY,
      targetDate,
    );
    return result.allocatedCount;
  });

export const getVotingScheduleCapacity = async (
  connection: PoolConnection,
  targetDate: string,
): Promise<VotingScheduleCapacity[]> => {
  const rows = await connection.query<{
    dynamic_schedule_entry_id: number;
    duration_ms: number | bigint | string;
  }[]>(
    `SELECT dynamic_schedule_entries.dynamic_schedule_entry_id,
            TIMESTAMPDIFF(
              MICROSECOND,
              GREATEST(dynamic_schedule_entries.scheduled_start_at, CURRENT_TIMESTAMP(6)),
              dynamic_schedule_entries.scheduled_end_at
            ) / 1000 AS duration_ms
     FROM dynamic_schedule_entries
     JOIN dynamic_schedule_entry_statuses
       ON dynamic_schedule_entry_statuses.dynamic_schedule_entry_status_id = dynamic_schedule_entries.dynamic_schedule_entry_status_id
     WHERE dynamic_schedule_entries.schedule_date = ?
       AND dynamic_schedule_entries.scheduled_end_at > CURRENT_TIMESTAMP(6)
       AND dynamic_schedule_entry_statuses.status_code IN ('playable', 'in_progress')
     ORDER BY dynamic_schedule_entries.scheduled_start_at, dynamic_schedule_entries.dynamic_schedule_entry_id
     FOR UPDATE;`,
    [targetDate],
  );
  const capacities: VotingScheduleCapacity[] = [];
  for (const row of rows) {
    const dynamicScheduleEntryId = Number(row.dynamic_schedule_entry_id);
    const allocatedMs = await allocatedDuration(connection, dynamicScheduleEntryId);
    capacities.push({
      dynamicScheduleEntryId,
      availableDurationMs: Math.max(0, Number(row.duration_ms) - allocatedMs),
      activeSongIds: await activeSongIdsInEntry(connection, dynamicScheduleEntryId),
    });
  }
  return capacities;
};

export type VotingQueueSelection = {
  songId: number;
  dynamicScheduleEntryId: number;
};

export const enqueueVotingSelections = async (
  connection: PoolConnection,
  pollId: number,
  selections: readonly VotingQueueSelection[],
  actor: QueueActor,
): Promise<void> => {
  if (selections.length === 0) return;
  const statuses = await statusIds(connection);
  const allocatedStatusId = statuses.get('allocated');
  if (allocatedStatusId === undefined) throw new Error('Missing queue status: allocated');
  const systemActorTypeId = await actorTypeId(connection, 'system');
  let queuePosition = await nextQueuePosition(connection);
  const allocatedPositions = new Map<number, number>();
  for (const selection of selections) {
    let allocatedPosition = allocatedPositions.get(selection.dynamicScheduleEntryId);
    if (allocatedPosition === undefined) {
      allocatedPosition = await nextAllocatedPosition(connection, selection.dynamicScheduleEntryId);
    }
    const publicId = makePublicId();
    await connection.query(
      `INSERT INTO song_queue
         (public_id, song_id, queue_status_id, queue_position, added_by_actor_type_id,
          voting_poll_id, allocated_dynamic_schedule_entry_id, allocated_position, allocated_at)
       VALUES (UNHEX(?), ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(6));`,
      [
        publicId,
        selection.songId,
        allocatedStatusId,
        queuePosition++,
        systemActorTypeId,
        pollId,
        selection.dynamicScheduleEntryId,
        allocatedPosition,
      ],
    );
    allocatedPositions.set(selection.dynamicScheduleEntryId, allocatedPosition + 1);
    await writeQueueAudit(
      connection,
      actor,
      'queue.allocate',
      publicId,
      { status: 'queued' },
      {
        status: 'allocated',
        dynamicScheduleEntryId: selection.dynamicScheduleEntryId,
        allocatedPosition,
        votingPollId: pollId,
      },
    );
  }
};

export const allocateQueueItem = async (
  queuePublicId: string,
  actor: QueueActor,
): Promise<QueueItem> =>
  withQueueTransaction(async connection => {
    const requestedItem = await getQueueItemRecord(connection, queuePublicId, true);
    if (!requestedItem) throw new QueueError(404, 'queue_item_not_found');
    if (requestedItem.status_code !== 'queued') throw new QueueError(409, 'queue_invalid_transition');
    const pendingRows = await getPendingQueueRows(connection);
    if (Number(pendingRows[0]?.queue_id) !== Number(requestedItem.queue_id)) {
      throw new QueueError(409, 'queue_invalid_transition');
    }
    const allocation = await allocatePendingRows(connection, actor, 1);
    if (allocation.allocatedCount === 0) {
      throw new QueueError(
        409,
        allocation.blockedByDuplicateSong ? 'queue_duplicate_song_in_block' : 'queue_capacity_exceeded',
      );
    }
    return queueItemBySongId(connection, Number(requestedItem.queue_id));
  });

const transitionQueueItem = async (
  queuePublicId: string,
  actor: QueueActor,
  action: 'queue.start' | 'queue.complete' | 'queue.skip' | 'queue.remove' | 'queue.requeue',
): Promise<QueueItem> =>
  withQueueTransaction(async connection => {
    const item = await getQueueItemRecord(connection, queuePublicId, true);
    if (!item) throw new QueueError(404, 'queue_item_not_found');

    const allowedFrom: Record<typeof action, readonly QueueStatus[]> = {
      'queue.start': ['allocated'],
      'queue.complete': ['playing'],
      'queue.skip': ['queued', 'allocated', 'playing'],
      'queue.remove': ['queued', 'allocated'],
      'queue.requeue': ['allocated'],
    };
    if (!allowedFrom[action].includes(item.status_code)) {
      throw new QueueError(409, 'queue_invalid_transition');
    }

    const statuses = await statusIds(connection);
    const nextStatus: Record<typeof action, QueueStatus> = {
      'queue.start': 'playing',
      'queue.complete': 'played',
      'queue.skip': 'skipped',
      'queue.remove': 'removed',
      'queue.requeue': 'queued',
    };
    const nextStatusId = statuses.get(nextStatus[action]);
    if (nextStatusId === undefined) throw new Error(`Missing queue status: ${nextStatus[action]}`);

    let oldScheduleStatus: string | undefined;
    let newScheduleStatus: string | undefined;
    if (action === 'queue.start') {
      const scheduleRows = await connection.query<{
        dynamic_schedule_entry_status_id: number;
        status_code: string;
      }[]>(
        `SELECT dynamic_schedule_entries.dynamic_schedule_entry_status_id,
                dynamic_schedule_entry_statuses.status_code
         FROM dynamic_schedule_entries
         JOIN dynamic_schedule_entry_statuses
           ON dynamic_schedule_entry_statuses.dynamic_schedule_entry_status_id = dynamic_schedule_entries.dynamic_schedule_entry_status_id
         WHERE dynamic_schedule_entries.dynamic_schedule_entry_id = ?
         FOR UPDATE;`,
        [item.allocated_dynamic_schedule_entry_id],
      );
      oldScheduleStatus = scheduleRows[0]?.status_code;
      if (oldScheduleStatus !== 'playable' && oldScheduleStatus !== 'in_progress') {
        throw new QueueError(409, 'queue_invalid_transition');
      }
      const playingRows = await connection.query<{ playing_count: number }[]>(
        `SELECT COUNT(*) AS playing_count
         FROM song_queue
         JOIN queue_statuses ON queue_statuses.queue_status_id = song_queue.queue_status_id
         WHERE song_queue.allocated_dynamic_schedule_entry_id = ?
           AND queue_statuses.status_code = 'playing';`,
        [item.allocated_dynamic_schedule_entry_id],
      );
      if (Number(playingRows[0]?.playing_count ?? 0) > 0) {
        throw new QueueError(409, 'queue_playback_already_active');
      }
      if (oldScheduleStatus === 'playable') {
        const inProgressRows = await connection.query<{ dynamic_schedule_entry_status_id: number }[]>(
          `SELECT dynamic_schedule_entry_status_id
           FROM dynamic_schedule_entry_statuses
           WHERE status_code = 'in_progress';`,
        );
        if (inProgressRows.length !== 1) throw new Error('Missing dynamic schedule status: in_progress');
        await connection.query(
          `UPDATE dynamic_schedule_entries
           SET dynamic_schedule_entry_status_id = ?, updated_by_user_id = ?, updated_by_actor_type_id = ?
           WHERE dynamic_schedule_entry_id = ?;`,
          [
            inProgressRows[0]!.dynamic_schedule_entry_status_id,
            actor.userId,
            await actorTypeId(connection, actor.type),
            item.allocated_dynamic_schedule_entry_id,
          ],
        );
        newScheduleStatus = 'in_progress';
      }
    }

    const position = action === 'queue.requeue' ? await nextQueuePosition(connection) : undefined;
    const updateParts = ['queue_status_id = ?'];
    const updateParameters: unknown[] = [nextStatusId];
    if (action === 'queue.complete') updateParts.push('played_at = CURRENT_TIMESTAMP(6)');
    if (action === 'queue.requeue') {
      updateParts.push(
        'queue_position = ?',
        'allocated_dynamic_schedule_entry_id = NULL',
        'allocated_position = NULL',
        'allocated_at = NULL',
      );
      updateParameters.push(position);
    }
    updateParameters.push(item.queue_id);
    await connection.query(
      `UPDATE song_queue SET ${updateParts.join(', ')} WHERE queue_id = ?;`,
      updateParameters,
    );
    const newValue: Record<string, unknown> = {
      status: nextStatus[action],
    };
    if (position !== undefined) newValue['queuePosition'] = position;
    if (newScheduleStatus !== undefined) newValue['dynamicScheduleEntryStatus'] = newScheduleStatus;
    await writeQueueAudit(
      connection,
      actor,
      action,
      item.public_id.toLowerCase(),
      { status: item.status_code, ...(oldScheduleStatus ? { dynamicScheduleEntryStatus: oldScheduleStatus } : {}) },
      newValue,
    );
    return queueItemBySongId(connection, Number(item.queue_id));
  });

export const startQueueItem = (publicId: string, actor: QueueActor): Promise<QueueItem> =>
  transitionQueueItem(publicId, actor, 'queue.start');

export const completeQueueItem = (publicId: string, actor: QueueActor): Promise<QueueItem> =>
  transitionQueueItem(publicId, actor, 'queue.complete');

export const skipQueueItem = (publicId: string, actor: QueueActor): Promise<QueueItem> =>
  transitionQueueItem(publicId, actor, 'queue.skip');

export const removeQueueItem = (publicId: string, actor: QueueActor): Promise<QueueItem> =>
  transitionQueueItem(publicId, actor, 'queue.remove');

export const requeueItem = (publicId: string, actor: QueueActor): Promise<QueueItem> =>
  transitionQueueItem(publicId, actor, 'queue.requeue');

export const startQueueAllocationWorker = (intervalMs = 30_000): (() => void) => {
  let allocationRunning = false;
  let workerStopped = false;
  const allocate = async (): Promise<void> => {
    if (allocationRunning || workerStopped) return;
    allocationRunning = true;
    try {
      const allocatedCount = await allocateQueuedSongs();
      if (allocatedCount > 0) {
        console.info('Allocated queued songs', { count: allocatedCount });
      }
    } catch (error) {
      console.error('Queue allocation worker failed', error);
    } finally {
      allocationRunning = false;
    }
  };
  const interval = setInterval(() => void allocate(), intervalMs);
  void allocate();
  return () => {
    workerStopped = true;
    clearInterval(interval);
  };
};
