import { sql } from 'drizzle-orm'
import { integer, jsonb, timestamp, uuid } from 'drizzle-orm/pg-core'

export const id = () => uuid('id').primaryKey().defaultRandom()
export const at = (name: string) => timestamp(name, { withTimezone: true })
export const createdAt = () => at('created_at').notNull().defaultNow()
/** 楽観ロック用。更新のたびに1増やし、APIではETagとして扱う */
export const version = () => integer('version').notNull().default(1)
export const json = <T = unknown>(name: string) => jsonb(name).$type<T>()
export const emptyObject = sql`'{}'::jsonb`
export const emptyArray = sql`'[]'::jsonb`
export const emptyTexts = sql`'{}'::text[]`
