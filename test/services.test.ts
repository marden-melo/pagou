import assert from 'node:assert/strict'
import { createHash, createSign, generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import express from 'express'
import Stripe from 'stripe'
import { pagou, type Options, type Payment } from '../src/index.ts'

/** Answers each address as the documentation of the provider shows. */
let provider: Server
let baseUrl: string
let replies: Record<string, unknown>
let asked: { path: string; authorization: string | undefined }[]
let seen: [event: string, payment: Payment][]
let errors: string[]

before(async () => {
  provider = createServer((request, response) => {
    asked.push({ path: request.url!, authorization: request.headers.authorization })
    const reply = replies[request.url!]
    response.writeHead(reply ? 200 : 404).end(JSON.stringify(reply ?? {}))
  }).listen(0)
  await once(provider, 'listening')
  baseUrl = `http://localhost:${(provider.address() as AddressInfo).port}`
})
after(() => provider.close())
beforeEach(() => {
  replies = {}
  asked = []
  seen = []
  errors = []
})

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = publicKey.export({ type: 'spki', format: 'pem' })
const basic = (key: string) => `Basic ${Buffer.from(`${key}:`).toString('base64')}`

const options = (): Options => ({
  stripe: { secretKey: 'sk', webhookSecret: 'whsec_1', baseUrl },
  pagbank: { token: 'pb', baseUrl },
  pagarme: { secretKey: 'sk', webhookToken: 'long password', baseUrl },
  abacatepay: { apiKey: 'abc', webhookSecret: 'secret', baseUrl },
  woovi: { appId: 'app', baseUrl },
  onPaid: (payment) => void seen.push(['paid', payment]),
  onRefund: (payment) => void seen.push(['refund', payment]),
  onUpdate: (payment) => void seen.push(['update', payment]),
  onError: (error) => void errors.push(error.message),
})

interface Sent {
  url?: string
  headers?: Record<string, string>
  body: string
}
const request = ({ url = '', headers = {}, body }: Sent) =>
  new Request(`https://shop.test/webhook${url}`, { method: 'POST', headers, body })

const signStripe = (body: string, secret = 'whsec_1', timestamp?: number) => ({
  'stripe-signature': Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret,
    ...(timestamp && { timestamp }),
  }),
})
const signPagBank = (body: string, token = 'pb') => ({
  'x-authenticity-token': createHash('sha256').update(`${token}-${body}`).digest('hex'),
})
const signWoovi = (body: string, key = privateKey) => ({
  'x-webhook-signature': createSign('RSA-SHA256').update(body).sign(key, 'base64'),
})

interface Case {
  authorization: string
  id: string
  /** Makes the provider answer that the payment is in this state. */
  state(status: 'waiting' | 'paid' | 'partly' | 'refunded'): void
  notice(): Sent
  forged(): Sent
  partial?: false
}

const intent = (status: string, charge: object = {}, extra: object = {}) => ({
  id: 'pi_1',
  object: 'payment_intent',
  amount: 4990,
  amount_received: status === 'succeeded' ? 4990 : 0,
  currency: 'brl',
  status,
  metadata: { reference: 'pedido-7' },
  latest_charge:
    status === 'succeeded'
      ? {
          amount_refunded: 0,
          refunded: false,
          disputed: false,
          payment_method_details: { type: 'pix' },
          ...charge,
        }
      : null,
  ...extra,
})
const INTENT = '/v1/payment_intents/pi_1?expand[]=latest_charge'

const order = (status: string, refunded = 0) => ({
  id: 'ORDE_1',
  reference_id: 'pedido-7',
  charges:
    status === 'NONE'
      ? []
      : [
          {
            id: 'CHAR_1',
            status,
            amount: {
              value: 4990,
              currency: 'BRL',
              summary: { total: 4990, paid: 4990, refunded },
            },
            payment_method: { type: 'PIX' },
          },
        ],
  qr_codes: [{ id: 'QRCO_1', amount: { value: 4990 } }],
})

const charge = (status: string, canceled?: number) => ({
  id: 'ch_1',
  code: 'pedido-7',
  amount: 4990,
  ...(status !== 'pending' && { paid_amount: 4990 }),
  ...(canceled && { canceled_amount: canceled }),
  status,
  currency: 'BRL',
  payment_method: 'pix',
})

const cases: Record<string, Case> = {
  stripe: {
    authorization: 'Bearer sk',
    id: 'pi_1',
    state(status) {
      const gone = { waiting: 0, paid: 0, partly: 990, refunded: 4990 }[status]
      replies[INTENT] = intent(status === 'waiting' ? 'requires_action' : 'succeeded', {
        amount_refunded: gone,
        refunded: gone === 4990,
      })
    },
    notice() {
      const object = { id: 'pi_1' }
      // Stripe sends the JSON with line breaks, so the exact text matters.
      const body = JSON.stringify({ type: 'payment_intent.succeeded', data: { object } }, null, 2)
      return { body, headers: signStripe(body) }
    },
    forged() {
      const { body } = this.notice()
      return { body, headers: signStripe(body, 'whsec_wrong') }
    },
  },
  pagbank: {
    authorization: 'Bearer pb',
    id: 'ORDE_1',
    state(status) {
      replies['/orders/ORDE_1'] = {
        waiting: order('NONE'),
        paid: order('PAID'),
        partly: order('PAID', 990),
        refunded: order('CANCELED', 4990),
      }[status]
    },
    notice() {
      const body = JSON.stringify(order('PAID'))
      return { body, headers: signPagBank(body) }
    },
    forged() {
      const { body } = this.notice()
      return { body, headers: signPagBank(body, 'wrong') }
    },
  },
  pagarme: {
    authorization: basic('sk'),
    id: 'ch_1',
    state(status) {
      replies['/core/v5/charges/ch_1'] = {
        waiting: charge('pending'),
        paid: charge('paid'),
        partly: charge('paid', 990),
        refunded: charge('canceled', 4990),
      }[status]
    },
    notice: () => ({
      url: '?pagarme=long%20password',
      body: JSON.stringify({ id: 'hook_1', type: 'charge.paid', data: charge('paid') }),
    }),
    forged() {
      return { ...this.notice(), url: '?pagarme=guess' }
    },
  },
  abacatepay: {
    authorization: 'Bearer abc',
    id: 'bill_1',
    partial: false,
    state(status) {
      const name = { waiting: 'PENDING', paid: 'PAID', partly: '', refunded: 'REFUNDED' }[status]
      const data = { id: 'bill_1', externalId: 'pedido-7', amount: 4990, status: name }
      replies['/v2/checkouts/get?id=bill_1'] = { data, error: null, success: true }
    },
    notice: () => ({
      url: '?webhookSecret=secret',
      headers: { 'x-webhook-secret': 'secret', 'x-webhook-signature': 'public' },
      body: JSON.stringify({
        event: 'checkout.completed',
        apiVersion: 2,
        data: {
          checkout: { id: 'bill_1', externalId: 'pedido-7', frequency: 'ONE_TIME' },
          payerInformation: { method: 'PIX' },
        },
      }),
    }),
    forged() {
      return { ...this.notice(), headers: { 'x-webhook-secret': 'guess' } }
    },
  },
  woovi: {
    authorization: 'app',
    id: 'pedido-7',
    state(status) {
      const refunds = [{ status: 'IN_PROCESSING', value: 1 }]
      if (status === 'partly' || status === 'refunded') {
        refunds.push({ status: 'CONFIRMED', value: 990 })
      }
      if (status === 'refunded') refunds.push({ status: 'CONFIRMED', value: 4000 })
      const name = status === 'waiting' ? 'ACTIVE' : 'COMPLETED'
      replies['/api/v1/webhook/public-keys'] = { public_keys: [{ is_current: true, key: pem }] }
      replies['/api/v1/charge/pedido-7'] = {
        charge: { correlationID: 'pedido-7', value: 4990, status: name, type: 'DYNAMIC' },
      }
      replies['/api/v1/charge/pedido-7/refund'] = { refunds }
    },
    notice() {
      const body = JSON.stringify({
        event: 'OPENPIX:CHARGE_COMPLETED',
        charge: { correlationID: 'pedido-7' },
      })
      return { body, headers: signWoovi(body) }
    },
    forged() {
      const { body } = this.notice()
      const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
      return { body, headers: signWoovi(body, other) }
    },
  },
}

for (const [name, service] of Object.entries(cases)) {
  test(`${name}: waiting, paid, repeated and refunded, always in the same words`, async () => {
    const webhook = pagou(options())
    const partly = service.partial === false ? [] : (['partly', 'partly'] as const)
    for (const status of ['waiting', 'paid', 'paid', ...partly, 'refunded', 'refunded'] as const) {
      service.state(status)
      const response = await webhook.fetch(request(service.notice()))
      assert.equal(response.status, 200, `${status}: ${errors.join()}`)
    }
    assert.deepEqual(
      seen.map(([event, { status, refunded }]) => [event, status, refunded]),
      [
        ['update', 'waiting', 0],
        ['paid', 'paid', 0],
        ...(partly.length ? [['refund', 'paid', 9.9]] : []),
        ['refund', 'refunded', 49.9],
      ],
    )
    const { raw, ...paid } = seen[1]![1]
    assert.ok(raw)
    assert.deepEqual(paid, {
      provider: name,
      id: service.id,
      status: 'paid',
      amount: 49.9,
      refunded: 0,
      currency: 'BRL',
      method: 'pix',
      reference: 'pedido-7',
    })
    const asking = asked.filter(({ path }) => !path.endsWith('public-keys'))
    assert.deepEqual(
      [...new Set(asking.map(({ authorization }) => authorization))],
      [service.authorization],
    )
    assert.deepEqual(errors, [])
  })

  test(`${name}: a forged notice is refused, and nobody is asked about it`, async () => {
    service.state('paid')
    const webhook = pagou(options())
    assert.equal((await webhook.fetch(request(service.forged()))).status, 401)
    assert.match(errors[0]!, new RegExp(`assinatura do ${name}`))
    assert.deepEqual(seen, [])
    assert.ok(asked.every(({ path }) => path.endsWith('public-keys')))
  })

  test(`${name}: twenty at once run the code once`, async () => {
    service.state('paid')
    const webhook = pagou(options())
    const answers = await Promise.all(
      Array.from({ length: 20 }, () => webhook.fetch(request(service.notice()))),
    )
    assert.ok(answers.every(({ status }) => status === 200))
    assert.equal(seen.length, 1)
  })

  test(`${name}: works on Express, before express.json()`, async () => {
    service.state('paid')
    const app = express()
    app.post('/webhook', pagou(options()).node)
    app.use(express.json())
    const shop = createServer(app).listen(0)
    await once(shop, 'listening')
    const { url = '', headers = {}, body } = service.notice()
    const { port } = shop.address() as AddressInfo
    const response = await fetch(`http://localhost:${port}/webhook${url}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
    })
    shop.close()
    assert.equal(response.status, 200, errors.join())
    assert.equal(seen.length, 1)
  })
}

test('after express.json(), the ones that sign the exact body say what to change', async () => {
  const webhook = pagou(options())
  for (const [name, status] of [
    ['stripe', 500],
    ['pagbank', 500],
    ['woovi', 500],
    ['pagarme', 200],
    ['abacatepay', 200],
  ] as const) {
    cases[name]!.state('paid')
    const app = express()
    app.use(express.json())
    app.post('/webhook', webhook.node)
    const shop = createServer(app).listen(0)
    await once(shop, 'listening')
    const { url = '', headers = {}, body } = cases[name]!.notice()
    const { port } = shop.address() as AddressInfo
    const response = await fetch(`http://localhost:${port}/webhook${url}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
    })
    shop.close()
    assert.equal(response.status, status, name)
    if (status === 500) assert.match(errors.pop()!, /antes de app\.use\(express\.json\(\)\)/)
  }
})

test('stripe: an old signature is refused, and any of two secrets is accepted', async () => {
  cases['stripe']!.state('paid')
  const webhook = pagou(options())
  const { body } = cases['stripe']!.notice()
  const old = signStripe(body, 'whsec_1', Math.floor(Date.now() / 1000) - 400)
  assert.equal((await webhook.fetch(request({ body, headers: old }))).status, 401)
  const [a, b] = [signStripe(body, 'whsec_0'), signStripe(body)]
  const both = `${a['stripe-signature']},${b['stripe-signature'].split(',')[1]}`
  const response = await webhook.fetch(request({ body, headers: { 'stripe-signature': both } }))
  assert.equal(response.status, 200)
  for (const header of ['t=,v1=', 'v1=x', 't=NaN,v1=x', ',,=']) {
    const headers = { 'stripe-signature': header }
    assert.equal((await webhook.fetch(request({ body, headers }))).status, 401, header)
  }
})

test('stripe: disputes, declined cards and currencies without cents', async () => {
  const webhook = pagou(options())
  const DISPUTES = '/v1/disputes?limit=1&payment_intent=pi_1'
  const send = async (type: string, object: object) => {
    const body = JSON.stringify({ type, data: { object } })
    const response = await webhook.fetch(request({ body, headers: signStripe(body) }))
    assert.equal(response.status, 200, errors.join())
  }
  replies[INTENT] = intent('requires_payment_method', {}, { last_payment_error: { code: 'x' } })
  await send('payment_intent.payment_failed', { id: 'pi_1' })
  replies[INTENT] = intent('succeeded', { payment_method_details: { type: 'card' } })
  await send('payment_intent.succeeded', { id: 'pi_1' })
  replies[INTENT] = intent('succeeded', { disputed: true })
  for (const status of ['needs_response', 'under_review', 'won', 'lost']) {
    replies[DISPUTES] = { data: [{ id: 'dp_1', status }] }
    await send('charge.dispute.updated', { id: 'dp_1', payment_intent: 'pi_1' })
  }
  assert.deepEqual(
    seen.map(([event, { status }]) => `${event} ${status}`),
    ['update refused', 'paid paid', 'update disputed', 'update paid', 'refund charged_back'],
  )
  assert.equal(seen[4]![1].refunded, 49.9)
  assert.equal(seen[1]![1].method, 'card')
  seen = []
  replies[INTENT.replace('pi_1', 'pi_2')] = intent('succeeded', {}, { id: 'pi_2', currency: 'jpy' })
  await send('payment_intent.succeeded', { id: 'pi_2' })
  assert.equal(seen[0]![1].amount, 4990)
  assert.equal(seen[0]![1].currency, 'JPY')
  await send('customer.created', { id: 'cus_1' })
  await send('charge.succeeded', { id: 'ch_1', payment_intent: null })
  assert.equal(seen.length, 1)
})

test('stripe: a lost dispute counts what the customer took back', async () => {
  const body = JSON.stringify({
    type: 'charge.dispute.closed',
    data: { object: { payment_intent: 'pi_1' } },
  })
  for (const [returned, dispute, refunded] of [
    [0, { amount: 4990, currency: 'brl' }, 49.9],
    [0, { amount: 1000, currency: 'brl' }, 10],
    [990, { amount: 1000, currency: 'brl' }, 19.9],
    [990, { amount: 4990, currency: 'brl' }, 49.9],
    [0, { amount: 1000, currency: 'usd' }, 49.9],
  ] as const) {
    seen = []
    replies[INTENT] = intent('succeeded', { disputed: true, amount_refunded: returned })
    replies['/v1/disputes?limit=1&payment_intent=pi_1'] = { data: [{ status: 'lost', ...dispute }] }
    await pagou(options()).fetch(request({ body, headers: signStripe(body) }))
    const [event, payment] = seen[0]!
    assert.deepEqual(
      [event, payment.status, payment.refunded],
      ['refund', 'charged_back', refunded],
      JSON.stringify(dispute),
    )
  }
  assert.deepEqual(errors, [])
})

test('pagarme: a chargeback counts as everything given back', async () => {
  replies['/core/v5/charges/ch_1'] = charge('chargedback')
  await pagou(options()).fetch(request(cases['pagarme']!.notice()))
  const [event, { status, refunded }] = seen[0]!
  assert.deepEqual([event, status, refunded], ['refund', 'charged_back', 49.9])
})

test('pagarme: a chargeback is also told by the events about the dispute', async () => {
  const webhook = pagou(options())
  const send = async (type: string, data: object) => {
    const body = JSON.stringify({ id: 'hook_1', type, data })
    return (await webhook.fetch(request({ url: '?pagarme=long%20password', body }))).status
  }
  cases['pagarme']!.state('paid')
  assert.equal(await send('charge.paid', { id: 'ch_1' }), 200)
  replies['/core/v5/charges/ch_1'] = charge('chargedback')
  for (const [type, data] of [
    ['chargeback.received', { disputeId: '12345', chargeId: 'ch_1' }],
    ['chargeback.lost', { id: '12345', charge_id: 'ch_1' }],
    ['chargeback.lost', { id: '12345', charge: { id: 'ch_1' } }],
  ] as const) {
    assert.equal(await send(type, data), 200)
  }
  assert.deepEqual(
    seen.map(([event, { status }]) => `${event} ${status}`),
    ['paid paid', 'refund charged_back'],
  )
  assert.equal(asked.length, 4)
  assert.deepEqual(errors, [])
  // Without the charge there is nothing to ask, but nobody should have to find out by themselves.
  assert.equal(await send('chargeback.received', { disputeId: '12345' }), 200)
  assert.match(errors[0]!, /contestação do pagarme veio sem o número da cobrança/)
})

test('pagarme: a password with "+" works even when the address does not encode it', async () => {
  cases['pagarme']!.state('paid')
  const { body } = cases['pagarme']!.notice()
  const secret = 'ab+cd/ef=='
  const webhook = pagou({
    pagarme: { secretKey: 'sk', webhookToken: secret, baseUrl },
    onPaid() {},
    onError() {},
  })
  const status = async (sent: string) =>
    (await webhook.fetch(request({ url: `?pagarme=${sent}`, body }))).status
  assert.equal(await status(secret), 200)
  assert.equal(await status(encodeURIComponent(secret)), 200)
  assert.equal(await status('ab-cd/ef=='), 401)
})

test('pagarme: a boleto being refunded is still paid until the money leaves', async () => {
  const webhook = pagou(options())
  const refunding = { ...charge('processing'), last_transaction: { status: 'pending_refund' } }
  for (const reply of [charge('paid'), refunding, charge('canceled', 4990)]) {
    replies['/core/v5/charges/ch_1'] = reply
    await webhook.fetch(request(cases['pagarme']!.notice()))
  }
  assert.deepEqual(
    seen.map(([event, { status }]) => `${event} ${status}`),
    ['paid paid', 'refund refunded'],
  )
  replies['/core/v5/charges/ch_1'] = charge('processing')
  await pagou(options()).fetch(request(cases['pagarme']!.notice()))
  assert.equal(seen.at(-1)![1].status, 'waiting')
})

test('pagbank: an order paid on the second try, and the old format', async () => {
  const webhook = pagou(options())
  const [good] = order('PAID').charges
  const bad = {
    ...good,
    status: 'DECLINED',
    amount: { value: 4990, summary: { paid: 0, refunded: 0 } },
  }
  const { body, headers } = cases['pagbank']!.notice()
  replies['/orders/ORDE_1'] = { ...order('PAID'), charges: [bad] }
  await webhook.fetch(request({ body, headers: headers! }))
  replies['/orders/ORDE_1'] = { ...order('PAID'), charges: [good, bad] }
  await webhook.fetch(request({ body, headers: headers! }))
  assert.deepEqual(
    seen.map(([event, { status }]) => `${event} ${status}`),
    ['update refused', 'paid paid'],
  )
  const old = 'notificationCode=093C100E7FA87FA8C0B664B79F8359773B96&notificationType=transaction'
  assert.equal((await webhook.fetch(request({ body: old }))).status, 200)
  assert.deepEqual(errors, [])
})

test('pagarme: the order notice about the same money does nothing', async () => {
  cases['pagarme']!.state('paid')
  const body = JSON.stringify({ type: 'order.paid', data: { id: 'or_1' } })
  const response = await pagou(options()).fetch(request({ url: '?pagarme=long%20password', body }))
  assert.equal(response.status, 200)
  assert.deepEqual([seen, asked], [[], []])
})

test('abacatepay: a card paid inside the shop, and a coupon of 100%', async () => {
  const webhook = pagou(options())
  const headers = { 'x-webhook-secret': 'secret' }
  const transparent = { id: 'char_1', externalId: 'pedido-9', frequency: 'ONE_TIME' }
  replies['/v2/transparents/list?id=char_1'] = {
    data: [{ id: 'char_1', amount: 5000, status: 'APPROVED' }],
  }
  const data = { transparent, payerInformation: { method: 'CARD' } }
  await webhook.fetch(
    request({ headers, body: JSON.stringify({ event: 'transparent.completed', data }) }),
  )
  assert.deepEqual(errors, [])
  const [, { amount, method, reference }] = seen[0]!
  assert.deepEqual([amount, method, reference], [50, 'card', 'pedido-9'])

  replies['/v2/checkouts/get?id=bill_1'] = { data: { id: 'bill_1', amount: 0, status: 'REDEEMED' } }
  await webhook.fetch(request(cases['abacatepay']!.notice()))
  assert.deepEqual([seen[1]![0], seen[1]![1].amount], ['paid', 0])
})

test('abacatepay: a subscription is reported, instead of losing the renewals', async () => {
  const data = { checkout: { id: 'bill_1', frequency: 'SUBSCRIPTION' } }
  const response = await pagou(options()).fetch(
    request({
      headers: { 'x-webhook-secret': 'secret' },
      body: JSON.stringify({ event: 'checkout.completed', data }),
    }),
  )
  assert.equal(response.status, 200)
  assert.match(errors[0]!, /assinaturas/)
  assert.deepEqual(seen, [])
})

test('woovi: a refund tells the Pix, and a new key is accepted', async () => {
  const webhook = pagou(options())
  cases['woovi']!.state('paid')
  await webhook.fetch(request(cases['woovi']!.notice()))
  cases['woovi']!.state('refunded')
  replies['/api/v1/transaction/E1'] = { transaction: { charge: { correlationID: 'pedido-7' } } }
  const body = JSON.stringify({
    event: 'PIX_TRANSACTION_REFUND_SENT_CONFIRMED',
    originalTransaction: { endToEndId: 'E1' },
  })
  await webhook.fetch(request({ body, headers: signWoovi(body) }))
  assert.deepEqual(
    seen.map(([event, { status }]) => `${event} ${status}`),
    ['paid paid', 'refund refunded'],
  )
  assert.equal(asked.filter(({ path }) => path.endsWith('public-keys')).length, 1)
})

test('woovi: a new key is read, and forged notices do not make it ask every time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const webhook = pagou(options())
  const next = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const send = async (key: typeof privateKey) => {
    const { body } = cases['woovi']!.notice()
    return (await webhook.fetch(request({ body, headers: signWoovi(body, key) }))).status
  }
  const reads = () => asked.filter(({ path }) => path.endsWith('public-keys')).length
  cases['woovi']!.state('paid')
  assert.equal(await send(privateKey), 200)
  for (let i = 0; i < 5; i++) assert.equal(await send(next.privateKey), 401)
  assert.equal(reads(), 1)
  const key = next.publicKey.export({ type: 'spki', format: 'pem' })
  replies['/api/v1/webhook/public-keys'] = { public_keys: [{ key: pem }, { key }] }
  t.mock.timers.tick(11 * 60_000)
  assert.equal(await send(next.privateKey), 200)
  assert.equal(await send(privateKey), 200)
  assert.equal(reads(), 2)
})

test('woovi: when the keys do not come, the notice is not refused and works later', async () => {
  const webhook = pagou(options())
  const { notice, state } = cases['woovi']!
  for (const reply of [undefined, { public_keys: [] }]) {
    replies['/api/v1/webhook/public-keys'] = reply
    assert.equal((await webhook.fetch(request(notice()))).status, 500)
    assert.match(errors.pop()!, /não informou a chave/)
  }
  state('paid')
  assert.equal((await webhook.fetch(request(notice()))).status, 200)
  assert.equal(seen.length, 1)
})

test('an answer that does not tell which payment it is about releases nothing', async () => {
  const webhook = pagou(options())
  replies[INTENT] = { ...intent('succeeded'), id: 'pi_other' }
  const { notice } = cases['stripe']!
  assert.equal((await webhook.fetch(request(notice()))).status, 500)
  assert.match(errors[0]!, /não respondeu sobre o pagamento pi_1/)
  assert.deepEqual(seen, [])
})

test('a notice from a service that was not set up says which one', async () => {
  const { stripe, ...others } = options()
  assert.ok(stripe)
  const response = await pagou(others).fetch(request(cases['stripe']!.notice()))
  assert.equal(response.status, 401)
  assert.match(errors[0]!, /o stripe não está configurado/)
})

for (const [version, name] of [
  [4, 'express4'],
  [5, 'express'],
] as const) {
  test(`Express ${version}: a parser of another type before the route loses nothing`, async () => {
    const { default: framework } = (await import(name)) as { default: typeof express }
    for (const [service, { state, notice }] of Object.entries(cases)) {
      seen = []
      state('paid')
      const app = framework()
      app.use(framework.urlencoded({ extended: true }))
      app.post('/webhook', pagou(options()).node)
      const shop = createServer(app).listen(0)
      await once(shop, 'listening')
      const { url = '', headers = {}, body } = notice.call(cases[service]!)
      const { port } = shop.address() as AddressInfo
      const response = await fetch(`http://localhost:${port}/webhook${url}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body,
      })
      shop.close()
      assert.equal(response.status, 200, `${service}: ${errors.join()}`)
      assert.equal(seen.length, 1, service)
    }
  })
}
