export const VOTING_TIME_ZONE = 'Europe/Warsaw';

export type RankedCandidate = {
  songId: number;
  title: string;
  durationMs: number;
};

export type RankedBallot = {
  songIds: readonly number[];
};

export type RankedResult = RankedCandidate & {
  rank: number;
  totalPoints: number;
  firstPlaceVotes: number;
};

export type VotingScheduleEntry = {
  dynamicScheduleEntryId: number;
  availableDurationMs: number;
  activeSongIds: readonly number[];
};

export type VotingAllocation = {
  songId: number;
  dynamicScheduleEntryId: number;
};

const datePattern = /^(\d{4})-(\d{2})-(\d{2})$/;

export const isCalendarDate = (value: string): boolean => {
  const match = datePattern.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day;
};

export const addCalendarDays = (date: string, days: number): string => {
  if (!isCalendarDate(date) || !Number.isInteger(days)) throw new TypeError('Invalid calendar date');
  const [year, month, day] = date.split('-').map(Number);
  const value = new Date(Date.UTC(year!, month! - 1, day! + days));
  return `${value.getUTCFullYear().toString().padStart(4, '0')}-${(value.getUTCMonth() + 1).toString().padStart(2, '0')}-${value.getUTCDate().toString().padStart(2, '0')}`;
};

export const localDateAt = (instant: Date, timeZone = VOTING_TIME_ZONE): string => {
  const values = new Map<string, string>(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(instant)
      .map(part => [part.type, part.value] as const),
  );
  return `${values.get('year')}-${values.get('month')}-${values.get('day')}`;
};

const dateTimeParts = (instant: Date, timeZone: string): number[] => {
  const values = new Map<string, string>(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(instant)
      .map(part => [part.type, part.value] as const),
  );
  return ['year', 'month', 'day', 'hour', 'minute', 'second'].map(key => Number(values.get(key)));
};

export const localDateTimeToUtc = (
  date: string,
  time: string,
  timeZone = VOTING_TIME_ZONE,
): Date => {
  if (!isCalendarDate(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) {
    throw new TypeError('Invalid local date or time');
  }
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute, second] = time.split(':').map(Number);
  if (hour! > 23 || minute! > 59 || second! > 59) throw new TypeError('Invalid local time');
  const wallClockMs = Date.UTC(year!, month! - 1, day!, hour!, minute!, second!);
  const offsets = new Set<number>();
  for (let deltaMinutes = -36 * 60; deltaMinutes <= 36 * 60; deltaMinutes += 30) {
    const sample = new Date(wallClockMs + deltaMinutes * 60_000);
    const [localYear, localMonth, localDay, localHour, localMinute, localSecond] = dateTimeParts(sample, timeZone);
    offsets.add(Date.UTC(localYear!, localMonth! - 1, localDay!, localHour!, localMinute!, localSecond!) - sample.getTime());
  }

  const candidates = [...offsets]
    .map(offset => new Date(wallClockMs - offset))
    .filter(candidate => {
      const [localYear, localMonth, localDay, localHour, localMinute, localSecond] = dateTimeParts(candidate, timeZone);
      return (
        localYear === year &&
        localMonth === month &&
        localDay === day &&
        localHour === hour &&
        localMinute === minute &&
        localSecond === second
      );
    })
    .sort((left, right) => left.getTime() - right.getTime());
  if (candidates.length === 0) throw new RangeError('nonexistent_local_time');
  return candidates[0]!;
};

export const weekdayIndexMondayFirst = (date: string): number => {
  if (!isCalendarDate(date)) throw new TypeError('Invalid calendar date');
  const [year, month, day] = date.split('-').map(Number);
  return (new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay() + 6) % 7;
};

export const rankCandidates = (
  candidates: readonly RankedCandidate[],
  ballots: readonly RankedBallot[],
  maxRankedSongs: number,
): RankedResult[] => {
  if (!Number.isInteger(maxRankedSongs) || maxRankedSongs < 1 || maxRankedSongs > 20) {
    throw new RangeError('maxRankedSongs must be between 1 and 20');
  }
  const results = new Map<number, RankedResult>();
  for (const candidate of candidates) {
    if (!Number.isSafeInteger(candidate.songId) || candidate.songId < 1) throw new TypeError('Invalid song ID');
    if (!Number.isFinite(candidate.durationMs) || candidate.durationMs <= 0) throw new TypeError('Invalid song duration');
    if (results.has(candidate.songId)) throw new TypeError('Duplicate voting candidate');
    results.set(candidate.songId, { ...candidate, rank: 0, totalPoints: 0, firstPlaceVotes: 0 });
  }
  for (const ballot of ballots) {
    const seen = new Set<number>();
    ballot.songIds.slice(0, maxRankedSongs).forEach((songId, index) => {
      if (seen.has(songId)) return;
      seen.add(songId);
      const result = results.get(songId);
      if (!result) return;
      result.totalPoints += maxRankedSongs - index;
      if (index === 0) result.firstPlaceVotes++;
    });
  }
  return [...results.values()]
    .sort(
      (left, right) =>
        right.totalPoints - left.totalPoints ||
        right.firstPlaceVotes - left.firstPlaceVotes ||
        left.title.toLowerCase().localeCompare(right.title.toLowerCase(), 'en') ||
        left.songId - right.songId,
    )
    .map((result, index) => ({ ...result, rank: index + 1 }));
};

export const planVotingAllocations = (
  rankedCandidates: readonly RankedCandidate[],
  scheduleEntries: readonly VotingScheduleEntry[],
): VotingAllocation[] => {
  const allocations: VotingAllocation[] = [];
  const selectedSongIds = new Set<number>();
  let catalogExhaustedAtEntry = -1;

  for (let entryIndex = 0; entryIndex < scheduleEntries.length; entryIndex++) {
    const entry = scheduleEntries[entryIndex]!;
    let remainingDuration = entry.availableDurationMs;
    const activeSongIds = new Set(entry.activeSongIds);
    if (!Number.isFinite(remainingDuration) || remainingDuration <= 0) continue;
    while (true) {
      const candidate = rankedCandidates.find(
        item => !selectedSongIds.has(item.songId) && !activeSongIds.has(item.songId) && item.durationMs <= remainingDuration,
      );
      if (!candidate) break;
      allocations.push({ songId: candidate.songId, dynamicScheduleEntryId: entry.dynamicScheduleEntryId });
      selectedSongIds.add(candidate.songId);
      activeSongIds.add(candidate.songId);
      remainingDuration -= candidate.durationMs;
      if (selectedSongIds.size === rankedCandidates.length) catalogExhaustedAtEntry = entryIndex;
    }
  }

  if (rankedCandidates.length === 0 || selectedSongIds.size < rankedCandidates.length) return allocations;
  for (let entryIndex = catalogExhaustedAtEntry + 1; entryIndex < scheduleEntries.length; entryIndex++) {
    const entry = scheduleEntries[entryIndex]!;
    let remainingDuration = entry.availableDurationMs;
    const activeSongIds = new Set(entry.activeSongIds);
    if (!Number.isFinite(remainingDuration) || remainingDuration <= 0) continue;
    while (true) {
      const candidate = rankedCandidates.find(item => !activeSongIds.has(item.songId) && item.durationMs <= remainingDuration);
      if (!candidate) break;
      allocations.push({ songId: candidate.songId, dynamicScheduleEntryId: entry.dynamicScheduleEntryId });
      activeSongIds.add(candidate.songId);
      remainingDuration -= candidate.durationMs;
    }
  }
  return allocations;
};

export const dateTimeToSqlUtc = (date: Date): string =>
  date.toISOString().slice(0, 19).replace('T', ' ');
