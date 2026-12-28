# IMAP e envio (submission) para o Mailflare

IMAP e SMTP submission para clientes de e-mail (Thunderbird, Outlook, celular), só no self-host. Portado do nosso fork.
Leva uma cópia do JMAP do `app-email`: ao atualizar o `app-email`, conferir a cópia.

Estado: em uso sobre o Mailflare 0.6.5 (2026-12-23). Plano: `produzza-mkt/dev`,
`planos/2026-12-22-mailflare-base-plugins.md`.

## Usar
Clonar em `packages/plugin-app-imap` do `produzza-mkt/mailflare` (branch `main`) e, na raiz do
Mailflare:

    npm run db:bundle
    node --test packages/plugin-app-imap/tests/*.test.mjs

## Um certificado por cliente
Com `SMTP_TLS_HOSTS_DIR` apontando para uma pasta, cada subpasta com nome de host (`mail.cliente.com/`) com
`fullchain.pem` e `privkey.pem` atende quem se conecta por aquele nome, em IMAP e no envio, com TLS direto ou STARTTLS.
Nome sem pasta, ou programa que não informa o nome, recebe o certificado de `SMTP_TLS_KEY`/`SMTP_TLS_CERT`, que segue
obrigatório. A pasta é relida a cada 10 minutos: cliente novo e renovação entram sem reiniciar, e um par com problema
não afeta os outros. O login continua escolhendo o cliente pelo domínio do endereço, não pelo nome do servidor.

## Pasta Promotions

Caixa no modo "tirar promoções da entrada" (`separate`) ganha a pasta `Promotions`; nos outros modos nada muda. Mover entre ela
e a INBOX vale como a correção feita na tela. Trocar o modo refaz só essas mensagens: as demais mantêm UID e UIDVALIDITY.

**Antes de voltar para uma versão sem esta pasta**, tire as caixas do modo `separate` e deixe cada uma sincronizar por IMAP; senão
as promoções ficam fora da INBOX no IMAP (na tela continuam) até a caixa ser refeita.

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
