import { createHmac } from 'node:crypto'
import { same } from './same.ts'
import {
  amount,
  cents,
  record,
  records,
  text,
  untouched,
  type Method,
  type Service,
  type Status,
} from './types.ts'

export interface StripeOptions {
  /** The secret key, or a restricted key that can read PaymentIntents, Charges and Disputes. */
  secretKey: string
  /** The signing secret of the endpoint. It starts with `whsec_`. */
  webhookSecret: string
  /** For tests. */
  baseUrl?: string
}

const STATUS: Record<string, Status> = {
  requires_payment_method: 'waiting',
  requires_confirmation: 'waiting',
  requires_action: 'waiting',
  processing: 'waiting',
  requires_capture: 'authorized',
  succeeded: 'paid',
  canceled: 'cancelled',
}
const DISPUTE: Record<string, Status> = {
  won: 'paid',
  warning_closed: 'paid',
  prevented: 'paid',
  lost: 'charged_back',
}
const METHOD: Record<string, Method> = { pix: 'pix', card: 'card', boleto: 'boleto' }
/** These have no cents. https://docs.stripe.com/currencies#zero-decimal */
const WHOLE = new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '))
const TOLERANCE_S = 300

export function stripe(options: StripeOptions): Service {
  const { secretKey, webhookSecret, baseUrl = 'https://api.stripe.com' } = options
  const headers = { authorization: `Bearer ${secretKey}`, 'stripe-version': '2026-12-16.endive' }
  return {
    name: 'stripe',
    verify(notice) {
      const parts = notice
        .header('stripe-signature')
        .split(',')
        .map((part) => part.trim().split('=', 2))
      const t = parts.find(([key]) => key === 't')?.[1] ?? ''
      if (!(Math.abs(Date.now() / 1000 - Number(t)) <= TOLERANCE_S)) return false
      const signed = `${t}.${untouched(notice, 'Stripe')}`
      const expected = createHmac('sha256', webhookSecret).update(signed).digest('hex')
      // While a secret is being replaced, there is one signature for each.
      return parts.some(([key, value]) => key === 'v1' && same(expected, value ?? ''))
    },
    paymentId({ body }) {
      const type = text(body['type'])
      const object = record(record(body['data'])['object'])
      if (type.startsWith('payment_intent.')) return text(object['id'])
      return type.startsWith('charge.') ? text(object['payment_intent']) : ''
    },
    async load(id, get) {
      const path = `/v1/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`
      const intent = await get(baseUrl + path, headers)
      if (record(intent?.['latest_charge'])['disputed'] !== true) return intent
      const query = `/v1/disputes?limit=1&payment_intent=${encodeURIComponent(id)}`
      const disputes = await get(baseUrl + query, headers)
      return { ...intent, dispute: records(disputes?.['data'])[0] }
    },
    read(raw) {
      let status = STATUS[text(raw['status'])]
      if (!status) return undefined
      const charge = record(raw['latest_charge'])
      const currency = text(raw['currency']).toUpperCase()
      const money = WHOLE.has(currency) ? amount : cents
      const value = money(raw['status'] === 'succeeded' ? raw['amount_received'] : raw['amount'])
      let refunded = money(charge['amount_refunded'])
      if (raw['status'] === 'requires_payment_method' && raw['last_payment_error']) {
        status = 'refused'
      }
      if (status === 'paid') {
        const dispute = record(raw['dispute'])
        if (raw['dispute']) status = DISPUTE[text(dispute['status'])] ?? 'disputed'
        if (charge['refunded'] === true) status = 'refunded'
        if (status === 'charged_back') {
          // Stripe does not count it as a refund. The customer may dispute only a part.
          const known = dispute['amount'] && dispute['currency'] === raw['currency']
          refunded = Math.min(value, known ? amount(refunded + money(dispute['amount'])) : value)
        }
      }
      return {
        id: text(raw['id']),
        status,
        amount: value,
        refunded,
        currency,
        method: METHOD[text(record(charge['payment_method_details'])['type'])] ?? 'other',
        reference: text(record(raw['metadata'])['reference']),
      }
    },
  }
}
