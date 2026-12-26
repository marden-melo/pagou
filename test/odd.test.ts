import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import pg from 'pg'
import postgres from 'postgres'
import {
  memoryStore,
  pagou,
  postgresStore,
  POSTGRES_TABLE,
  type Options,
  type Payment,
  type Store,
  type Webhook,
} from '../src/index.ts'

/** Answers what the test asks for, including what the simulator never does. */
let provider: Server
let reply: { status: number; body: unknown; headers?: Record<string, string> }
let asked: { url: string; headers: Record<string, unknown> }[]
let baseUrl: string
let seen: string[]
let errors: string[]

before(async () => {
  provider = createServer((request, response) => {
    asked.push({ url: request.url!, headers: request.headers })
    response.writeHead(reply.status, reply.headers)
    response.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
  }).listen(0)
  await once(provider, 'listening')
  baseUrl = `http://localhost:${(provider.address() as AddressInfo).port}`
})
after(() => provider.close())
beforeEach(() => {
  asked = []
  seen = []
  errors = []
})

const note = (event: string) => (payment: Payment) =>
  void seen.push(`${event} ${payment.status} ${payment.refunded}`)
const options = (extra: Partial<Options> = {}): Options => ({
  asaas: { apiKey: 'key', webhookToken: 'token', baseUrl },
  onPaid: note('onPaid'),
  onRefund: note('onRefund'),
  onUpdate: note('onUpdate'),
  onError: (error) => void errors.push(error.message),
  ...extra,
})
const notice = (id = 'pay_1', body: object = {}) =>
  new Request('http://shop.test/webhook', {
    method: 'POST',
    headers: { 'asaas-access-token': 'token' },
    body: JSON.stringify({ event: 'PAYMENT_UPDATED', payment: { id }, ...body }),
  })
const asaas = (status: string, extra = {}) => ({
  status: 200,
  body: { id: 'pay_1', status, value: 100, billingType: 'CREDIT_CARD', ...extra },
})
const refund = (value: number, status = 'DONE') => ({ value, status })

test('onPaid runs once, even when the payment leaves "paid" and comes back', async () => {
  const webhook = pagou(options())
  for (const next of [
    asaas('PENDING'),
    asaas('CONFIRMED'),
    asaas('RECEIVED'),
    asaas('CHARGEBACK_REQUESTED'),
    asaas('CHARGEBACK_DISPUTE'),
    asaas('RECEIVED'),
    asaas('RECEIVED', { refunds: [refund(10, 'PENDING')] }),
    asaas('RECEIVED', { refunds: [refund(10)] }),
    asaas('RECEIVED', { refunds: [refund(10), refund(20.1)] }),
    asaas('REFUND_IN_PROGRESS', { refunds: [refund(10), refund(20.1)] }),
    asaas('REFUNDED', { refunds: [refund(10), refund(20.1), refund(69.9)] }),
  ]) {
    reply = next
    assert.equal((await webhook.fetch(notice())).status, 200)
  }
  assert.deepEqual(seen, [
    'onUpdate waiting 0',
    'onPaid paid 0',
    'onUpdate disputed 0',
    'onUpdate paid 0',
    'onRefund paid 10',
    'onRefund paid 30.1',
    'onRefund refunded 100',
  ])
  assert.deepEqual(errors, [])
})

test('a chargeback at Mercado Pago is a refund only when the customer wins', async () => {
  const mercadopago = { accessToken: 'token', webhookSecret: 'secret', baseUrl }
  const send = async (webhook: Webhook) => {
    const v1 = createHmac('sha256', 'secret').update('id:9;request-id:r;ts:1;').digest('hex')
    const request = new Request('http://shop.test/webhook?data.id=9&type=payment', {
      method: 'POST',
      headers: { 'x-request-id': 'r', 'x-signature': `ts=1,v1=${v1}` },
    })
    assert.equal((await webhook.fetch(request)).status, 200, errors.join())
  }
  const payment = (status: string, status_detail: string) => ({
    status: 200,
    body: {
      id: 9,
      status,
      status_detail,
      transaction_amount: 100,
      transaction_amount_refunded: 0,
      payment_type_id: 'credit_card',
    },
  })
  for (const [end, told] of [
    ['settled', 'onRefund charged_back 100'],
    ['reimbursed', 'onUpdate paid 0'],
  ] as const) {
    seen = []
    const webhook = pagou(options({ mercadopago }))
    for (const next of [
      payment('approved', 'accredited'),
      payment('charged_back', 'in_process'),
      payment('charged_back', end),
      payment('charged_back', end),
    ]) {
      reply = next
      await send(webhook)
    }
    assert.deepEqual(seen, ['onPaid paid 0', 'onUpdate disputed 0', told])
  }
})

test('a late payment is paid, and a removed one is cancelled', async () => {
  const webhook = pagou(options())
  for (const next of [asaas('OVERDUE'), asaas('RECEIVED')]) {
    reply = next
    await webhook.fetch(notice())
  }
  reply = asaas('PENDING', { id: 'pay_2', deleted: true })
  await webhook.fetch(notice('pay_2'))
  assert.deepEqual(seen, ['onUpdate expired 0', 'onPaid paid 0', 'onUpdate cancelled 0'])
})

test('a payment first seen when already refunded never runs onPaid', async () => {
  reply = asaas('REFUNDED')
  await pagou(options()).fetch(notice())
  assert.deepEqual(seen, ['onRefund refunded 100'])
})

test('a part refunded before the first notice runs onPaid and then onRefund, once each', async () => {
  reply = asaas('RECEIVED', { refunds: [refund(30)] })
  const webhook = pagou(options())
  for (let i = 0; i < 3; i++) assert.equal((await webhook.fetch(notice())).status, 200)
  assert.deepEqual(seen, ['onPaid paid 30', 'onRefund paid 30'])

  seen = []
  const other = pagou(options())
  const answers = await Promise.all(Array.from({ length: 10 }, () => other.fetch(notice())))
  assert.ok(answers.every(({ status }) => status === 200))
  assert.deepEqual(seen, ['onPaid paid 30', 'onRefund paid 30'])
})

test('when onRefund fails right after onPaid, only onRefund runs again', async () => {
  reply = asaas('RECEIVED', { refunds: [refund(30)] })
  let broken = true
  const onRefund = (payment: Payment) => {
    if (broken) throw new Error('database is down')
    note('onRefund')(payment)
  }
  const webhook = pagou(options({ onRefund }))
  assert.equal((await webhook.fetch(notice())).status, 500)
  broken = false
  assert.equal((await webhook.fetch(notice())).status, 200)
  assert.equal((await webhook.fetch(notice())).status, 200)
  assert.deepEqual(seen, ['onPaid paid 30', 'onRefund paid 30'])
})

test('onRefund and onUpdate can be left out', async () => {
  const { asaas: service, onPaid, onError } = options()
  const webhook = pagou({ asaas: service!, onPaid, onError: onError! })
  for (const status of ['PENDING', 'RECEIVED', 'REFUNDED']) {
    reply = asaas(status)
    assert.equal((await webhook.fetch(notice())).status, 200)
  }
  assert.deepEqual(seen, ['onPaid paid 0'])
})

test('when the provider answers badly, the notice comes back later', async () => {
  const webhook = pagou(options())
  for (const [next, message] of [
    [{ status: 401, body: {} }, /respondeu 401/],
    [{ status: 500, body: '<html>' }, /respondeu 500/],
    [{ status: 404, body: {} }, /não conhece o pagamento/],
    [{ status: 200, body: '<html>' }, /JSON/],
    [{ status: 302, body: '', headers: { location: `${baseUrl}/other` } }, /fetch failed/],
  ] as const) {
    asked = []
    reply = next
    assert.equal((await webhook.fetch(notice())).status, 500)
    assert.match(errors.pop()!, message)
    assert.equal(asked.length, 1)
  }
  reply = asaas('RECEIVED')
  assert.equal((await webhook.fetch(notice())).status, 200)
  assert.deepEqual(seen, ['onPaid paid 0'])
  assert.equal(asked.at(-1)!.headers['access_token'], 'key')
})

test('a status from the future is reported and does not stop the queue', async () => {
  reply = asaas('SOMETHING_NEW')
  assert.equal((await pagou(options()).fetch(notice())).status, 200)
  assert.match(errors[0]!, /não conhece/)
  assert.deepEqual(seen, [])
})

test('an id can never leave the payments route', async () => {
  reply = { status: 404, body: {} }
  await pagou(options()).fetch(notice('../customers?x=1#'))
  assert.equal(asked[0]!.url, '/v3/payments/..%2Fcustomers%3Fx%3D1%23')
})

test('a store that fails never loses a payment', async () => {
  const real = memoryStore()
  let broken: 'lock' | 'release' | '' = 'lock'
  const store: Store = {
    lock: async (...args) => {
      if (broken === 'lock') throw new Error('no database')
      return real.lock(...args)
    },
    release: async (...args) => {
      if (broken === 'release') throw new Error('no database')
      return real.release(...args)
    },
  }
  const webhook = pagou(options({ store, lockMs: 30 }))
  reply = asaas('RECEIVED')
  assert.equal((await webhook.fetch(notice())).status, 500)
  assert.deepEqual(seen, [])
  broken = 'release'
  assert.equal((await webhook.fetch(notice())).status, 500)
  broken = ''
  assert.equal((await webhook.fetch(notice())).status, 200)
  assert.equal((await webhook.fetch(notice())).status, 200)
  // The known limit: it ran, but there was no way to write that down.
  assert.deepEqual(seen, ['onPaid paid 0', 'onPaid paid 0'])
})

test('a function that takes longer than lockMs is reported', async () => {
  reply = asaas('RECEIVED')
  const onPaid = async (payment: Payment) => {
    await new Promise((resolve) => setTimeout(resolve, 80))
    note('onPaid')(payment)
  }
  assert.equal((await pagou(options({ onPaid, lockMs: 20 })).fetch(notice())).status, 200)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /pagamento pay_1 do asaas levou \d+ ms, mais que os 20 de lockMs/)
  const failing = () => onPaid({} as Payment).then(() => Promise.reject(new Error('mine')))
  errors = []
  await pagou(options({ onPaid: failing, lockMs: 20 })).fetch(notice())
  assert.equal(errors.length, 2)
  errors = []
  await pagou(options({ onPaid, lockMs: 60_000 })).fetch(notice())
  assert.deepEqual(errors, [])
})

test('a broken onError does not change the answer', async () => {
  const onError = () => {
    throw new Error('logger')
  }
  const webhook = pagou(options({ onError }))
  const forged = new Request('http://shop.test', { method: 'POST', body: '{}' })
  assert.equal((await webhook.fetch(forged)).status, 401)
})

test('without onError, a refused notice is one line and your errors come complete', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined)
  const mistake = new Error('mine')
  const onPaid = () => {
    throw mistake
  }
  const webhook = pagou({ asaas: options().asaas!, onPaid })
  await webhook.fetch(new Request('http://shop.test', { method: 'POST', body: '{}' }))
  reply = asaas('RECEIVED')
  await webhook.fetch(notice())
  assert.deepEqual(
    log.mock.calls.map(({ arguments: [, what] }) => what),
    ['Aviso recusado: não veio a assinatura de nenhum serviço', mistake],
  )
})

test('works with node:http without any framework, and survives a cut connection', async () => {
  reply = asaas('RECEIVED')
  const webhook = pagou(options())
  const shop = createServer(webhook.node).listen(0)
  await once(shop, 'listening')
  const { port } = shop.address() as AddressInfo
  const headers = { 'asaas-access-token': 'token' }
  const cut = httpRequest({ port, method: 'POST', headers: { ...headers, 'content-length': 99 } })
  cut.on('error', () => undefined)
  cut.write('{"event"')
  await new Promise((resolve) => setTimeout(resolve, 30))
  cut.destroy()
  const response = await fetch(`http://localhost:${port}/`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1' } }),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { message: 'handled' })
  assert.deepEqual(seen, ['onPaid paid 0'])
  shop.close()
})

test('a body that something else has already read is reported, and not ignored', async () => {
  reply = asaas('RECEIVED')
  const secret = 'secret'
  const mercadopago = { accessToken: 'token', webhookSecret: secret, baseUrl }
  const stripe = { secretKey: 'sk', webhookSecret: secret }
  const webhook = pagou(options({ mercadopago, stripe }))
  // Fastify does this: `request.raw` comes with no body and nothing left to read.
  const shop = createServer(async (request, response) => {
    for await (const chunk of request) void chunk
    await webhook.node(request, response)
  }).listen(0)
  await once(shop, 'listening')
  const url = `http://localhost:${(shop.address() as AddressInfo).port}/`
  const send = async (headers: Record<string, string>, query = '') =>
    (await fetch(url + query, { method: 'POST', headers, body: '{"event":"PAYMENT_RECEIVED"}' }))
      .status

  assert.equal(await send({ 'asaas-access-token': 'token' }), 500)
  assert.match(errors.pop()!, /corpo do aviso do asaas já tinha sido lido/)
  assert.equal(await send({ 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=x` }), 500)
  assert.match(errors.pop()!, /corpo original/)

  // Mercado Pago tells everything in the address, so it does not need the body.
  const sign = (id: string) => ({
    'x-signature': `ts=1,v1=${createHmac('sha256', secret).update(`id:${id};ts:1;`).digest('hex')}`,
  })
  reply = { status: 200, body: { id: 9, status: 'approved', transaction_amount: 1 } }
  assert.equal(await send(sign('9'), '?data.id=9&type=payment'), 200)
  assert.equal(await send(sign('8'), '?data.id=8&type=topic_other'), 200)
  assert.deepEqual([seen, errors], [['onPaid paid 0'], []])
  shop.close()
})

test('a notice that cannot be read is reported', async () => {
  const webhook = pagou(options())
  const headers = { 'asaas-access-token': 'token' }
  for (const [body, status, message] of [
    ['{', 400, /não é JSON/],
    ['x'.repeat(1_000_001), 413, /grande demais/],
  ] as const) {
    const request = new Request('http://shop.test', { method: 'POST', headers, body })
    assert.equal((await webhook.fetch(request)).status, status)
    assert.equal(errors.length, 1)
    assert.match(errors.pop()!, message)
  }
})

test('a lockMs that would not hold anything stops at the start', () => {
  for (const lockMs of [0, -1, NaN, Infinity, 1.5]) {
    assert.throws(() => pagou(options({ lockMs })), /lockMs/, String(lockMs))
  }
})

test('the Postgres store works through pg and postgres.js', async () => {
  const db = await PGlite.create()
  const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 5 })
  await server.start()
  const [, port] = /:(\d+)$/.exec(server.getServerConn())!
  const url = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`
  const pool = new pg.Pool({ connectionString: url, max: 1, ssl: false })
  const sql = postgres(url, { max: 1, ssl: false })
  await pool.query(POSTGRES_TABLE)
  const stores = {
    pg: postgresStore((text, values) => pool.query(text, values)),
    postgres: postgresStore((text, values) => sql.unsafe(text, values)),
  }
  for (const [name, store] of Object.entries(stores)) {
    assert.deepEqual(await store.lock(name, 'one', 5_000), { state: null }, name)
    assert.equal(await store.lock(name, 'two', 5_000), null, name)
    await store.release(name, 'one', 'paid:0:paid')
    assert.deepEqual(await store.lock(name, 'two', 5_000), { state: 'paid:0:paid' }, name)
    await store.release(name, 'two')
    assert.deepEqual(await store.lock(name, 'three', 5_000), { state: 'paid:0:paid' }, name)
  }
  await pool.end()
  await sql.end()
  await server.stop()
  await db.close()
})
