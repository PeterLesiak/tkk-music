import type { PoolConnection } from 'mariadb';
import { getPool } from './db.js';
import assert from 'node:assert';
import {
  daysOfWeek,
  type StaticScheduleBlock,
  type StaticScheduleBlockDbRecord,
  type WeekDay,
} from './staticScheduler.js';

interface DynamicScheduleBlockDbRecord {
  dynamic_schedule_entry_id: number;
  static_schedule_block_id: number;
  schedule_date: Date | string;
  dynamic_schedule_entry_status_id: number;
  updated_by_user_id?: number;
  updated_by_actor_type_id: number;
  created_at: Date;
  updated_at: Date;
}
interface DynamicScheduleEntryStatusDbRecord {
  dynamic_schedule_entry_status_id: number;
  status_code: string;
}
type DbRecord = DynamicScheduleBlockDbRecord &
  DynamicScheduleEntryStatusDbRecord &
  StaticScheduleBlockDbRecord;
type Status = {
  id: number;
  code: string;
};
type DynamicScheduleBlock = {
  id: number;
  staticScheduleBlock: StaticScheduleBlock;
  scheduleDate: Date;
  status: Status;
  createdAt: Date;
  updatedAt: Date;
};

// TODO: all redis cached!!1!

export const getDynamicSchedule = async (): Promise<DynamicScheduleBlock[]> => {
  let connection: PoolConnection | null = null;
  try {
    connection = await getPool().getConnection();
    const result = await connection.query<DbRecord[]>(
      `SELECT dynamic_schedule_entries.dynamic_schedule_entry_id,
              dynamic_schedule_entries.static_schedule_block_id,
              dynamic_schedule_entries.schedule_date,
              dynamic_schedule_entries.dynamic_schedule_entry_status_id,
              dynamic_schedule_entry_statuses.status_code,
              dynamic_schedule_entries.created_at,
              dynamic_schedule_entries.updated_at,
              static_schedule_blocks.day_of_week,
              static_schedule_blocks.start_time,
              static_schedule_blocks.end_time,
              static_schedule_blocks.label,
              static_schedule_blocks.description,
              static_schedule_blocks.genre_id,
              static_schedule_blocks.is_active,
              static_schedule_blocks.created_at,
              static_schedule_blocks.updated_at
       FROM dynamic_schedule_entries
       JOIN static_schedule_blocks
         ON static_schedule_blocks.static_schedule_block_id = dynamic_schedule_entries.static_schedule_block_id
       JOIN dynamic_schedule_entry_statuses
         ON dynamic_schedule_entry_statuses.dynamic_schedule_entry_status_id = dynamic_schedule_entries.dynamic_schedule_entry_status_id
       ORDER BY dynamic_schedule_entries.scheduled_start_at,
                dynamic_schedule_entries.dynamic_schedule_entry_id;`,
    );
    return result.map(row => {
      const scheduleDate = row.schedule_date instanceof Date ? row.schedule_date : new Date(`${row.schedule_date}T00:00:00Z`);
      const dayOfWeekIndex =
        row.day_of_week === null ? (scheduleDate.getUTCDay() + 6) % 7 : row.day_of_week;
      assert(dayOfWeekIndex >= 0 && dayOfWeekIndex < daysOfWeek.length);
      return {
        id: row.dynamic_schedule_entry_id,
        scheduleDate,
        status: {
          id: row.dynamic_schedule_entry_status_id,
          code: row.status_code,
        },
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        staticScheduleBlock: {
          id: row.static_schedule_block_id,
          dayOfWeek: daysOfWeek[dayOfWeekIndex] as WeekDay,
          startTime: row.start_time,
          endTime: row.end_time,
          label: row.label,
          description: row.description,
          isActive: row.is_active,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          genre: {},
        },
      } satisfies DynamicScheduleBlock;
    });
  } finally {
    if (connection) connection.release();
  }
};
