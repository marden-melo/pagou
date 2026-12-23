# Como contribuir

Obrigado por ajudar. Issues e pull requests podem ser em português ou inglês. O código, os commits e os comentários ficam em inglês; o que aparece para quem usa fica em português.

## Escolha algo

- As [boas para começar](https://github.com/marden-melo/pagou/labels/good%20first%20issue) dizem em qual arquivo mexer. Deixe um comentário para duas pessoas não fazerem a mesma coisa.
- O serviço real responde de outro jeito? Isso vale muito: abra uma issue com o link da documentação ou a resposta de verdade, sem chaves e sem dados de clientes.
- Correção pequena pode ir direto no pull request. Para algo novo, abra uma issue antes.

## Prepare

Você precisa do Node.js 22.18 ou mais novo e do [pnpm](https://pnpm.io/pt/installation).

```sh
git clone https://github.com/SEU-NOME/pagou
cd pagou
pnpm install
pnpm run check
```

O `pnpm run check` confere os tipos, o estilo e os testes, igual ao GitHub. Os testes usam a [maquininha](https://github.com/marden-melo/maquininha) e um Postgres que roda dentro do próprio Node, então você não precisa de conta nem de banco instalado.

## Onde fica cada coisa

| Arquivo                 | O que faz                                                      |
| ----------------------- | -------------------------------------------------------------- |
| `src/index.ts`          | Recebe o aviso, evita repetição e chama as funções             |
| `src/types.ts`          | O que todo serviço precisa ter, em `Service`                   |
| `src/mercadopago.ts`    | Assinatura, consulta e nomes do Mercado Pago                   |
| `src/asaas.ts`          | O mesmo para o Asaas. Cada serviço tem o seu arquivo           |
| `src/store.ts`          | A memória do que já foi tratado, no processo ou no Postgres    |
| `test/pagou.test.ts`    | O caminho completo, com a maquininha                           |
| `test/services.test.ts` | Os serviços que a maquininha não simula                        |
| `test/odd.test.ts`      | O que quase nunca acontece: contestação, banco fora do ar etc. |

## Pull requests

- Uma mudança por pull request.
- Corrigiu um erro? Inclua um teste que falha sem a sua correção.
- Serviço novo? Siga a documentação oficial e coloque o link no pull request.
- O pacote não tem dependências. Queremos que continue assim.

Você vai ter resposta, mesmo que seja um não. Se passar uma semana em silêncio, comente no pull request.
