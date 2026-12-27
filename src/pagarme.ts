import { same } from './same.ts'
import {
  cents,
  record,
  text,
  Unsupported,
  type Method,
  type Service,
  type Status,
} from './types.ts'

export interface PagarmeOptions {
  /** It starts with `sk_`. */
  secretKey: string
  /**
   * Pagar.me does not sign its notices. Make up a long password and put it in the address you
   * register there: `https://your-shop.com/webhook?pagarme=PASSWORD`. Use only letters and digits,
   * because `&`, `#` and `%` mean something else in an address.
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
    verify({ query }) {
      const sent = query.get('pagarme') ?? ''
      // In an address, a "+" that was not encoded is read as a space.
      return same(webhookToken, sent) || same(webhookToken.replaceAll('+', ' '), sent)
    },
    paymentId({ body }) {
      const [type, data] = [text(body['type']), record(body['data'])]
      if (type.startsWith('charge.')) return text(data['id'])
      // An order also sends `order.paid`, about the same money.
      if (!type.startsWith('chargeback.')) return ''
      // These replace `charge.chargedback`, and `data.id` is not the charge. Pagar.me shows the
      // dispute with `chargeId`, but does not show the notice, so the usual names work too.
      // https://docs.pagar.me/reference/eventos-de-webhook-1
      // https://docs.pagar.me/reference/get_v1-disputes-dispute-id
      const id =
        text(data['chargeId']) || text(data['charge_id']) || text(record(data['charge'])['id'])
      if (id) return id
      throw new Unsupported(
        `Um aviso de contestação do pagarme veio sem o número da cobrança (${type}). Veja no painel dele`,
      )
    },
    load: (id, get) =>
      get(`${baseUrl}/core/v5/charges/${encodeURIComponent(id)}`, { authorization }),
    read(raw) {
      let status = STATUS[text(raw['status'])]
      if (!status) return undefined
      // A paid boleto goes back to "processing", but the money only leaves when the refund is done.
      // https://docs.pagar.me/reference/cancelar-cobran%C3%A7a
      if (
        raw['status'] === 'processing' &&
        record(raw['last_transaction'])['status'] === 'pending_refund'
      ) {
        status = 'paid'
      }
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
