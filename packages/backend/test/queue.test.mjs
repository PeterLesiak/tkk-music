import assert from 'node:assert/strict';
import test from 'node:test';
import { planFifoAllocations } from '../dist/data/queue.js';

test('keeps FIFO order when an item does not fit the next schedule block', () => {
     const plan = planFifoAllocations(
          [
               { queueId: 1, songId: 10, durationMs: 240_000 },
               { queueId: 2, songId: 11, durationMs: 60_000 },
          ],
          [
               { dynamicScheduleEntryId: 100, durationMs: 180_000, allocatedDurationMs: 0, activeSongIds: [] },
               { dynamicScheduleEntryId: 101, durationMs: 600_000, allocatedDurationMs: 0, activeSongIds: [] },
          ],
     );

     assert.deepEqual(plan.allocations, [
          { queueId: 1, songId: 10, dynamicScheduleEntryId: 101 },
          { queueId: 2, songId: 11, dynamicScheduleEntryId: 101 },
     ]);
     assert.equal(plan.blockedByDuplicateSong, false);
});

test('skips a block containing an active duplicate and does not reorder later songs', () => {
     const plan = planFifoAllocations(
          [
               { queueId: 1, songId: 10, durationMs: 120_000 },
               { queueId: 2, songId: 11, durationMs: 60_000 },
          ],
          [
               { dynamicScheduleEntryId: 100, durationMs: 600_000, allocatedDurationMs: 0, activeSongIds: [10] },
               { dynamicScheduleEntryId: 101, durationMs: 600_000, allocatedDurationMs: 0, activeSongIds: [] },
          ],
     );

     assert.deepEqual(plan.allocations, [
          { queueId: 1, songId: 10, dynamicScheduleEntryId: 101 },
          { queueId: 2, songId: 11, dynamicScheduleEntryId: 101 },
     ]);
     assert.equal(plan.blockedByDuplicateSong, false);
});

test('leaves invalid-duration songs and all later songs queued', () => {
     const plan = planFifoAllocations(
          [
               { queueId: 1, songId: 10, durationMs: null },
               { queueId: 2, songId: 11, durationMs: 60_000 },
          ],
          [{ dynamicScheduleEntryId: 100, durationMs: 600_000, allocatedDurationMs: 0, activeSongIds: [] }],
     );

     assert.deepEqual(plan.allocations, []);
     assert.equal(plan.blockedByDuplicateSong, false);
});

test('reports a duplicate only when every eligible block contains the oldest song', () => {
     const queueItems = [{ queueId: 1, songId: 10, durationMs: 120_000 }];
     const duplicatePlan = planFifoAllocations(
          queueItems,
          [
               { dynamicScheduleEntryId: 100, durationMs: 600_000, allocatedDurationMs: 0, activeSongIds: [10] },
               { dynamicScheduleEntryId: 101, durationMs: 600_000, allocatedDurationMs: 0, activeSongIds: [10] },
          ],
     );

     assert.deepEqual(duplicatePlan.allocations, []);
     assert.equal(duplicatePlan.blockedByDuplicateSong, true);

     const capacityPlan = planFifoAllocations(queueItems, [
          { dynamicScheduleEntryId: 100, durationMs: 600_000, allocatedDurationMs: 0, activeSongIds: [10] },
          { dynamicScheduleEntryId: 101, durationMs: 60_000, allocatedDurationMs: 0, activeSongIds: [] },
     ]);

     assert.deepEqual(capacityPlan.allocations, []);
     assert.equal(capacityPlan.blockedByDuplicateSong, false);
});
