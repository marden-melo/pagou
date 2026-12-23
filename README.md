# pagou

**Receba os avisos de pagamento do Mercado Pago e do Asaas sem liberar um pedido duas vezes e sem acreditar em aviso falso.**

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

Use um serviço ou os dois. O seu código é o mesmo.

## Instale

```sh
npm install pagou-webhook
```

Funciona no Node.js 22.18 ou mais novo e não instala mais nada junto.

O segredo do Mercado Pago fica em Suas integrações > Webhooks. O token do Asaas é o que você digitou ao criar o webhook, e não a chave da API.

## Ligue no seu sistema

```ts
// Express
app.post('/webhook', webhook.node)

// Next.js, em app/webhook/route.ts
export const POST = webhook.fetch

// Hono
app.post('/webhook', (c) => webhook.fetch(c.req.raw))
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
- `onRefund`: estorno total, parcial ou contestação perdida. Em estornos parciais, roda a cada parte. Pode ser a primeira notícia de um pagamento estornado muito rápido.
- `onUpdate`: qualquer outra mudança, como cobrança criada, recusada, vencida ou contestada.
- `onError`: um aviso foi recusado ou algo falhou. Sem ela, a mensagem vai para o `console.error`.

Só `onPaid` é obrigatória. Se a sua função der erro, o serviço manda o aviso de novo e ela roda outra vez.

## O que cada função recebe

| Campo       | O que é                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `provider`  | `mercadopago` ou `asaas`                                                                                     |
| `id`        | O número do pagamento no serviço                                                                             |
| `status`    | `waiting`, `authorized`, `paid`, `refused`, `expired`, `cancelled`, `refunded`, `disputed` ou `charged_back` |
| `amount`    | O valor, em reais                                                                                            |
| `refunded`  | Quanto já foi devolvido, em reais. Com estorno de uma parte, o `status` continua `paid`                      |
| `method`    | `pix`, `card`, `boleto` ou `other`                                                                           |
| `reference` | O número do pedido que você mandou em `external_reference` ou `externalReference`                            |
| `raw`       | A resposta completa do serviço                                                                               |

Confira o `amount` com o valor do pedido antes de liberar.

## Em produção, use um banco

Sem `store`, a memória do que já foi tratado some quando o sistema reinicia. Com Postgres, não:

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
- Sua função tem 60 segundos (`lockMs`), mas o Mercado Pago espera a resposta por 22. Mande tarefas demoradas para uma fila.
- No Mercado Pago, ela trata os avisos do tipo `payment`. Os de Orders, assinaturas e o IPN antigo ficam de fora.

## Teste sem gastar

A [maquininha](https://github.com/marden-melo/maquininha) envia avisos repetidos, falsos e fora de ordem no seu computador. É com ela que a pagou é testada.

## Contribuir

Achou um erro ou falta algo? [Abra uma issue](https://github.com/marden-melo/pagou/issues) ou veja [como contribuir](https://github.com/marden-melo/pagou/blob/main/CONTRIBUTING.md).

## Apoiar

A pagou é grátis e vai continuar assim. Se ela ajudou você, dá para [apoiar pelo Mercado Pago](https://link.mercadopago.com.br/hangup) ou pelo [GitHub Sponsors](https://github.com/sponsors/marden-melo), de qualquer país.

## Licença

[MIT](LICENSE). Projeto independente, sem ligação com o Mercado Pago ou o Asaas.
