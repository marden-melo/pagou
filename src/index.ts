import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { abacatepay, type AbacatePayOptions } from './abacatepay.ts'
import { asaas, type AsaasOptions } from './asaas.ts'
import { mercadopago, type MercadoPagoOptions } from './mercadopago.ts'
import { pagarme, type PagarmeOptions } from './pagarme.ts'
import { pagbank, type PagBankOptions } from './pagbank.ts'
import { memoryStore } from './store.ts'
import { stripe, type StripeOptions } from './stripe.ts'
import {
  Problem,
  record,
  Unsupported,
  type Get,
  type Notice,
  type Payment,
  type Provider,
  type Raw,
  type Service,
  type Store,
} from './types.ts'
import { woovi, type WooviOptions } from './woovi.ts'

export { memoryStore, postgresStore, POSTGRES_TABLE, type Query } from './store.ts'
export type {
  AbacatePayOptions,
  AsaasOptions,
  MercadoPagoOptions,
  PagarmeOptions,
  PagBankOptions,
  StripeOptions,
  WooviOptions,
}
export type { Method, Payment, Provider, Status, Store } from './types.ts'

export interface Options {
  mercadopago?: MercadoPagoOptions
  asaas?: AsaasOptions
  stripe?: StripeOptions
  pagbank?: PagBankOptions
  pagarme?: PagarmeOptions
  abacatepay?: AbacatePayOptions
  woovi?: WooviOptions
  /**
   * The customer paid. Runs once in the life of a payment, so it is the place to release the order.
   *
   * Each change of a payment runs one of the three functions. When it fails, the provider sends the
   * notice again and it runs again.
   */
  onPaid: (payment: Payment) => unknown
  /**
   * Money went back to the customer, all of it or a part: see `payment.refunded`. It also runs when
   * the customer wins a chargeback. It may be the first news of a payment refunded in a hurry.
   */
  onRefund?: (payment: Payment) => unknown
  /** Any other change, such as a new, refused or disputed payment: see `payment.status`. */
  onUpdate?: (payment: Payment) => unknown
  /** By default, `memoryStore()`. In production, use `postgresStore` or your own. */
  store?: Store
  /** Hears about everything that made a notice be refused or fail. By default, `console.error`. */
  onError?: (error: Error) => void
  /** Longest time your function can take before another notice may start it again. By default, 60000. */
  lockMs?: number
}

interface Answer {
  status: number
  message: string
}

interface Result {
  message: string
  /** Kept for the next notice. Missing when nothing was handled. */
  state?: string
  /** True when the same payment still has something to tell. */
  more?: boolean
}

export interface Webhook {
  /** For Next.js, Hono, Remix, Bun, Deno and anything that uses `Request` and `Response`. */
  fetch: (request: Request) => Promise<Response>
  /** For Express and `node:http`. */
  node: (request: IncomingMessage, response: ServerResponse) => Promise<void>
}

const MAX_BODY = 1_000_000
const FETCH_MS = 10_000
/** Mercado Pago waits 22 seconds for an answer. */
const WAIT_MS = 8_000

export function pagou(options: Options): Webhook {
  const { onPaid, onRefund, onUpdate, store = memoryStore(), lockMs = 60_000 } = options
  const report = (error: Error) => {
    try {
      if (options.onError) options.onError(error)
      else console.error('[pagou]', error instanceof Problem ? error.message : error)
    } catch {
      // A broken logger must not change the answer to the provider.
    }
  }
  // `next build` loads every route, usually where there are no keys. The server loads it again.
  if (process.env['NEXT_PHASE'] === 'phase-production-build') return BUILDING
  const services: Service[] = []
  function add<T extends object>(
    name: Provider,
    given: T | undefined,
    create: (given: T) => Service,
    fields: (keyof T & string)[],
  ) {
    if (!given) return
    need(name, given, fields)
    services.push(create(given))
  }
  add('mercadopago', options.mercadopago, mercadopago, ['accessToken', 'webhookSecret'])
  add('asaas', options.asaas, asaas, ['apiKey', 'webhookToken'])
  add('stripe', options.stripe, stripe, ['secretKey', 'webhookSecret'])
  add('pagbank', options.pagbank, pagbank, ['token'])
  add('pagarme', options.pagarme, pagarme, ['secretKey', 'webhookToken'])
  add('abacatepay', options.abacatepay, abacatepay, ['apiKey', 'webhookSecret'])
  add('woovi', options.woovi, woovi, ['appId'])
  if (!services.length) throw new Error('pagou: configure pelo menos um serviço, como mercadopago')
  if (typeof onPaid !== 'function') throw new Error('pagou: falta a função onPaid')
  // With 0 or NaN the lock never holds, and notices that arrive together would all run `onPaid`.
  if (!Number.isInteger(lockMs) || lockMs <= 0) {
    throw new Error('pagou: lockMs precisa ser um número inteiro de milissegundos, maior que zero')
  }

  async function receive(notice: Notice): Promise<Answer> {
    // PagBank tells what happens after the sale in an old format, with no signature and no order.
    if (notice.body['notificationCode'] && options.pagbank) {
      return { status: 200, message: 'ignored: old format' }
    }
    const name = sender(notice)
    const service = services.find((candidate) => candidate.name === name)
    if (!service) {
      const why = name
        ? `o ${name} não está configurado`
        : 'não veio a assinatura de nenhum serviço'
      report(new Problem(`Aviso recusado: ${why}`))
      return { status: 401, message: 'invalid signature' }
    }
    const get: Get = (url, headers) => ask(service.name, url, headers)
    if (!(await service.verify(notice, get))) {
      report(new Problem(`Aviso recusado: a assinatura do ${name} não confere ou não veio`))
      return { status: 401, message: 'invalid signature' }
    }
    const id = await service.paymentId(notice, get)
    if (!id) {
      // Mercado Pago tells the type in the address too, so there it is known.
      if (notice.lost && !notice.query.get('type')) {
        throw new Problem(
          `O corpo do aviso do ${name} já tinha sido lido antes de chegar na pagou. ` +
            'Coloque a rota da pagou antes do que lê o corpo, ou entregue o corpo em request.body',
        )
      }
      return { status: 200, message: 'ignored: not about a payment' }
    }

    const key = `${name}:${id}`
    const deadline = Date.now() + WAIT_MS
    for (;;) {
      const token = randomUUID()
      let started = performance.now()
      let held = await store.lock(key, token, lockMs)
      while (!held) {
        if (Date.now() > deadline) return { status: 503, message: 'busy: send it again later' }
        await sleep(100)
        started = performance.now()
        held = await store.lock(key, token, lockMs)
      }
      let result: Result
      try {
        result = await handle(service, id, get, notice, held.state)
      } catch (error) {
        // If this fails too, the payment is free again after `lockMs`.
        await store.release(key, token).catch(() => undefined)
        throw error
      } finally {
        const took = performance.now() - started
        if (took > lockMs) {
          report(
            new Problem(
              `O pagamento ${id} do ${name} levou ${Math.round(took)} ms, mais que os ${lockMs} de lockMs. ` +
                'Outro aviso pode ter rodado a sua função de novo: confira o pedido',
            ),
          )
        }
      }
      await store.release(key, token, result.state)
      if (!result.more) return { status: 200, message: result.message }
    }
  }

  /** Reads the payment while holding it, so an old notice can never undo a newer one. */
  async function handle(
    service: Service,
    id: string,
    get: Get,
    notice: Notice,
    state: string | null,
  ): Promise<Result> {
    const raw = await service.load(id, get, notice)
    if (!raw) {
      // The "simulate" button of the Mercado Pago panel sends a payment that does not exist.
      if (notice.body['live_mode'] === false) return { message: 'ignored: a test' }
      throw new Problem(
        `O ${service.name} não conhece o pagamento ${id}. A chave é da mesma conta?`,
      )
    }
    const read = service.read(raw, notice)
    if (!read) {
      // Sending it again would not help, and Asaas stops the whole queue after 15 failures.
      const problem = 'tem uma situação que esta versão não conhece'
      report(new Problem(`O pagamento ${id} do ${service.name} ${problem}`))
      return { message: 'ignored: unknown status' }
    }
    if (read.id !== id) {
      throw new Problem(`O ${service.name} não respondeu sobre o pagamento ${id}`)
    }
    const payment: Payment = { provider: service.name, currency: 'BRL', ...read, raw }
    const before = remember(state)
    if (before.status === payment.status && before.refunded === payment.refunded) {
      return { message: 'already handled' }
    }
    const lost = payment.status === 'refunded' || payment.status === 'charged_back'
    if (payment.status === 'paid' && !before.paid) {
      await onPaid(payment)
      // A part may have gone back before the first notice. It is told in a second round, after this
      // one is written down, so that a failure in `onRefund` does not run `onPaid` again.
      if (onRefund && payment.refunded > before.refunded) {
        return { message: 'handled', state: `paid:${before.refunded}:paid`, more: true }
      }
    } else if (lost || payment.refunded > before.refunded) await onRefund?.(payment)
    else await onUpdate?.(payment)
    const paid = before.paid || payment.status === 'paid'
    return {
      message: 'handled',
      state: `${payment.status}:${payment.refunded}:${paid ? 'paid' : ''}`,
    }
  }

  async function answer(read: () => Promise<Notice>): Promise<Answer> {
    try {
      return await receive(await read())
    } catch (error) {
      if (error instanceof Unsupported) {
        report(error)
        return { status: 200, message: 'ignored: not supported yet' }
      }
      if (error instanceof BadRequest) {
        report(new Problem(`Aviso recusado: ${error.why}`))
        return { status: error.status, message: error.message }
      }
      report(error instanceof Error ? error : new Error(String(error)))
      return { status: 500, message: 'failed: send it again later' }
    }
  }

  return {
    async fetch(request) {
      const { status, message } = await answer(async () => {
        const raw = (await collect(request.body ?? [])).toString()
        return {
          header: (name) => request.headers.get(name) ?? '',
          query: new URL(request.url).searchParams,
          body: parse(raw),
          raw,
        }
      })
      return Response.json({ message }, { status })
    },
    async node(request, response) {
      const { status, message } = await answer(async () => {
        // Express changes `url` inside routers and may have read the body already.
        const { originalUrl, body, rawBody } = request as Read
        const given = rawBody ?? (unread(request) ? undefined : body)
        const lost = given === undefined && request.readableDidRead === true
        const whole = given ?? (lost ? undefined : await collect(request))
        const raw =
          typeof whole === 'string' || Buffer.isBuffer(whole) ? whole.toString() : undefined
        return {
          header: (name) => [request.headers[name]].flat()[0] ?? '',
          query: new URL(originalUrl ?? request.url ?? '/', 'http://localhost').searchParams,
          body: raw === undefined ? record(body) : parse(raw),
          raw,
          lost,
        }
      })
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ message }))
    },
  }
}

/** What Express and the platforms built on it may add to the request. */
interface Read {
  originalUrl?: string
  body?: unknown
  rawBody?: unknown
}

/**
 * In Express 4, a parser that does not know the type of the body, such as `express.urlencoded()`,
 * leaves `{}` in its place and the real one still to be read.
 */
const unread = (request: IncomingMessage & Read) =>
  request.readableDidRead === false && Object.keys(record(request.body)).length === 0

/** Each provider leaves its own mark, so one address can receive from all of them. */
function sender({ header, query }: Notice): Provider | undefined {
  if (header('asaas-access-token')) return 'asaas'
  if (header('stripe-signature')) return 'stripe'
  if (header('x-authenticity-token')) return 'pagbank'
  // It also sends `x-webhook-signature`, so it comes before Woovi.
  if (header('x-webhook-secret') || query.has('webhookSecret')) return 'abacatepay'
  if (header('x-webhook-signature')) return 'woovi'
  if (header('x-signature')) return 'mercadopago'
  return query.has('pagarme') ? 'pagarme' : undefined
}

const BUILDING: Webhook = {
  fetch: async () => new Response(null, { status: 503 }),
  node: async (_, response) => void response.writeHead(503).end(),
}

/** What was already handled: `status:refunded:paid`, where `paid` says that `onPaid` has run. */
function remember(state: string | null) {
  const [status = '', refunded, paid] = (state ?? '').split(':')
  return { status, refunded: Number(refunded ?? 0), paid: paid === 'paid' }
}

class BadRequest extends Error {
  status: number
  /** The message goes to who sent the notice. This goes to `onError`. */
  why: string
  constructor(status: number, message: string, why: string) {
    super(message)
    this.status = status
    this.why = why
  }
}

/** A missing environment variable must stop the app at the start, not refuse notices later. */
function need(name: string, given: object, fields: string[]): void {
  for (const field of fields) {
    const value = (given as Raw)[field]
    if (typeof value !== 'string' || !value.trim())
      throw new Error(`pagou: ${name}.${field} está vazio`)
  }
}

async function ask(name: Provider, url: string, headers = {}): Promise<Raw | undefined> {
  const response = await fetch(url, {
    headers: { 'user-agent': 'pagou', ...headers },
    // A redirect would take the key somewhere else.
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_MS),
  })
  if (response.status === 404) return undefined
  if (!response.ok) {
    throw new Problem(`O ${name} respondeu ${response.status} em ${new URL(url).pathname}`)
  }
  return record(await response.json())
}

async function collect(stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > MAX_BODY) throw new BadRequest(413, 'body too large', 'o corpo é grande demais')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parse(raw: string): Raw {
  if (!raw) return {}
  if (raw.startsWith('notificationCode=')) return Object.fromEntries(new URLSearchParams(raw))
  try {
    return record(JSON.parse(raw))
  } catch {
    throw new BadRequest(400, 'body is not JSON', 'o corpo não é JSON')
  }
}
