import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { asaas, type AsaasOptions } from './asaas.ts'
import { mercadopago, type MercadoPagoOptions } from './mercadopago.ts'
import { memoryStore } from './store.ts'
import { record, type Notice, type Payment, type Raw, type Service, type Store } from './types.ts'

export { memoryStore, postgresStore, POSTGRES_TABLE, type Query } from './store.ts'
export type { AsaasOptions, MercadoPagoOptions }
export type { Method, Payment, Provider, Status, Store } from './types.ts'

export interface Options {
  mercadopago?: MercadoPagoOptions
  asaas?: AsaasOptions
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
  /** Longest time your function can take before another notice may start it again. */
  lockMs?: number
}

interface Answer {
  status: number
  message: string
}

/** Something this package found by itself, so where it happened in the code does not matter. */
class Problem extends Error {}

interface Result {
  message: string
  /** Kept for the next notice. Missing when nothing was handled. */
  state?: string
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
  if (options.mercadopago) {
    need('mercadopago', options.mercadopago, ['accessToken', 'webhookSecret'])
    services.push(mercadopago(options.mercadopago))
  }
  if (options.asaas) {
    need('asaas', options.asaas, ['apiKey', 'webhookToken'])
    services.push(asaas(options.asaas))
  }
  if (!services.length) throw new Error('pagou: configure mercadopago, asaas ou os dois')
  if (typeof onPaid !== 'function') throw new Error('pagou: falta a função onPaid')

  async function receive(notice: Notice): Promise<Answer> {
    const name = notice.header('asaas-access-token') ? 'asaas' : 'mercadopago'
    const service = services.find((candidate) => candidate.name === name)
    if (!service?.verify(notice)) {
      report(new Problem(`Aviso recusado: a assinatura do ${name} não confere ou não veio`))
      return { status: 401, message: 'invalid signature' }
    }
    const id = service.paymentId(notice)
    if (!id) return { status: 200, message: 'ignored: not about a payment' }

    const key = `${name}:${id}`
    const token = randomUUID()
    const deadline = Date.now() + WAIT_MS
    let held = await store.lock(key, token, lockMs)
    while (!held) {
      if (Date.now() > deadline) return { status: 503, message: 'busy: send it again later' }
      await sleep(100)
      held = await store.lock(key, token, lockMs)
    }
    let result: Result
    try {
      result = await handle(service, id, notice, held.state)
    } catch (error) {
      // If this fails too, the payment is free again after `lockMs`.
      await store.release(key, token).catch(() => undefined)
      throw error
    }
    await store.release(key, token, result.state)
    return { status: 200, message: result.message }
  }

  /** Reads the payment while holding it, so an old notice can never undo a newer one. */
  async function handle(
    service: Service,
    id: string,
    notice: Notice,
    state: string | null,
  ): Promise<Result> {
    const raw = await load(service, id)
    if (!raw) {
      // The "simulate" button of the Mercado Pago panel sends a payment that does not exist.
      if (notice.body['live_mode'] === false) return { message: 'ignored: a test' }
      throw new Problem(
        `O ${service.name} não conhece o pagamento ${id}. A chave é da mesma conta?`,
      )
    }
    const read = service.read(raw)
    if (!read) {
      // Sending it again would not help, and Asaas stops the whole queue after 15 failures.
      const problem = 'tem uma situação que esta versão não conhece'
      report(new Problem(`O pagamento ${id} do ${service.name} ${problem}`))
      return { message: 'ignored: unknown status' }
    }
    const payment: Payment = { provider: service.name, ...read, raw }
    const before = remember(state)
    if (before.status === payment.status && before.refunded === payment.refunded) {
      return { message: 'already handled' }
    }
    const lost = payment.status === 'refunded' || payment.status === 'charged_back'
    if (payment.status === 'paid' && !before.paid) await onPaid(payment)
    else if (lost || payment.refunded > before.refunded) await onRefund?.(payment)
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
      if (error instanceof BadRequest) return { status: error.status, message: error.message }
      report(error instanceof Error ? error : new Error(String(error)))
      return { status: 500, message: 'failed: send it again later' }
    }
  }

  return {
    async fetch(request) {
      const { status, message } = await answer(async () => ({
        header: (name) => request.headers.get(name) ?? '',
        query: new URL(request.url).searchParams,
        body: parse(await collect(request.body ?? [])),
      }))
      return Response.json({ message }, { status })
    },
    async node(request, response) {
      const { status, message } = await answer(async () => {
        // Express changes `url` inside routers and may have read the body already.
        const { originalUrl, body } = request as { originalUrl?: string; body?: unknown }
        return {
          header: (name) => [request.headers[name]].flat()[0] ?? '',
          query: new URL(originalUrl ?? request.url ?? '/', 'http://localhost').searchParams,
          body: parse(body ?? (await collect(request))),
        }
      })
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ message }))
    },
  }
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
  constructor(status: number, message: string) {
    super(message)
    this.status = status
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

async function load(service: Service, id: string): Promise<Raw | undefined> {
  const { url, headers } = service.request(id)
  const response = await fetch(url, {
    headers,
    // A redirect would take the key somewhere else.
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_MS),
  })
  if (response.status === 404) return undefined
  if (!response.ok) {
    throw new Problem(
      `O ${service.name} respondeu ${response.status} ao consultar o pagamento ${id}`,
    )
  }
  return record(await response.json())
}

async function collect(stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > MAX_BODY) throw new BadRequest(413, 'body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parse(body: unknown): Raw {
  if (!Buffer.isBuffer(body) && typeof body !== 'string') return record(body)
  if (!body.length) return {}
  try {
    return record(JSON.parse(body.toString()))
  } catch {
    throw new BadRequest(400, 'body is not JSON')
  }
}
