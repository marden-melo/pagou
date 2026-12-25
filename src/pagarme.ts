import { same } from './same.ts'
import { cents, record, text, type Method, type Service, type Status } from './types.ts'

export interface PagarmeOptions {
  /** It starts with `sk_`. */
  secretKey: string
  /**
   * Pagar.me does not sign its notices. Make up a long password and put it in the address you
   * register there: `https://your-shop.com/webhook?pagarme=PASSWORD`.
   */
  webhookToken: string
  /** For tests. */
  baseUrl?: string
}

const STATUS: Record<string, Status> = {
  pending: 'waiting',
  processing: 'waiting',
  // The customer paid less than the price. What came is in `raw.paid_amount`.
  underpaid: 'waiting',
  paid: 'paid',
  overpaid: 'paid',
  failed: 'refused',
  canceled: 'cancelled',
  chargedback: 'charged_back',
}
const METHOD: Record<string, Method> = {
  pix: 'pix',
  credit_card: 'card',
  debit_card: 'card',
  boleto: 'boleto',
}

export function pagarme(options: PagarmeOptions): Service {
  const { secretKey, webhookToken, baseUrl = 'https://api.pagar.me' } = options
  const authorization = `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`
  return {
    name: 'pagarme',
    verify: ({ query }) => same(webhookToken, query.get('pagarme') ?? ''),
    // An order also sends `order.paid`, about the same money.
    paymentId: ({ body }) =>
      text(body['type']).startsWith('charge.') ? text(record(body['data'])['id']) : '',
    load: (id, get) =>
      get(`${baseUrl}/core/v5/charges/${encodeURIComponent(id)}`, { authorization }),
    read(raw) {
      const status = STATUS[text(raw['status'])]
      if (!status) return undefined
      // Pagar.me calls "cancelled" both what was never paid and what was given back.
      const returned = Number(raw['paid_amount']) > 0 ? cents(raw['canceled_amount']) : 0
      // The charge does not tell how much a chargeback took.
      const refunded = status === 'charged_back' ? cents(raw['amount']) : returned
      return {
        id: text(raw['id']),
        status: status === 'cancelled' && refunded > 0 ? 'refunded' : status,
        amount: cents(raw['amount']),
        refunded,
        method: METHOD[text(raw['payment_method'])] ?? 'other',
        reference: text(record(raw['order'])['code']) || text(raw['code']),
      }
    },
  }
}
