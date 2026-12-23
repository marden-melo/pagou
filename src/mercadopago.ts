import { createHmac } from 'node:crypto'
import { same } from './same.ts'
import { amount, text, type Method, type Notice, type Service, type Status } from './types.ts'

export interface MercadoPagoOptions {
  accessToken: string
  /** The secret signature shown in Your integrations > Webhooks. */
  webhookSecret: string
  /** For tests, such as `http://localhost:4040`. */
  baseUrl?: string
}

const STATUS: Record<string, Status> = {
  pending: 'waiting',
  in_process: 'waiting',
  authorized: 'authorized',
  approved: 'paid',
  rejected: 'refused',
  cancelled: 'cancelled',
  refunded: 'refunded',
  in_mediation: 'disputed',
  charged_back: 'charged_back',
}
const METHOD: Record<string, Method> = {
  bank_transfer: 'pix',
  credit_card: 'card',
  debit_card: 'card',
  prepaid_card: 'card',
  ticket: 'boleto',
}

/** The id in the address is the one that was signed. */
const dataId = ({ query, body }: Notice) =>
  query.get('data.id') ?? text((body['data'] as { id?: unknown } | undefined)?.id)

export function mercadopago(options: MercadoPagoOptions): Service {
  const { accessToken, webhookSecret, baseUrl = 'https://api.mercadopago.com' } = options
  return {
    name: 'mercadopago',
    verify(notice) {
      const parts = new Map(
        notice
          .header('x-signature')
          .split(',')
          .map((part) => part.split('=', 2).map((side) => side.trim()) as [string, string]),
      )
      const [ts, v1] = [parts.get('ts'), parts.get('v1')]
      if (!ts || !v1) return false
      const id = dataId(notice).toLowerCase()
      const requestId = notice.header('x-request-id')
      // Mercado Pago leaves out of the signature what it did not send.
      const signed = `${id && `id:${id};`}${requestId && `request-id:${requestId};`}ts:${ts};`
      return same(createHmac('sha256', webhookSecret).update(signed).digest('hex'), v1)
    },
    paymentId(notice) {
      const type = text(notice.body['type']) || notice.query.get('type')
      return type === 'payment' ? dataId(notice) : ''
    },
    request: (id) => ({
      url: `${baseUrl}/v1/payments/${encodeURIComponent(id)}`,
      headers: { authorization: `Bearer ${accessToken}` },
    }),
    read(raw) {
      const status = STATUS[text(raw['status'])]
      if (!status) return undefined
      return {
        id: text(raw['id']),
        status: raw['status_detail'] === 'expired' ? 'expired' : status,
        amount: amount(raw['transaction_amount']),
        refunded: amount(raw['transaction_amount_refunded']),
        method: METHOD[text(raw['payment_type_id'])] ?? 'other',
        reference: text(raw['external_reference']),
      }
    },
  }
}
