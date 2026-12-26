export type Provider =
  'mercadopago' | 'asaas' | 'stripe' | 'pagbank' | 'pagarme' | 'abacatepay' | 'woovi'
export type Method = 'pix' | 'card' | 'boleto' | 'other'

/** The same words for every provider. The original status is in `raw`. */
export type Status =
  | 'waiting'
  | 'authorized'
  | 'paid'
  | 'refused'
  | 'expired'
  | 'cancelled'
  | 'refunded'
  | 'disputed'
  | 'charged_back'

export interface Payment {
  provider: Provider
  id: string
  status: Status
  /** In reais, not in cents. In another currency only when you charge in it: see `currency`. */
  amount: number
  /**
   * In the same currency as `amount`. A partly refunded payment is still `paid`. It includes what a
   * lost chargeback took, which is everything when the provider does not tell how much.
   */
  refunded: number
  /** Three letters, such as `BRL`. Only Stripe charges in others. */
  currency: string
  method: Method
  /** The order id you sent when creating the payment. The README says in which field. */
  reference: string
  /** What the provider answered. */
  raw: Record<string, unknown>
}

/** Remembers what your code already handled. */
export interface Store {
  /** Takes the payment for `ttlMs`. Returns null while someone else has it. */
  lock(key: string, token: string, ttlMs: number): Promise<{ state: string | null } | null>
  /** Gives the payment back, if `token` still owns it. Keeps the old state when there is no new one. */
  release(key: string, token: string, state?: string): Promise<void>
}

export type Raw = Record<string, unknown>
export const record = (value: unknown): Raw =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {}
export const records = (value: unknown): Raw[] => (Array.isArray(value) ? value.map(record) : [])
export const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : ''
export const amount = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100
export const cents = (value: unknown): number => amount((Number(value) || 0) / 100)

export interface Notice {
  header(name: string): string
  query: URLSearchParams
  body: Raw
  /** The body as it came. Undefined when a framework has already read it. */
  raw: string | undefined
  /** True when something read the body before and did not leave it anywhere. */
  lost?: boolean
}

/** Something this package found by itself, so where it happened in the code does not matter. */
export class Problem extends Error {}
/** A real notice this package cannot handle right. Sending it again would not help. */
export class Unsupported extends Problem {}

/** Asks the provider. Undefined when it does not know the address. */
export type Get = (url: string, headers?: Record<string, string>) => Promise<Raw | undefined>

export interface Service {
  name: Provider
  verify(notice: Notice, get: Get): boolean | Promise<boolean>
  /** Id of the payment, or an empty string when the notice is about something else. */
  paymentId(notice: Notice, get: Get): string | Promise<string>
  /** Asks for the payment, because a notice may be old or out of order. */
  load(id: string, get: Get, notice: Notice): Promise<Raw | undefined>
  /** Undefined when the status is new to this version. */
  read(
    raw: Raw,
    notice: Notice,
  ): (Omit<Payment, 'provider' | 'raw' | 'currency'> & { currency?: string }) | undefined
}

/** For the providers that sign the exact bytes of the body. */
export function untouched({ raw }: Notice, name: string): string {
  if (raw !== undefined) return raw
  throw new Problem(
    `O aviso do ${name} só pode ser conferido com o corpo original. ` +
      'No Express, coloque a rota da pagou antes de app.use(express.json())',
  )
}
