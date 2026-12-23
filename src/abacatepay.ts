import { same } from './same.ts'
import {
  cents,
  record,
  records,
  text,
  Unsupported,
  type Method,
  type Notice,
  type Service,
  type Status,
} from './types.ts'

export interface AbacatePayOptions {
  /** It needs the permission to read checkouts. */
  apiKey: string
  /** The secret you typed when creating the webhook. */
  webhookSecret: string
  /** For tests. */
  baseUrl?: string
}

const STATUS: Record<string, Status> = {
  PENDING: 'waiting',
  PAID: 'paid',
  APPROVED: 'paid',
  // Closed with a coupon of 100%.
  REDEEMED: 'paid',
  FAILED: 'refused',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
  UNDER_DISPUTE: 'disputed',
  REFUNDED: 'refunded',
}
const METHOD: Record<string, Method> = { PIX: 'pix', CARD: 'card', BOLETO: 'boleto' }

const kind = ({ body }: Notice) => /^(checkout|transparent)\./.exec(text(body['event']))?.[1]
const told = (notice: Notice) => record(record(notice.body['data'])[kind(notice) ?? ''])

export function abacatepay(options: AbacatePayOptions): Service {
  const { apiKey, webhookSecret, baseUrl = 'https://api.abacatepay.com' } = options
  return {
    name: 'abacatepay',
    // There is also a signature, but its key is public: only the secret tells who sent it.
    verify: ({ header, query }) =>
      same(webhookSecret, header('x-webhook-secret') || (query.get('webhookSecret') ?? '')),
    paymentId(notice) {
      const { id, frequency } = told(notice)
      // Every month of a subscription, and every sale of a link, comes with the same id.
      if (id && frequency && frequency !== 'ONE_TIME') {
        throw new Unsupported(
          `A pagou ainda não trata assinaturas nem links de pagamento do abacatepay (${text(id)})`,
        )
      }
      return text(id)
    },
    async load(id, get, notice) {
      const [path, headers] = [encodeURIComponent(id), { authorization: `Bearer ${apiKey}` }]
      if (kind(notice) === 'checkout') {
        const answer = await get(`${baseUrl}/v2/checkouts/get?id=${path}`, headers)
        return answer?.['data'] ? record(answer['data']) : undefined
      }
      // The route for one payment only knows Pix, and does not tell the amount.
      const answer = await get(`${baseUrl}/v2/transparents/list?id=${path}`, headers)
      return records(answer?.['data']).find((payment) => payment['id'] === id)
    },
    read(raw, notice) {
      const status = STATUS[text(raw['status'])]
      if (!status) return undefined
      const value = raw['status'] === 'REDEEMED' ? 0 : cents(raw['amount'])
      const payer = record(record(notice.body['data'])['payerInformation'])
      return {
        id: text(raw['id']),
        status,
        amount: value,
        // It only gives back the whole amount.
        refunded: status === 'refunded' ? value : 0,
        method: METHOD[text(payer['method'])] ?? 'other',
        reference: text(raw['externalId']) || text(told(notice)['externalId']),
      }
    },
  }
}
