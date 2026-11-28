import assert from 'node:assert/strict';
import test from 'node:test';
import {
     addCalendarDays,
     isCalendarDate,
     localDateAt,
     localDateTimeToUtc,
     planVotingAllocations,
     rankCandidates,
     weekdayIndexMondayFirst,
} from '../dist/data/votingLogic.js';

test('uses Warsaw calendar dates and Monday-first weekday numbering', () => {
     assert.equal(localDateAt(new Date('2026-11-27T23:30:00.000Z')), '2026-11-28');
     assert.equal(addCalendarDays('2026-12-31', 1), '2027-01-01');
     assert.equal(weekdayIndexMondayFirst('2026-11-30'), 0);
     assert.equal(weekdayIndexMondayFirst('2026-11-29'), 6);
     assert.equal(isCalendarDate('2026-02-28'), true);
     assert.equal(isCalendarDate('2026-02-30'), false);
});

test('converts Warsaw local times across DST and rejects nonexistent clock times', () => {
     assert.equal(localDateTimeToUtc('2026-03-28', '00:00:00').toISOString(), '2026-03-27T23:00:00.000Z');
     assert.equal(localDateTimeToUtc('2026-10-25', '02:30:00').toISOString(), '2026-10-25T00:30:00.000Z');
     assert.throws(() => localDateTimeToUtc('2026-03-29', '02:30:00'), /nonexistent_local_time/);
});

test('scores N-down-to-one ballots and applies deterministic tie breakers', () => {
     const results = rankCandidates(
          [
               { songId: 1, title: 'Beta', durationMs: 120_000 },
               { songId: 2, title: 'Alpha', durationMs: 120_000 },
               { songId: 3, title: 'Zero', durationMs: 120_000 },
          ],
          [{ songIds: [1, 2] }, { songIds: [2, 1] }],
          3,
     );

     assert.deepEqual(
          results.map(({ songId, rank, totalPoints, firstPlaceVotes }) => ({ songId, rank, totalPoints, firstPlaceVotes })),
          [
               { songId: 2, rank: 1, totalPoints: 5, firstPlaceVotes: 1 },
               { songId: 1, rank: 2, totalPoints: 5, firstPlaceVotes: 1 },
               { songId: 3, rank: 3, totalPoints: 0, firstPlaceVotes: 0 },
          ],
     );
});

test('fits the highest-ranked available songs into entries without losing longer songs', () => {
     const allocations = planVotingAllocations(
          [
               { songId: 1, title: 'Long first choice', durationMs: 7 },
               { songId: 2, title: 'Short second choice', durationMs: 3 },
               { songId: 3, title: 'Short third choice', durationMs: 2 },
          ],
          [
               { dynamicScheduleEntryId: 10, availableDurationMs: 5, activeSongIds: [] },
               { dynamicScheduleEntryId: 11, availableDurationMs: 8, activeSongIds: [] },
          ],
     );

     assert.deepEqual(allocations, [
          { songId: 2, dynamicScheduleEntryId: 10 },
          { songId: 3, dynamicScheduleEntryId: 10 },
          { songId: 1, dynamicScheduleEntryId: 11 },
     ]);
});

test('repeats only after every catalog song is used and never within one entry', () => {
     const allocations = planVotingAllocations(
          [{ songId: 1, title: 'Only song', durationMs: 1 }],
          [
               { dynamicScheduleEntryId: 10, availableDurationMs: 3, activeSongIds: [] },
               { dynamicScheduleEntryId: 11, availableDurationMs: 3, activeSongIds: [] },
          ],
     );

     assert.deepEqual(allocations, [
          { songId: 1, dynamicScheduleEntryId: 10 },
          { songId: 1, dynamicScheduleEntryId: 11 },
     ]);
});

test('does not repeat songs in one entry or repeat before the catalog is exhausted', () => {
     const allocations = planVotingAllocations(
          [
               { songId: 1, title: 'First', durationMs: 2 },
               { songId: 2, title: 'Second', durationMs: 4 },
          ],
          [
               { dynamicScheduleEntryId: 10, availableDurationMs: 2, activeSongIds: [1] },
               { dynamicScheduleEntryId: 11, availableDurationMs: 1, activeSongIds: [] },
          ],
     );

     assert.deepEqual(allocations, []);
});
