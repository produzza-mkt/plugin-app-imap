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

Licença: AGPL-3.0, como o Mailflare.
