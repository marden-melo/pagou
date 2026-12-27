# Mudanças

As versões anteriores estão em [Releases](https://github.com/marden-melo/pagou/releases).

## 0.3.2

- Pagar.me: uma senha com `+` no endereço do webhook, sem codificação, é aceita. Antes, todo aviso verdadeiro era recusado.
- O README explica que `refunded` é o total já devolvido, e que `onRefund` pode repetir com o mesmo valor.

## 0.3.1

**Atualize se você usa a Pagar.me.** Ela trocou o aviso de contestação, e a pagou ignorava o novo.

### Corrigido

- **Pagar.me:** os eventos `chargeback.*` agora são tratados. Eles substituem o `charge.chargedback`, com migração prevista até 30/09/2026. Se um deles vier sem o número da cobrança, a pagou avisa em `onError`.
- **Pagar.me:** um boleto pago que está sendo estornado continua `paid` até o dinheiro sair. Antes, voltava para `waiting`.
- Se outra parte do sistema já leu o corpo do aviso, como faz o Fastify, a pagou responde com erro e diz o que mudar. Antes, respondia 200 e o aviso se perdia.
- Avisos recusados porque o corpo não é JSON ou é grande demais agora chegam em `onError`.
- Um `lockMs` inválido, como `0` ou `NaN`, agora impede o sistema de iniciar. Antes, a trava não funcionava e `onPaid` podia rodar mais de uma vez.

### O que muda para você

- **Pagar.me:** assine também os eventos `chargeback.*` no painel.
- `lockMs` precisa ser um número inteiro maior que zero.

O formato do aviso `chargeback.*` não aparece na documentação da Pagar.me. A pagou usa o `chargeId` que a documentação mostra na consulta de disputas, e isso não foi testado com uma contestação real.
