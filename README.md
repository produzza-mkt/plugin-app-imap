# IMAP e envio (submission) para o Mailflare

IMAP e SMTP submission para clientes de e-mail (Thunderbird, Outlook, celular), só no self-host. Portado do nosso fork.
Leva uma cópia do JMAP do `app-email`: ao atualizar o `app-email`, conferir a cópia.

Estado: em teste sobre o Mailflare 0.6.5; não está em produção. Plano: `produzza-mkt/dev`,
`planos/2026-12-22-mailflare-base-plugins.md`.

## Usar
Clonar em `packages/plugin-app-imap` do `produzza-mkt/mailflare` (branch `feature/base-plugins-0.6.5`) e, na raiz do
Mailflare:

    npm run db:bundle
    node --test packages/plugin-app-imap/tests/*.test.mjs

## Reenvio automático
Rotina a cada minuto (`src/lib/outbound-retry.ts`). Vale para o e-mail que quem enviou já dá como aceito: agendado, em
espera do desfazer, ou recebido por SMTP com 250.

| Situação | O que acontece |
|---|---|
| Provedor recusa por ora (4xx) | Volta para a fila de agendados com o mesmo job: 1 min, dobrando até 1 h, por 23 h desde a primeira falha |
| Isso acontece durante o envio por SMTP | O cliente recebe 250 e o Mailflare reenvia |
| Recusa definitiva, ou resultado que o provedor não confirmou | Não é reenviado (reenviar poderia duplicar) |
| Envio imediato pela web ou API | Não é reenviado: quem enviou recebeu o erro |
| Entrega cortada por queda do servidor | Depois de 30 min vira falha "não confirmada" |
| Agendado cujo aviso da fila se perdeu | É entregue, se venceu há menos de 24 h |

Entre uma tentativa e outra a mensagem aparece como agendada e pode ser cancelada. O webhook `message.failed` dispara a
cada tentativa que falha.

Testes com o servidor de verdade (depois do build): `node packages/plugin-app-imap/e2e/fila.mjs` e `e2e/uso-real.mjs`.

Licença: AGPL-3.0, como o Mailflare.
