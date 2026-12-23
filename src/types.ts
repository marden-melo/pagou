export type Provider = 'mercadopago' | 'asaas'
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
  /** In reais, as the provider sends it. */
  amount: number
  /** In reais. A partly refunded payment is still `paid`. */
  refunded: number
  method: Method
  /** Your order id: `external_reference` on Mercado Pago, `externalReference` on Asaas. */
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
export const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : ''
export const amount = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100

export interface Notice {
  header(name: string): string
  query: URLSearchParams
  body: Raw
}

export interface Service {
  name: Provider
  verify(notice: Notice): boolean
  /** Id of the payment, or an empty string when the notice is about something else. */
  paymentId(notice: Notice): string
  request(id: string): { url: string; headers: Record<string, string> }
  /** Undefined when the status is new to this version. */
  read(raw: Raw): Omit<Payment, 'provider' | 'raw'> | undefined
}
