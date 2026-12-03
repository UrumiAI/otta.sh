# Bring your own email provider

otta core ships no email provider (the reference site has an optional default, below). It hands every email to EmDash, and EmDash hands it to the
**email-transport plugin** you select. Adding a provider means writing that plugin, about
50 lines. A working template is in [`examples/email-provider/`](../examples/email-provider/).

```
otta ──ctx.email.send()──▶ EmDash ──email:deliver──▶ your plugin ──HTTPS──▶ your email API
```

**Start from the template.** Copy `examples/email-provider/` to a new folder under `examples/`
or `packages/` (both are workspace globs). Rename `name` in `package.json`, and the plugin `id`
(`http-email`) and `entrypoint` in `src/index.ts`, so copies don't collide. Set `EMAIL_API_URL`
in `src/plugin.ts`, and change the request body to your API's shape. Run `pnpm install`, then
add `{ "path": "<your-folder>" }` to the root `tsconfig.json` references so `pnpm typecheck`
covers it.

## Default on the reference site (ADR-0043)

The reference site (`sites/staging`, built on `@urumi.ai/otta-store`) can register EmDash's first-party Cloudflare Email Sending provider: set
`OTTA_EMAIL_FROM` at build time (or the `emailFrom` option of `otta()`). Full steps, ordering and requirements are in
[`DEPLOYMENT.md`](../DEPLOYMENT.md) §3, Email. It needs Workers Paid and a sender domain on
Cloudflare. Workers Free merchants must leave it unset.

**If Settings says "provider not confirmed" or "last send failed", or mail does not arrive, check in order:**
1. The `send_email` binding named `EMAIL` is in the wrangler config you DEPLOYED
   (`wrangler.local.jsonc`; the build refuses a set sender without it).
2. The sender domain shows **active** under Compute > Email Service > Email Sending, and
   `OTTA_EMAIL_FROM` is an address on it.
3. The account is on **Workers Paid**.
4. A direct test send through the binding works. A selected provider that cannot send spends
   one of an order email's five attempts per try and parks it `failed`, so fix this BEFORE
   placing orders; unset `OTTA_EMAIL_FROM` and rebuild if you cannot.

**Bringing your own provider while `OTTA_EMAIL_FROM` is set:** two providers are then active.
Unset `OTTA_EMAIL_FROM` and rebuild, or select yours in EmDash Settings > Email. A persisted
selection sticks, so re-select after changing which providers are registered.

## The hook (emdash 1.0)

A provider registers one **exclusive** `email:deliver` hook and declares the
`hooks.email-transport:register` capability. Without that capability, EmDash skips the hook
with a warning. Without `exclusive: true`, the plugin never shows up as a provider.

```ts
import type { EmailDeliverEvent, PluginContext, SandboxedPlugin } from "emdash/plugin";

// Types from emdash, for reference:
// interface EmailDeliverEvent { message: EmailMessage; source: string } // source "otta" for otta's mail
// interface EmailMessage { to: string; cc?: string[]; replyTo?: string; subject: string; text: string; html?: string }

// The slice of PluginContext the handler uses. Tests can then pass a plain { kv, http } object.
export interface DeliverContext {
	kv: Pick<PluginContext["kv"], "get">;
	http?: PluginContext["http"];
}

export async function deliver(event: EmailDeliverEvent, ctx: DeliverContext): Promise<void> {
	/* POST event.message to your email API with ctx.http.fetch; throw on failure */
}

export default {
	hooks: { "email:deliver": { exclusive: true, handler: deliver } },
} satisfies SandboxedPlugin;
```

The message has no `from` and no idempotency key. Your plugin supplies the sender.

## The contract

- **Throw to fail.** Resolving means "accepted". Any throw is a failed send, and EmDash
  passes the error back to otta. otta keeps the order email in its outbox and retries it on
  a later sweep, up to the outbox's attempt limit. A failed login email is logged, not retried,
  and the shopper can request a new code.
- **Be fast.** otta waits 3 s when a shopper is waiting (the login code, and the order email
  right after payment), and 5 s per email in the background sweep. EmDash also stops waiting at
  the hook's `timeout`, which defaults to 5000 ms. Aim well under 3 s. Timeouts do not cancel
  your handler, so a "timed out" send can still complete afterwards.
- **No AbortSignal.** Don't pass `signal` in the `ctx.http.fetch` options. It cannot cross the
  sandbox boundary, and fails there with `DataCloneError`.
- **At-least-once.** A send that timed out, or succeeded but was not recorded, is sent again.
  If your API supports an `Idempotency-Key` header, send one derived from the message, for
  example a SHA-256 of `to`, `subject` and `text` via `crypto.subtle`. Otherwise recipients
  may occasionally get a duplicate. A content-derived key also suppresses a deliberate
  identical re-send within your API's idempotency window.
- **Don't leak secrets.** Error messages reach logs. Say the status and the host, never the
  API key or the response body. Don't attach the fetch error as `cause`, since it can quote
  your headers. Reject a key with non-printable characters before using it in a header.
- **Sender identity lives in the provider.** The from-address, SPF and DKIM are set up in
  your email API account and in your plugin's settings. otta has no from setting.
- **Egress is declared, https only.** Call the API with `ctx.http.fetch` (`network:request`
  capability), and list its **exact** hostname in `allowedHosts`, never a wildcard. Keep the
  URL in code, not in an admin setting, so settings cannot redirect your key.
- **Raw transports.** If you build MIME or SMTP headers yourself, reject CR/LF in `to`,
  `subject`, `replyTo` and every `cc` entry, and require each of `to`, `replyTo` and every
  `cc` entry to be one bare address (no `,` or `;`). A JSON body, as in the template, is safe.

## Settings and secrets

Use EmDash's plugin settings: declare a `settingsSchema` on the descriptor (`type: "secret"`
for the key) and read values in the hook with `ctx.kv.get("settings:<name>")`. Secret fields
are write-only in the admin and are never echoed back.

## Register and select it

1. Add the descriptor to the `plugins` array of the site's EmDash config, after the otta
   descriptors already there. `@urumi.ai/otta-plugin` exports no descriptor; each site writes its
   own (the staging site's are in `sites/store/src/emdash-options.ts`):
   ```ts
   import { httpEmailProvider } from "your-email-provider";
   // ottaDescriptors: the otta descriptors your config already lists
   emdash({ plugins: [...ottaDescriptors, httpEmailProvider()] });
   ```
2. In the EmDash admin, open the plugin under **Extensions** and fill in its settings. Plugins
   from the config are active by default.
3. Choose it under **Settings → Email**. If it is the only active provider, EmDash selects it
   automatically. In `astro dev` EmDash's built-in console provider is active too, so select
   yours explicitly. Until a provider is selected, order emails wait up to 72 hours and are
   then skipped, not sent, so a late setup does not mail stale receipts. Sign-in links are not
   sent at all; the buyer asks for a new one.
4. Check otta's **Settings → Payments & email**. Its email line has three states:
   - **"email set"**: "sent via EmDash's email provider". An email has gone through it.
   - **"email TBC"**: "provider not confirmed". Nothing has been sent through it since setup
     or since the host last said it has no provider. A sandboxed host looks like this even
     with no provider, so place a test order or request a sign-in link to confirm it. A
     selected provider that fails also looks like this, and each try spends one of an order
     email's five attempts.
   - **"no email"**: "no EmDash email provider". Order emails wait up to 72 h, then are
     skipped.

   Under it, **"last send failed"** shows when the provider last failed an order email and
   why, in a few words with no recipient address. It shows while no send has gone through
   since, under "email set" or "email TBC". A provider that worked once and then fails (a
   daily quota, a sender domain no longer active) shows it under "email set". A failed sign-in
   email is not shown: it spends no order-email attempt. A timeout shows as "timed out (may
   have been delivered)". A sender that has already recorded a delivery within one cron tick
   or request does not clear another sender's later failure, so after a failure the line
   clears at the next delivery by a new sender (the next tick or request that sends), normally
   within a minute while mail flows. The line clearing does **not** mean the emails that
   failed were sent: an email parked `failed` after its five attempts stays parked, and there
   is no re-queue action yet (a follow-up). The recipient's address is always hidden. Its part
   before the `@` is hidden too, unless it is under three characters or a plain word of three
   to five ASCII letters (`info`, `user`):
   - when the reason names the recipient anywhere (the address itself, or its domain or a
     parent of it with two or more labels such as `example.com`, in any case, as a domain of
     its own: `box.com` does not name `x.com`), wherever it appears as a word. A parent
     domain on a country code (`co.uk`) names every recipient under it; that over-redaction
     is accepted;
   - otherwise, when it has a digit, a non-ASCII letter or one of `. _ + -`, wherever it
     appears as a whole token;
   - otherwise (six or more plain letters), as a whole token wherever it is used as a
     mailbox: next to an `@`; right after `<` or a quote, or right before `>`, a quote or
     `'s`; before a `:`; after a
     mailbox word (user, mailbox, recipient, rcpt, to, address, account); before a failure
     word (unknown, not found, does not exist, full, rejected, disabled, inactive, bounced);
     at the start of the reason or after an SMTP status such as `550 5.1.1`; or after `for`
     unless it ends the reason. So "account" in "daily quota exceeded for account" is kept. A
     domain spelled out in words ("gmail dot com") does not count as naming the recipient.

   Long codes in the reason (hex request ids, keys, numbers of 16+ digits) show as
   `[redacted]`; to ask the provider's support about one, quote the failure time instead.

   Email API keys that older otta builds stored are **not** deleted automatically; remove them
   by hand ([`DEPLOYMENT.md`](../DEPLOYMENT.md), "Leftover email and x402 keys").

## Test it

- **Run one package:** `pnpm exec tsc -b <folder>` (build mode, because the template references
  `packages/plugin`; `tsc -p` fails with TS6305), and `pnpm exec vitest run <folder>` from the
  repo root.
- **Your transport:** call `deliver(event, { kv, http })` with a stubbed `http.fetch`. Check the
  success case, a non-2xx response, and that the API key appears in no error. See
  [`examples/email-provider/test/provider.test.ts`](../examples/email-provider/test/provider.test.ts).
- **Code that sends through otta:** use the fake transport from `@urumi.ai/otta-plugin/testing`:
  ```ts
  import { recordingEmailProvider } from "@urumi.ai/otta-plugin/testing";
  const email = recordingEmailProvider();
  // As ctx.email: email.send(message). As an email:deliver handler: email.deliver(event), one argument.
  email.fail(new Error("outage")); // every send throws
  email.hang(); // sends never settle, so the caller's timeout fires
  email.succeed(); // back to normal
  // email.attempts: everything sent to it; email.sent: only what succeeded.
  // Like EmDash, it rejects an empty to, subject or text.
  ```
