import { createHash } from 'node:crypto'
import { same } from './same.ts'
import {
  cents,
  record,
  records,
  text,
  untouched,
  type Method,
  type Service,
  type Status,
} from './types.ts'

export interface PagBankOptions {
  /** The token of your account. It asks for the payments and also signs the notices. */
  token: string
  /** True when the token comes from the sandbox. */
  sandbox?: boolean
  /** For tests. */
  baseUrl?: string
}

const STATUS: Record<string, Status> = {
  WAITING: 'waiting',
  IN_ANALYSIS: 'waiting',
  AUTHORIZED: 'authorized',
  PAID: 'paid',
  DECLINED: 'refused',
  CANCELED: 'cancelled',
}
const METHOD: Record<string, Method> = {
  PIX: 'pix',
  CREDIT_CARD: 'card',
  DEBIT_CARD: 'card',
  BOLETO: 'boleto',
}

export function pagbank(options: PagBankOptions): Service {
  const { token, sandbox } = options
  const baseUrl = options.baseUrl ?? `https://${sandbox ? 'sandbox.' : ''}api.pagseguro.com`
  return {
    name: 'pagbank',
    verify(notice) {
      const signed = `${token}-${untouched(notice, 'PagBank')}`
      const expected = createHash('sha256').update(signed).digest('hex')
      return same(expected, notice.header('x-authenticity-token').toLowerCase())
    },
    paymentId({ body }) {
      const id = text(body['id'])
      return id.startsWith('ORDE_') ? id : ''
    },
    load: (id, get) =>
      get(`${baseUrl}/orders/${encodeURIComponent(id)}`, { authorization: `Bearer ${token}` }),
    read(raw) {
      // An order has one charge for each try. What counts is the one that was paid, or the last.
      const charges = records(raw['charges'])
      const paid = ({ amount }: (typeof charges)[number]) =>
        Number(record(record(amount)['summary'])['paid']) > 0
      const charge = charges.find(paid) ?? charges.at(-1)
      const [code] = records(raw['qr_codes'] ?? raw['qr_code'])
      const status = charge ? STATUS[text(charge['status'])] : 'waiting'
      if (!status) return undefined
      const value = record((charge ?? code)?.['amount'])
      const refunded = cents(record(value['summary'])['refunded'])
      return {
        id: text(raw['id']),
        // A refund of everything also shows up as cancelled.
        status: status === 'cancelled' && refunded > 0 ? 'refunded' : status,
        amount: cents(value['value']),
        refunded,
        method:
          METHOD[text(record(charge?.['payment_method'])['type'])] ?? (code ? 'pix' : 'other'),
        reference: text(raw['reference_id']),
      }
    },
  }
}
