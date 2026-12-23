import { createHash, timingSafeEqual } from 'node:crypto'

const digest = (value: string) => createHash('sha256').update(value).digest()

/** Compares secrets without telling, through time, how much of them was right. */
export const same = (expected: string, received: string): boolean =>
  expected !== '' && timingSafeEqual(digest(expected), digest(received))
