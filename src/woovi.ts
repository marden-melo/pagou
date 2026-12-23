import { createVerify } from 'node:crypto'
import {
  cents,
  Problem,
  record,
  records,
  text,
  untouched,
  type Get,
  type Method,
  type Service,
  type Status,
} from './types.ts'

export interface WooviOptions {
  /** The AppID of an API application. */
  appId: string
  /** True when the AppID comes from the sandbox. */
  sandbox?: boolean
  /** For tests, or `https://api.openpix.com.br`. */
  baseUrl?: string
}

const STATUS: Record<string, Status> = {
  ACTIVE: 'waiting',
  COMPLETED: 'paid',
  EXPIRED: 'expired',
}
const METHOD: Record<string, Method> = { BOLETO: 'boleto', CREDIT_CARD: 'card' }
const KEYS_MS = 10 * 60_000

export function woovi(options: WooviOptions): Service {
  const { appId, sandbox } = options
  const baseUrl = options.baseUrl ?? `https://api.woovi${sandbox ? '-sandbox' : ''}.com`
  const headers = { authorization: appId }
  let keys: { list: string[]; at: number } | undefined

  /** Woovi may change the key that signs, so it is read from the address they publish. */
  async function publicKeys(get: Get, maxAge: number): Promise<string[]> {
    if (!keys || Date.now() - keys.at > maxAge) {
      const answer = await get(`${baseUrl}/api/v1/webhook/public-keys`)
      const list = records(answer?.['public_keys'])
        .map(({ key }) => text(key))
        .filter(Boolean)
      // Without this, one bad answer would refuse every real notice until the next read.
      if (!list.length) throw new Problem('A woovi não informou a chave que assina os avisos')
      keys = { list, at: Date.now() }
    }
    return keys.list
  }

  return {
    name: 'woovi',
    async verify(notice, get) {
      const signature = notice.header('x-webhook-signature')
      const body = untouched(notice, 'Woovi')
      const valid = (key: string) =>
        createVerify('RSA-SHA256').update(body).verify(key, signature, 'base64')
      if ((await publicKeys(get, Infinity)).some(valid)) return true
      // The key may be new. A forged notice cannot make this ask all the time.
      return (await publicKeys(get, KEYS_MS)).some(valid)
    },
    async paymentId({ body }, get) {
      const event = text(body['event'])
      if (event.startsWith('OPENPIX:CHARGE_')) return text(record(body['charge'])['correlationID'])
      if (event !== 'PIX_TRANSACTION_REFUND_SENT_CONFIRMED') return ''
      // This one tells the Pix that was given back, and not the charge.
      const pix = text(record(body['originalTransaction'])['endToEndId'])
      const url = `${baseUrl}/api/v1/transaction/${encodeURIComponent(pix)}`
      const answer = pix ? await get(url, headers) : undefined
      return text(record(record(answer?.['transaction'])['charge'])['correlationID'])
    },
    async load(id, get) {
      const url = `${baseUrl}/api/v1/charge/${encodeURIComponent(id)}`
      const answer = await get(url, headers)
      if (!answer?.['charge']) return undefined
      const charge = record(answer['charge'])
      if (charge['status'] !== 'COMPLETED') return charge
      const given = await get(`${url}/refund`, headers)
      return { ...charge, refunds: records(given?.['refunds']) }
    },
    read(raw) {
      const status = STATUS[text(raw['status'])]
      if (!status) return undefined
      const value = cents(raw['value'])
      const refunded = cents(
        records(raw['refunds'])
          .filter((refund) => refund['status'] === 'CONFIRMED')
          .reduce((sum, refund) => sum + (Number(refund['value']) || 0), 0),
      )
      return {
        id: text(raw['correlationID']),
        status: refunded > 0 && refunded >= value ? 'refunded' : status,
        amount: value,
        refunded,
        method: METHOD[text(raw['type'])] ?? 'pix',
        reference: text(raw['correlationID']),
      }
    },
  }
}
