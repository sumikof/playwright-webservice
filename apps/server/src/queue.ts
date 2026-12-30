import { PgBoss } from 'pg-boss'

/** ジョブは配送だけを担い、正本は step_execution に置く(ADR-0002) */
export function createQueue(connectionString: string, opts: { migrate?: boolean } = {}): PgBoss {
  const migrate = opts.migrate ?? false
  return new PgBoss({ connectionString, max: 5, migrate, createSchema: migrate, supervise: !migrate, schedule: !migrate })
}
