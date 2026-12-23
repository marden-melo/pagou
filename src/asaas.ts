import { same } from './same.ts'
import { amount, record, text, type Method, type Service, type Status } from './types.ts'

export interface AsaasOptions {
  apiKey: string
  /** The token you typed when creating the webhook. It is not the API key. */
  webhookToken: string
  /** By default, a test key uses the sandbox. For tests, such as `http://localhost:4040`. */
  baseUrl?: string
}

const STATUS: Record<string, Status> = {
  PENDING: 'waiting',
  AWAITING_RISK_ANALYSIS: 'waiting',
  AUTHORIZED: 'authorized',
  CONFIRMED: 'paid',
  RECEIVED: 'paid',
  RECEIVED_IN_CASH: 'paid',
  DUNNING_RECEIVED: 'paid',
  // The money only leaves when the refund is done.
  REFUND_REQUESTED: 'paid',
  REFUND_IN_PROGRESS: 'paid',
  REFUNDED: 'refunded',
  // It can still be paid after the due date, but the customer is late.
  OVERDUE: 'expired',
  DUNNING_REQUESTED: 'expired',
  CHARGEBACK_REQUESTED: 'disputed',
  CHARGEBACK_DISPUTE: 'disputed',
  AWAITING_CHARGEBACK_REVERSAL: 'disputed',
}
const METHOD: Record<string, Method> = {
  PIX: 'pix',
  CREDIT_CARD: 'card',
  DEBIT_CARD: 'card',
  BOLETO: 'boleto',
}

export function asaas(options: AsaasOptions): Service {
  const { apiKey, webhookToken } = options
  const sandbox = apiKey.startsWith('$aact_hmlg_')
  const baseUrl = options.baseUrl ?? `https://api${sandbox ? '-sandbox' : ''}.asaas.com`
  return {
    name: 'asaas',
    verify: (notice) => same(webhookToken, notice.header('asaas-access-token')),
    paymentId: ({ body }) =>
      text(body['event']).startsWith('PAYMENT_') ? text(record(body['payment'])['id']) : '',
    request: (id) => ({
      url: `${baseUrl}/v3/payments/${encodeURIComponent(id)}`,
      headers: { access_token: apiKey, 'user-agent': 'pagou' },
    }),
    read(raw) {
      const status = STATUS[text(raw['status'])]
      if (!status) return undefined
      const refunds = Array.isArray(raw['refunds']) ? raw['refunds'].map(record) : []
      const done = refunds.filter((refund) => refund['status'] === 'DONE')
      const value = amount(raw['value'])
      return {
        id: text(raw['id']),
        status: raw['deleted'] === true ? 'cancelled' : status,
        amount: value,
        refunded:
          status === 'refunded'
            ? value
            : amount(done.reduce((sum, refund) => sum + amount(refund['value']), 0)),
        method: METHOD[text(raw['billingType'])] ?? 'other',
        reference: text(raw['externalReference']),
      }
    },
  }
}
