import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import express from 'express'
import { start, type Maquininha } from 'maquininha'
import {
  memoryStore,
  pagou,
  postgresStore,
  POSTGRES_TABLE,
  type Options,
  type Payment,
  type Webhook,
} from '../src/index.ts'

let machine: Maquininha
let pg: PGlite
let server: Server
let webhook: Webhook
let url: string
let seen: [event: string, payment: Payment][]
let errors: Error[]

const options = (extra: Partial<Options> = {}): Options => ({
  mercadopago: {
    accessToken: 'TEST',
    webhookSecret: machine.simulator.settings.mercadopagoSecret,
    baseUrl: machine.url,
  },
  asaas: {
    apiKey: '$aact_hmlg_x',
    webhookToken: machine.simulator.settings.asaasToken,
    baseUrl: machine.url,
  },
  onPaid: (payment) => void seen.push(['paid', payment]),
  onRefund: (payment) => void seen.push(['refund', payment]),
  onUpdate: (payment) => void seen.push(['update', payment]),
  onError: (error) => void errors.push(error),
  ...extra,
})

before(async () => {
  pg = await PGlite.create()
  await pg.exec(POSTGRES_TABLE)
  await pg.exec(POSTGRES_TABLE)
  machine = await start({ port: 0, lateMs: 50, speed: 1_000_000 })
  const app = express()
  app.use(express.json())
  app.post('/webhook', (request, response) => webhook.node(request, response))
  server = createServer(app).listen(0)
  await once(server, 'listening')
  url = `http://localhost:${(server.address() as AddressInfo).port}/webhook`
})
after(async () => {
  await pg.close()
  await machine.close()
  server.close()
})
beforeEach(() => {
  machine.simulator.reset()
  seen = []
  errors = []
  webhook = pagou(options())
})

async function api(path: string, body: object, headers = {}): Promise<{ id: string }> {
  const response = await fetch(machine.url + path, {
    method: 'POST',
    headers: {
      authorization: 'Bearer TEST',
      access_token: 'x',
      'content-type': 'application/json',
      'x-idempotency-key': crypto.randomUUID(),
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const result = (await response.json()) as { id: string }
  assert.ok(result.id, JSON.stringify(result))
  return result
}

async function mercadopago(extra = {}): Promise<string> {
  const { id } = await api('/v1/payments', {
    transaction_amount: 49.9,
    payment_method_id: 'pix',
    external_reference: 'pedido-7',
    notification_url: url,
    payer: { email: 'ana@exemplo.com.br' },
    ...extra,
  })
  return `mercadopago:${id}`
}

async function asaas(): Promise<string> {
  machine.simulator.settings.asaasWebhook = url
  const customer = await api('/v3/customers', { name: 'Ana', cpfCnpj: '24971563792' })
  const { id } = await api('/v3/payments', {
    customer: customer.id,
    billingType: 'PIX',
    value: 30,
    dueDate: '2030-01-01',
    externalReference: 'pedido-8',
  })
  return `asaas:${id}`
}

const settled = async () => {
  // Up to 20 seconds, because a busy machine is slow to answer.
  for (let i = 0; i < 1000; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    const { notices } = machine.simulator
    if (notices.length && !notices.some(({ outcome }) => /sending|scheduled/.test(outcome))) return
  }
  assert.fail('notices still on their way')
}
const events = () => seen.map(([event, { status }]) => (event === 'update' ? status : event))

for (const [name, create, reference, amount] of [
  ['Mercado Pago', mercadopago, 'pedido-7', 49.9],
  ['Asaas', asaas, 'pedido-8', 30],
] as const) {
  test(`${name}: the same shape for a paid and refunded Pix`, async () => {
    const key = await create()
    await settled()
    await machine.simulator.act(key, 'pay')
    await machine.simulator.act(key, 'refund')
    await settled()
    assert.deepEqual(events(), ['waiting', 'paid', 'refund'])
    const [, [, paid], [, refunded]] = seen as [never, [string, Payment], [string, Payment]]
    assert.equal(`${paid.provider}:${paid.id}`, key)
    assert.equal(paid.method, 'pix')
    assert.equal(paid.reference, reference)
    assert.equal(paid.amount, amount)
    assert.equal(paid.refunded, 0)
    assert.equal(refunded.refunded, amount)
    assert.deepEqual(errors, [])
  })

  test(`${name}: repeated, late and out of order notices run the code once`, async () => {
    for (const scenario of ['duplicate', 'late', 'disorder'] as const) {
      machine.simulator.reset()
      seen = []
      const key = await create()
      await settled()
      await machine.simulator.act(key, 'pay', scenario)
      await settled()
      assert.equal(events().filter((status) => status === 'paid').length, 1, scenario)
      assert.equal(events().at(-1), 'paid', scenario)
    }
    assert.deepEqual(errors, [])
  })

  test(`${name}: a forged notice is refused`, async () => {
    const key = await create()
    await settled()
    await machine.simulator.act(key, 'pay', 'forged')
    await settled()
    assert.deepEqual(events(), ['waiting'])
    assert.equal(machine.simulator.notices.at(-1)!.status, 401)
    assert.match(errors[0]!.message, /assinatura/)
  })
}

test('a failure in your code is tried again, and only until it works', async () => {
  let failures = 2
  webhook = pagou(
    options({
      onPaid: (payment) => {
        if (failures-- > 0) throw new Error('database is down')
        seen.push(['paid', payment])
      },
    }),
  )
  const key = await mercadopago()
  await settled()
  await machine.simulator.act(key, 'pay')
  await settled()
  assert.deepEqual(events(), ['waiting', 'paid'])
  assert.equal(errors.length, 2)
  assert.equal(errors[0]!.message, 'database is down')
})

test('a refund in parts tells each part', async () => {
  const key = await mercadopago({ payment_method_id: 'master', token: 'APRO' })
  await settled()
  await api(`/v1/payments/${key.split(':')[1]}/refunds`, { amount: 9.9 })
  await settled()
  await machine.simulator.act(key, 'refund')
  await settled()
  assert.deepEqual(
    seen.map(([event, { status, refunded }]) => [event, status, refunded]),
    [
      ['paid', 'paid', 0],
      ['refund', 'paid', 9.9],
      ['refund', 'refunded', 49.9],
    ],
  )
  assert.equal(seen[0]![1].method, 'card')
})

/** The same notice the simulator sent, as another framework would receive it. */
const replay = () => {
  const notice = machine.simulator.notices.at(-1)!
  return new Request(notice.url, {
    method: 'POST',
    headers: notice.headers,
    body: JSON.stringify(notice.body),
  })
}

test('works with Request and Response, and twenty at once run the code once', async () => {
  const key = await mercadopago()
  await machine.simulator.act(key, 'pay')
  await settled()
  const query = (text: string, values: unknown[]) => pg.query(text, values)
  for (const store of [memoryStore(), postgresStore(query)]) {
    seen = []
    const onPaid = (payment: Payment) => pause(30).then(() => seen.push(['paid', payment]))
    const slow = { store, onPaid }
    // Two servers that share the same store.
    const servers = [pagou(options(slow)), pagou(options(slow))]
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => servers[i % 2]!.fetch(replay())),
    )
    assert.deepEqual([...new Set(answers.map(({ status }) => status))], [200])
    assert.deepEqual(events(), ['paid'])
  }
  // After a restart, Postgres still remembers.
  seen = []
  const restarted = pagou(options({ store: postgresStore(query) }))
  assert.deepEqual(await (await restarted.fetch(replay())).json(), { message: 'already handled' })
  assert.deepEqual(seen, [])
})

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('a payment left behind by a server that died can be taken again', async () => {
  for (const store of [memoryStore(), postgresStore((text, values) => pg.query(text, values))]) {
    assert.deepEqual(await store.lock('a', 'one', 80), { state: null })
    assert.equal(await store.lock('a', 'two', 80), null)
    await pause(120)
    assert.deepEqual(await store.lock('a', 'two', 5_000), { state: null })
    // The first one wakes up late and must not take the payment from the second.
    await store.release('a', 'one', 'wrong')
    assert.equal(await store.lock('a', 'three', 80), null)
    await store.release('a', 'two', 'paid:0:paid')
    assert.deepEqual(await store.lock('a', 'three', 5_000), { state: 'paid:0:paid' })
    await store.release('a', 'three')
    assert.deepEqual(await store.lock('a', 'four', 5_000), { state: 'paid:0:paid' })
  }
})

test('the memory store does not grow forever', async () => {
  const store = memoryStore({ max: 3 })
  for (const key of ['a', 'b', 'c', 'd']) {
    await store.lock(key, key, 1_000)
    await store.release(key, key, 'paid:0:paid')
  }
  assert.deepEqual(await store.lock('a', 'x', 1_000), { state: null })
  assert.deepEqual(await store.lock('d', 'x', 1_000), { state: 'paid:0:paid' })
})

test('answers well to what is not a payment notice', async () => {
  const token = { 'asaas-access-token': machine.simulator.settings.asaasToken }
  const send = async (body: string, headers: Record<string, string> = token) => {
    const response = await webhook.fetch(new Request(url, { method: 'POST', headers, body }))
    return response.status
  }
  assert.equal(await send('{"event":"TRANSFER_DONE","transfer":{"id":"1"}}'), 200)
  assert.equal(await send('{"event":"PAYMENT_CREATED"}'), 200)
  assert.equal(await send('null'), 200)
  assert.equal(await send(''), 200)
  assert.equal(await send('{'), 400)
  assert.equal(await send('x'.repeat(1_000_001)), 413)
  assert.equal(await send('{}', {}), 401)
  assert.equal(await send('{}', { 'x-signature': 'ts=1,v1=' }), 401)
  assert.equal(await send('{}', { 'x-signature': ',=,v1' }), 401)
  assert.equal(await send('{"event":"PAYMENT_RECEIVED","payment":{"id":"../../x"}}'), 500)
  assert.deepEqual(seen, [])
})

test('complains at the start about missing settings', () => {
  const onPaid = () => undefined
  assert.throws(() => pagou({ onPaid }), /configure pelo menos um serviço/)
  const asaas = { apiKey: 'x', webhookToken: '' }
  assert.throws(() => pagou({ onPaid, asaas }), /asaas\.webhookToken está vazio/)
  const mercadopago = { accessToken: undefined as unknown as string, webhookSecret: 'x' }
  assert.throws(() => pagou({ onPaid, mercadopago }), /mercadopago\.accessToken está vazio/)
})

test('the build of Next.js does not need the keys, and never accepts a notice', async (t) => {
  process.env['NEXT_PHASE'] = 'phase-production-build'
  t.after(() => delete process.env['NEXT_PHASE'])
  const building = pagou({
    mercadopago: { accessToken: undefined as unknown as string, webhookSecret: '' },
    onPaid: () => assert.fail(),
  })
  assert.equal((await building.fetch(new Request(url, { method: 'POST' }))).status, 503)
})
