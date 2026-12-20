import { vi } from "vitest";

export type TestJob = {
  key: string;
  dueAt: number;
  retryCount: number;
  lastError: string | null;
  lastErrorAt: number | null;
  updatedAt: number;
};

export function createTestDurableObjectState(
  job: TestJob,
  initialAlarm: number | null = null,
): DurableObjectState {
  let alarm = initialAlarm;
  const storage = {
    sql: {
      exec: vi.fn((query: string, ...params: unknown[]) => {
        if (query.includes("SELECT due_at FROM maintenance_jobs WHERE key = ?")) {
          return {
            toArray: () =>
              job.dueAt === 0 || job.key !== params[0]
                ? []
                : [
                    {
                      key: job.key,
                      due_at: job.dueAt,
                      retry_count: job.retryCount,
                    },
                  ],
          };
        }

        if (query.includes("INSERT INTO maintenance_jobs")) {
          job.key = String(params[0]);
          if (query.includes("due_at = min(")) {
            job.dueAt =
              job.dueAt === 0 ? Number(params[1]) : Math.min(job.dueAt, Number(params[1]));
          } else {
            job.dueAt = Number(params[1]);
            job.lastError = null;
            job.lastErrorAt = null;
          }
          job.retryCount = 0;
          job.updatedAt = Number(params[2]);
          return { toArray: () => [] };
        }

        if (query.includes("WHERE due_at <= ?")) {
          return {
            toArray: () =>
              job.dueAt === 0 || job.dueAt > Number(params[0])
                ? []
                : [
                    {
                      key: job.key,
                      due_at: job.dueAt,
                      retry_count: job.retryCount,
                    },
                  ],
          };
        }

        if (query.includes("DELETE FROM maintenance_jobs")) {
          if (job.key === params[0]) {
            job.dueAt = 0;
            job.retryCount = 0;
            job.lastError = null;
            job.lastErrorAt = null;
          }
          return { toArray: () => [] };
        }

        if (query.includes("SELECT due_at")) {
          return {
            toArray: () => (job.dueAt === 0 ? [] : [{ due_at: job.dueAt }]),
          };
        }

        if (query.includes("UPDATE maintenance_jobs")) {
          job.dueAt = Number(params[0]);
          job.retryCount = Number(params[1]);
          job.lastError = String(params[2]);
          job.lastErrorAt = Number(params[3]);
          job.updatedAt = Number(params[4]);
          return { toArray: () => [] };
        }

        throw new Error(`unexpected query: ${query}`);
      }),
    },
    setAlarm: vi.fn(async (scheduledTime: number) => {
      alarm = scheduledTime;
    }),
    deleteAlarm: vi.fn(async () => {
      alarm = null;
    }),
    getAlarm: vi.fn(async () => alarm),
  };

  return { storage } as unknown as DurableObjectState;
}
