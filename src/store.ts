import type { Store } from './types.ts'

interface Entry {
  state: string | null
  token: string
  until: number
}

/**
 * Keeps everything in this process. Good for tests and for trying things out: a restart forgets
 * what was handled, and two servers do not see each other. It also forgets the oldest payments when
 * there are more than `max`, and a repeated notice about one of them runs `onPaid` again.
 */
export function memoryStore({ max = 10_000 } = {}): Store {
  const entries = new Map<string, Entry>()
  return {
    async lock(key, token, ttlMs) {
      const entry = entries.get(key)
      if (entry && entry.until > Date.now()) return null
      const state = entry?.state ?? null
      entries.delete(key)
      entries.set(key, { state, token, until: Date.now() + ttlMs })
      for (const [old, { until }] of entries) {
        if (entries.size <= max) break
        if (until <= Date.now()) entries.delete(old)
      }
      return { state }
    },
    async release(key, token, state) {
      const entry = entries.get(key)
      if (entry?.token !== token) return
      entry.until = 0
      entry.state = state ?? entry.state
    },
  }
}

/** Runs a query with `$1` parameters and returns the rows, or an object with them in `rows`. */
export type Query = (
  text: string,
  values: (string | number | null)[],
) => PromiseLike<unknown[] | { rows: unknown[] }>

/** Creates the table used by `postgresStore`. Safe to run more than once. */
export const POSTGRES_TABLE = `create table if not exists pagou (
  key text primary key,
  state text,
  token text not null,
  locked_until timestamptz not null
)`

/** Keeps everything in your Postgres, so that a restart or a second server changes nothing. */
export function postgresStore(query: Query): Store {
  return {
    async lock(key, token, ttlMs) {
      const result = await query(
        `insert into pagou (key, token, locked_until)
         values ($1, $2, now() + $3::int * interval '1 millisecond')
         on conflict (key) do update set token = excluded.token, locked_until = excluded.locked_until
         where pagou.locked_until <= now()
         returning state`,
        [key, token, ttlMs],
      )
      const [row] = Array.isArray(result) ? result : result.rows
      return (row as { state: string | null } | undefined) ?? null
    },
    async release(key, token, state) {
      await query(
        `update pagou set state = coalesce($3::text, state), locked_until = now()
         where key = $1 and token = $2`,
        [key, token, state ?? null],
      )
    },
  }
}
