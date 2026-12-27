# pagou

**Receba os avisos de pagamento do Mercado Pago, Asaas, Stripe, PagBank, Pagar.me, AbacatePay e Woovi sem liberar um pedido duas vezes e sem acreditar em aviso falso.**

```ts
import { pagou } from 'pagou-webhook'

export const webhook = pagou({
  mercadopago: {
    accessToken: process.env.MP_ACCESS_TOKEN!,
    webhookSecret: process.env.MP_WEBHOOK_SECRET!,
  },
  asaas: {
    apiKey: process.env.ASAAS_API_KEY!,
    webhookToken: process.env.ASAAS_WEBHOOK_TOKEN!,
  },
  // Roda uma vez só na vida do pagamento
  async onPaid(payment) {
    await liberarPedido(payment.reference, payment.amount)
  },
  // O dinheiro voltou para o cliente, todo ou uma parte
  async onRefund(payment) {
    await registrarEstorno(payment.reference, payment.refunded)
  },
})
```

Use um serviço ou vários, no mesmo endereço. Se você trocar de serviço, o seu código continua igual.

## Instale

```sh
npm install pagou-webhook
```

Funciona no Node.js 22.18 ou mais novo e não instala mais nada junto.

## Escolha os serviços

| Serviço      | Configuração                                  | Onde vai o número do seu pedido        |
| ------------ | --------------------------------------------- | -------------------------------------- |
| Mercado Pago | `mercadopago: { accessToken, webhookSecret }` | `external_reference`                   |
| Asaas        | `asaas: { apiKey, webhookToken }`             | `externalReference`                    |
| Stripe       | `stripe: { secretKey, webhookSecret }`        | `metadata.reference`, no PaymentIntent |
| PagBank      | `pagbank: { token, sandbox }`                 | `reference_id`, no pedido              |
| Pagar.me     | `pagarme: { secretKey, webhookToken }`        | `code`                                 |
| AbacatePay   | `abacatepay: { apiKey, webhookSecret }`       | `externalId`                           |
| Woovi        | `woovi: { appId, sandbox }`                   | `correlationID`                        |

- **Mercado Pago:** o segredo fica em Suas integrações > Webhooks.
- **Asaas:** o `webhookToken` é o que você digitou ao criar o webhook, e não a chave da API.
- **Stripe:** assine os eventos `payment_intent.*`, `charge.refunded` e `charge.dispute.*`. No Checkout, mande o número do pedido em `payment_intent_data.metadata.reference`.
- **PagBank:** é o mesmo token da API. Use `sandbox: true` com o token de teste.
- **Pagar.me:** os avisos não têm assinatura. Invente uma senha longa, só com letras e números (por exemplo, com `openssl rand -hex 32`), use em `webhookToken` e cadastre o endereço com ela no fim: `https://sualoja.com/webhook?pagarme=SENHA`. Assine os eventos `charge.*` e `chargeback.*`.
- **AbacatePay:** use o webhook v2, com os eventos `checkout.*` e `transparent.*`.
- **Woovi:** assine os eventos de cobrança e `PIX_TRANSACTION_REFUND_SENT_CONFIRMED`. Use `sandbox: true` com o AppID de teste.

## Ligue no seu sistema

```ts
// Express, antes de app.use(express.json()) e de outros que leem o corpo
app.post('/webhook', webhook.node)

// Next.js, em app/webhook/route.ts
export const POST = webhook.fetch

// Hono
app.post('/webhook', (c) => webhook.fetch(c.req.raw))
```

Stripe, PagBank e Woovi assinam o texto exato do aviso, e o `express.json()` muda esse texto. Se a ordem estiver errada, a pagou diz isso no erro.

No Fastify, o corpo já foi lido quando a rota roda, então esses três não funcionam direto. Para os outros, entregue o que ele leu:

```ts
// Fastify
app.post('/webhook', (request, reply) =>
  webhook.node(Object.assign(request.raw, { body: request.body }), reply.raw),
)
```

## O que ela resolve

| O que acontece                       | O que a pagou faz                                                |
| ------------------------------------ | ---------------------------------------------------------------- |
| O mesmo aviso chega duas vezes       | Chama o seu código uma vez só, mesmo com vários servidores       |
| Alguém inventa um aviso              | Confere a assinatura e responde 401                              |
| O aviso antigo chega depois do novo  | Consulta a situação atual no serviço, então a ordem não importa  |
| O seu banco cai no meio              | Responde com erro, o serviço manda de novo e o seu código repete |
| Cada serviço usa um nome para "pago" | Entrega sempre os mesmos nomes                                   |

## Quando cada função roda

- `onPaid`: o cliente pagou. Roda uma única vez por pagamento, mesmo que ele seja contestado e volte a ficar pago.
- `onRefund`: estorno total, parcial ou contestação perdida. Em estornos parciais, roda a cada parte, e pode rodar de novo com o mesmo `refunded` quando só a situação muda. Se uma parte já tinha voltado quando o primeiro aviso chegou, roda logo depois de `onPaid`. Pode ser a primeira notícia de um pagamento estornado muito rápido.
- `onUpdate`: qualquer outra mudança, como cobrança criada, recusada, vencida ou contestada.
- `onError`: um aviso foi recusado ou algo falhou. Sem ela, a mensagem vai para o `console.error`.

Só `onPaid` é obrigatória. Se a sua função der erro, o serviço manda o aviso de novo e ela roda outra vez.

## O que cada função recebe

| Campo       | O que é                                                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`  | O nome do serviço, como `mercadopago`                                                                                                                                           |
| `id`        | O número do pagamento no serviço                                                                                                                                                |
| `status`    | `waiting`, `authorized`, `paid`, `refused`, `expired`, `cancelled`, `refunded`, `disputed` ou `charged_back`                                                                    |
| `amount`    | O valor, em reais e não em centavos                                                                                                                                             |
| `refunded`  | Quanto já voltou para o cliente ao todo, em reais: guarde este valor, sem somar ao anterior. Com estorno de uma parte, o `status` continua `paid`. Inclui a contestação perdida |
| `method`    | `pix`, `card`, `boleto` ou `other`                                                                                                                                              |
| `currency`  | A moeda. É `BRL`, a não ser que você cobre em outra pela Stripe                                                                                                                 |
| `reference` | O número do seu pedido                                                                                                                                                          |
| `raw`       | A resposta completa do serviço                                                                                                                                                  |

Confira o `amount` com o valor do pedido antes de liberar.

Em uma contestação perdida, a Stripe informa quanto o cliente contestou. O Mercado Pago e a Pagar.me não informam no pagamento, então `refunded` vem com o valor inteiro.

## Em produção, use um banco

Sem `store`, a memória do que já foi tratado some quando o sistema reinicia e guarda só os 10 mil pagamentos mais recentes. Um aviso repetido de um pagamento esquecido roda `onPaid` de novo. Dá para aumentar com `memoryStore({ max: 100_000 })`. Com Postgres, nada disso acontece:

```ts
import { pagou, postgresStore, POSTGRES_TABLE } from 'pagou-webhook'

// Cria a tabela, se ainda não existir. Rode uma vez, junto com as suas migrações.
await pool.query(POSTGRES_TABLE)

// Com pg
const store = postgresStore((sql, valores) => pool.query(sql, valores))

// Com postgres.js
const store = postgresStore((texto, valores) => sql.unsafe(texto, valores))

export const webhook = pagou({ ...opcoes, store })
```

Usa outro banco? Escreva as funções `lock` e `release` do tipo `Store`. O arquivo [store.ts](https://github.com/marden-melo/pagou/blob/main/src/store.ts) serve de modelo.

## Limites

- Se o servidor cair depois do seu código terminar e antes de a pagou anotar isso, o seu código roda de novo. Para fechar essa brecha, faça a mudança no pedido só se ele ainda não estiver pago.
- Sua função tem 60 segundos (`lockMs`), mas o Mercado Pago espera a resposta por 22. Mande tarefas demoradas para uma fila. Se ela passar de `lockMs`, outro aviso pode rodar a função de novo, e a pagou conta isso em `onError`.
- **Mercado Pago:** ela trata os avisos do tipo `payment`. Os de Orders, assinaturas e o IPN antigo ficam de fora. Uma contestação em aberto chega em `onUpdate`, como `disputed`, e só vira `onRefund` se o cliente ganhar. Não confirmamos, com conta real, se ele sempre manda outro aviso de `payment` no fim: acompanhe as contestações também no painel dele.
- **PagBank:** estornos e contestações chegam em um formato antigo, sem assinatura e sem o número do pedido. A pagou não consegue usar esses avisos, então não conte com `onRefund` nesse serviço.
- **Pagar.me:** contestações só aparecem quando a cobrança recebe a situação `chargedback`: para clientes PSP e, desde julho de 2026, para clientes Gateway com captura pela Stone. A documentação trata essa situação como final, então uma contestação ganha não volta a `paid`: acompanhe no painel deles.
- **AbacatePay:** assinaturas e links de pagamento ficam de fora, porque as vendas repetem o mesmo número. Quando chega um, a pagou avisa em `onError`.
- **Woovi:** contestações de Pix (MED) ficam de fora.
- **Efí, Inter e Cora** pedem um certificado para conversar com o servidor deles e ainda não funcionam aqui.

## Teste sem gastar

A [maquininha](https://github.com/marden-melo/maquininha) envia avisos repetidos, falsos e fora de ordem no seu computador. Ela simula o Mercado Pago e o Asaas.

Nos outros serviços, os testes da pagou usam os exemplos da documentação oficial. Nenhum serviço foi testado ainda com conta real: faça uma venda de teste antes de abrir a loja.

## Contribuir

Achou um erro ou falta algo? [Abra uma issue](https://github.com/marden-melo/pagou/issues) ou veja [como contribuir](https://github.com/marden-melo/pagou/blob/main/CONTRIBUTING.md).

## Apoiar

A pagou é grátis e vai continuar assim. Se ela ajudou você, dá para [apoiar pelo Mercado Pago](https://link.mercadopago.com.br/hangup) ou pelo [GitHub Sponsors](https://github.com/sponsors/marden-melo), de qualquer país.

## Licença

[MIT](LICENSE). Projeto independente, sem ligação com os serviços citados.
