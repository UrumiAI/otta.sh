# Deploying Otta

How to stand up a working Otta store from a fresh clone. Architecture background lives in
[`README.md`](./README.md); design decisions in [`adr/`](./adr/). This guide is
self-contained — section references like "§2" point inside this file.

---

## 0. What you are deploying

Otta is **one deployable and one database**: the storefront site (`sites/staging`) — an
EmDash CMS site with the Otta plugin registered trusted, running commerce **in-process**
inside the same Worker. There is no separate commerce service and no second database:
commerce truth lives in the host's per-plugin document store on the site's own D1 database,
alongside CMS content ([ADR-0018](./adr/0018-plugin-owns-commerce-truth-in-process.md),
[ADR-0019](./adr/0019-commerce-aggregates-are-one-document-each.md),
[ADR-0020](./adr/0020-one-deployable-plugin-owns-commerce-truth.md)).

The store itself is the package `@urumi.ai/otta-store` (`sites/store`): an Astro integration,
`otta()`, that brings the storefront, the admin wiring, the theme and the build guards
([ADR-0045](./adr/0045-the-store-ships-as-an-astro-integration-for-one-click-deploy.md)).
`sites/staging` is the reference site built from it: an `astro.config.ts` that calls
`otta({ template: 1 })`, a `wrangler.jsonc`, and the e2e suite. Two ways to stand up your own:

- **One-click** (§2.6): the store template repository, which the Deploy to Cloudflare button
  clones into your GitHub account. Updates arrive as a dependency bump.
- **By hand** (§2.1 to §2.5): this repository's `sites/staging`, deployed with Wrangler.

> **In active development — pre-1.0.** The core buy flow — catalog, cart, card checkout and cash on delivery —
> works today, but APIs, storage document shapes, settings and admin screens may still change
> between releases. This guide covers both the self-deploy path and the one-click template
> (§2.6), whose Deploy to Cloudflare button is live (all `@urumi.ai/otta-*` packages are on npm
> at `0.2.0`).

> **Status honesty.** The commerce layer is feature-complete: catalog, inventory, cart,
> checkout, orders, customers with magic-link auth, Stripe payments, cash on delivery, tax,
> shipping, discounts, entitlements, reporting, and settings (the magic-link email needs an
> EmDash email provider and a sign-in page URL, §3 Email). The reference **storefront** covers
> catalog, cart, **card checkout** and **cash on delivery**: `/checkout`, the Stripe pay page (`/checkout/pay`) and
> the order confirmation page (`/orders/<orderId>`) are built (ADR-0012), and so are the
> customer account pages (`/account/login`, `/account/verify`, `/account/orders`). Paid
> digital downloads are built too (issue #376): the merchant attaches a file to a digital
> product in the admin, and a buyer downloads it from the order page. Deploying today gives you a browsable
> catalog, carts with real inventory holds, magic-link customer accounts, digital downloads,
> a Stripe card purchase end-to-end once Stripe is configured (§3), and cash-on-delivery orders
> once it is turned on (§3, Cash on delivery).

## 1. Universal contracts

Three rules hold. Everything else in this guide is a consequence of them.

- **Deploy-then-claim, with a setup token.** A freshly deployed site is unclaimed, and
  only the holder of its **setup token** can run the setup wizard that creates the first
  admin ([ADR-0042](./adr/0042-setup-token-gates-the-first-admin-claim.md)). Until setup is
  finished, every `/_emdash/*` route answers 403 to anyone else; the storefront is not
  affected. The token is the `OTTA_SETUP_TOKEN` Worker secret if you set one, otherwise one
  the site generates on first use and writes, as a ready-to-open link, to the Worker's
  logs, which only your Cloudflare account can read (§2.2). The wizard's passkey step
  requires a WebAuthn **secure context**: HTTPS, or `localhost`.
- **Seed reality.** The site's first request runs the CMS migrations and applies the seed's
  **schema, settings, and menus only**. Sample content (the 3 demo products) is applied
  **only** when the setup wizard is completed with "include sample content" checked. An
  empty `/products` page right after first boot is **healthy, not a failed boot**.
- **Secrets model.** There is one deployable, so there is one place secrets can live — and
  two stores inside it (§3). Three are **Worker secrets** (`wrangler secret put`):
  `EMDASH_ENCRYPTION_KEY`, `OTTA_WH_TOKEN` and the optional `OTTA_SETUP_TOKEN`. Every payment **credential** is
  provisioned by the operator in the admin console's **Store settings** page (General tab) and held in
  **write-only plugin `kv`** under `settings:*` — persisted only on a non-empty submit,
  never rendered back into a block, read through a fail-closed reader. The Stripe secret
  key, the Stripe webhook signing secret and the webhook edge token are **encrypted at
  rest** with `EMDASH_ENCRYPTION_KEY` (ADR-0037). Nothing
  secret-shaped ever goes in a tracked `wrangler.jsonc` (pinned by the site's config tests,
  which reject any `vars` key matching `/SECRET|KEY|TOKEN|PASSWORD/i`).

## 2. Cloudflare Workers (free tier)

The site as a Worker, with commerce running in-process inside it. This shape is
deploy-verified and is what `sites/staging` is built for.

### 2.0 Cost preconditions

The free-tier claim rests on two deliberate choices — undo either of them and you are on a
paid plan:

- **The plugin runs trusted in-process** — no `worker_loaders` binding. Worker Loaders (the
  plugin-sandbox runner) are the cost pivot that flips the account onto Workers Paid. See
  [ADR-0006](./adr/0006-trusted-in-process-deployment.md) for why this is allowed and what
  stays forbidden.
- **No Cloudflare Stream, and no paid image resizing.** Media lives in R2. The config does not
  set `imageService: "cloudflare"` (Cloudflare's paid URL-based resizing). It keeps the
  `@astrojs/cloudflare` default, which binds the **Images** binding `IMAGES` and transforms
  through it; the adapter adds that binding to the generated deploy config even though
  `wrangler.jsonc` does not name it (the one-click template names it, so it is visible). The
  Images binding has a monthly free allowance of transformations; whether a store on Workers
  Free keeps working past it is not yet verified on a real account. The playground build uses
  `imageService: "passthrough"` and has no binding.

The site's single `* * * * *` cron touches only D1, within free limits (on EmDash 1.5.x, once the
plugin's storage indexes are in sync: §5, "EmDash's index sync cannot finish on Workers Free") — the commerce sweep
budgets itself to fit Workers Free's 50 D1 queries per invocation by default. On Workers Paid,
switch Store settings → General → Checkout & holds → "Background work per minute" to the Paid preset, or
expired holds and queued emails drain at the Free pace (§5).

### 2.1 The site Worker

1. **Create the content resources** (from `sites/staging`):

   ```bash
   wrangler whoami                                # confirm the right account
   wrangler d1 create YOUR-D1-DATABASE-NAME       # prints the database_id to paste in
   wrangler r2 bucket create your-media-bucket
   wrangler r2 bucket create your-downloads-bucket  # PRIVATE: paid digital downloads
   ```

   > **Never make the downloads bucket public.** It holds the files buyers pay for. The
   > site Worker is its only reader, through the `DOWNLOADS` binding, and it re-checks the
   > buyer's entitlement on every download (issue #376). So:
   > - **never enable its Public Development URL** (r2.dev): in the dashboard, the bucket's
   >   Settings → "Public Development URL"; on the command line,
   >   `wrangler r2 bucket dev-url enable`;
   > - **never connect a custom domain** to it: the bucket's Settings → "Custom Domains", or
   >   `wrangler r2 bucket domain add`;
   > - **never use the media bucket for it.** EmDash serves every key in the media bucket
   >   publicly at `/_emdash/api/media/file/<key>`, so a paid file there is readable by
   >   anyone who learns its key, including a buyer whose purchase was refunded. The build
   >   fails if `DOWNLOADS` and `MEDIA` name the same bucket, and the site refuses media keys
   >   under `dl/`, but neither can see a bucket's public-access settings.
   >
   > Check with `wrangler r2 bucket dev-url get your-downloads-bucket` (it should say
   > disabled) and `wrangler r2 bucket domain list your-downloads-bucket` (it should list
   > none). An existing deployment that leaves `DOWNLOADS` out of its config still builds:
   > downloads are then off, the order pages show no Download link, and the download URL
   > answers 404.
   >
   > **Attaching a file.** The merchant uploads it in the product editor: a Digital product's
   > **Download file** card sends the file to the site's `POST /otta-admin/downloads/<productId>`
   > (store admins only — the `plugins:manage` role), which stores it in this bucket under a
   > fresh `dl/<productId>/<id>` key and hands the card a descriptor that it saves on the
   > product ([ADR-0029](./adr/0029-console-uploads-download-files-to-a-site-endpoint.md)).
   > Files can be at most **100 MB** (Cloudflare's request limit on the Free and Pro plans).
   > Without the binding, an upload is refused with a sentence saying downloads are not set
   > up on this store (the card shows it once the merchant tries). Saving the file checks that
   > its object is in this bucket at the uploaded size, and refuses it otherwise. The reference
   > site's middleware makes this check, on whatever HTTP method the save arrives with, so on this
   > site a save cannot point buyers at a missing file. A different site hosting the plugin needs
   > the same check: the plugin cannot see the bucket.
   >
   > **Refunds the order's state doesn't show yet keep the download open.** A buyer loses access
   > when the order is refunded or cancelled in Otta. Money returned in a way the order does not
   > show yet does not close access by itself:
   > - **A refund made in the Stripe dashboard:** start the same refund in Money → Refunds
   >   (Otta checks with Stripe, issues nothing and flags the order), then use **Mark refunded**.
   > - **A chargeback or dispute:** Otta does not act on disputes, and Mark refunded is refused
   >   while the payment shows as captured. Close access by hand: the order's Fulfilment tab →
   >   Downloads → **Revoke download access** (offered on a paid order only). It moves no money,
   >   changes no order state and can't be undone; History records who did it, and the order
   >   then shows "Download access was revoked".
   > - **A cancellation whose refund timed out** ("refund status unknown"): the order stays
   >   uncancelled until you confirm that refund in Money → Refunds, which finishes the
   >   cancellation and closes access.
   >
   > A partial refund keeps access by design.
   >
   > **A file is replaced, never removed.** Past buyers keep access, so a product with a
   > download file stays Digital: the editor disables the Physical choice and says why.
   >
   > **Unused files are cleared after a week.** Replacing a file uploads a new object and points
   > the product at it; every buyer's link serves the new file from then on. The old object
   > stays for now, and so does an upload whose save never happened (a closed tab). Once an
   > hour the site's cron deletes such objects (at most 100 a run) once they are over a week old
   > and the product's current file is too, so no download in progress loses its file. It never
   > deletes the file a product names, a key the upload endpoint did not mint, or anything
   > under a product the store cannot find; it reads each product through the plugin and stops
   > for the hour if that read fails. So that a file it may delete can never be attached,
   > saving an upload more than six days old is refused: upload the file again. Each object's
   > metadata records the product, the original filename and who uploaded it. Files of a
   > product the store no longer has are never reclaimed by the sweep; remove those by hand
   > (`wrangler r2 object delete your-downloads-bucket/<key> --remote`).

2. **Fill in the local config.** Copy `sites/staging/wrangler.jsonc` (also a template) to
   `wrangler.local.jsonc` (gitignored) and set your Worker `name` (over `my-otta-store`),
   D1 `database_name`/`database_id`, and the two R2 `bucket_name`s (`MEDIA` and
   `DOWNLOADS`, which must differ). Do not add the
   `global_fetch_strictly_public` compatibility flag: D1 sessions are on, and the flag
   hangs them — §2.4 explains both.

3. **Set the site's one secret** (the only secret first boot needs):

   ```bash
   npx emdash secrets generate
   wrangler secret put EMDASH_ENCRYPTION_KEY --config wrangler.local.jsonc   # paste; back it up
   ```

   Optionally, also choose the **setup token** yourself (§2.2). Skip this and the site
   generates one and logs its link instead:

   ```bash
   openssl rand -hex 32    # keep it: it is the key to the setup wizard until you finish it
   wrangler secret put OTTA_SETUP_TOKEN --config wrangler.local.jsonc
   ```

   It must be at least 32 characters of `A-Z a-z 0-9 - _`, and random (`openssl rand -hex
   32` is). A weak value is **refused, not ignored**: setup stays locked and the Worker
   logs say why, until you replace or delete the secret.

   The site's "never `--config`" rule (step 5) applies to **deploy only** — deploy must
   follow the build's `.wrangler/deploy` redirect. `wrangler secret put` never reads that
   redirect: without `--config` it defaults to the tracked template and targets a Worker
   named `my-otta-store` — a phantom; your real Worker would then first-boot without its
   only required secret.

4. **Build the site.** The Cloudflare adapter reads `wrangler.local.jsonc` at **build**
   time (`astro.config.ts` passes it as `configPath`), so the build, not the deploy, is
   where your Worker name, D1, and R2 config becomes real. Commerce runs in-process, so
   there is no service URL to bake in, and no egress URL either (§4):

   ```bash
   pnpm --filter @urumi.ai/otta-site-staging build
   ```

   The build does not type-check. If you changed code, run `pnpm typecheck` first.

5. **Deploy plain — never `--config` here** (from `sites/staging`):

   ```bash
   wrangler deploy
   ```

   This follows the `.wrangler/deploy` redirect to the adapter-generated dist config, which
   already carries your `wrangler.local.jsonc` values from step 4's build. **Deploy does not
   rebuild** — step 4 owns the build, so your Worker name, D1, and R2 bindings are never
   silently the tracked template's placeholders.

### 2.2 First boot and claim

1. **Hit the site once** — `https://<your-worker>.<your-subdomain>.workers.dev/`. The first
   request runs the CMS migrations and applies the seed's schema/settings/menus (one-time
   latency is expected). Per §1, `/products` is empty at this point — that is healthy.
2. **Claim it with the setup link.** Open `/_emdash/admin`: without the token you get a
   "This store hasn't been set up yet" page (so does everyone else; it never says whether a
   token exists). The link to open instead is

   ```text
   https://<your-site>/_emdash/admin/setup?setup_token=<token>
   ```

   - **You set `OTTA_SETUP_TOKEN`** (§2.1 step 3): the token is its value.
   - **You did not:** the site generated one on that first `/_emdash` request and logged
     the whole link once. In the Cloudflare dashboard, open **Workers & Pages** → your
     Worker → **Logs** (Workers Logs; `observability` is on in `wrangler.jsonc`) and search
     for `[otta-setup]`, or run `wrangler tail` before you open `/_emdash/admin`. Logs are
     kept for a few days only; the token itself stays in D1 until you use it, and the
     account owner can read it there at any time:

     ```bash
     wrangler d1 execute YOUR-D1-DATABASE-NAME --remote --config wrangler.local.jsonc \
       --command "SELECT value FROM options WHERE name = 'otta:setup_token'"
     ```

     (the value is JSON: drop the quotes). Setting `OTTA_SETUP_TOKEN` later replaces it.

   > **If your account exports Worker logs** (a Logpush job or a tail Worker), the generated
   > link goes wherever those logs go. Set `OTTA_SETUP_TOKEN` before the first visit
   > (§2.1 step 3): with the secret, nothing is logged. The link is always written for
   > `https://`, and a link opened over plain `http://` is moved to `https://` before the
   > token is checked.

   The link sets a one-hour, `HttpOnly`, `SameSite=Strict` cookie scoped to `/_emdash/`,
   takes the token out of the address bar and opens the wizard. Complete it **with "include
   sample content" enabled** (that is what applies the 3 sample products; skip it and you
   simply start with an empty catalog). The link keeps working until setup is finished, so
   you can open it again from another browser or after the cookie expires. Once the first
   admin exists the gate switches itself off and the token is never asked for again; from
   then on the admin signs in with the passkey made in the wizard. workers.dev is HTTPS, so
   the passkey step's secure-context requirement (§1) is already met.

   Since EmDash 1.5.0 a store set up through the wizard starts in **staging**: the admin shows
   a **Staging** badge until you select **Go live** in **Settings** → **General** → **Site
   Status**. Otta's storefront pages do not carry staging's `noindex` tag, so this changes
   only the badge, but select **Go live** once the store is ready.
3. **Smoke:** `/products` renders the sample catalog (or the friendly empty state); create
   and publish a product in the admin and watch `wrangler tail` log the sync upsert; price
   it in that product's **Pricing & stock** cards (the CMS holds no commercial data);
   add-to-cart sets the `otta_cart` cookie and creates a hold. The three sample products
   are content-only until you price them — the seed fires no content hooks, so a sample
   product's Pricing & stock card says "Product not found" until it has a commerce row.
   Publishing the product from the admin ("Publish changes" after any small edit) creates the
   row at once. The every-minute sweep's `product-reconcile` leg also creates it, but it walks
   the catalogue once per pass interval (24 hours, or 6 with the Paid background-work preset), so that can take
   up to a day. Then either price them in each product's Pricing & stock cards or run `sites/store/scripts/seed-demo-commerce.ts`
   against the SITE. It drives the site's own admin API — the route the Pricing & stock
   cards use — so it needs only the site URL and a token that can read the CMS
   and call that route:

   ```bash
   SITE_URL=https://<your-site-worker>.workers.dev \
   EMDASH_TOKEN=<an admin API token> \
     pnpm dlx tsx@4 sites/store/scripts/seed-demo-commerce.ts
   ```

   The script is safe to re-run: it reads each product first and skips any that already
   has a SKU, so it never overwrites a price set in the Pricing & stock cards.

   **A store created before 2026-10-01** has no `pricing` field on its products collection, and
   the Pricing & stock cards draw on that field. Add it once with the script below — **not** in
   Admin › Content Types, which in EmDash 1.0.1 cannot attach the cards to a field: a JSON field
   added there shows EmDash's raw JSON box instead, where commerce data must never be typed.
   The script places the field after Images, re-binds a hand-made one, and is safe to re-run:

   ```bash
   SITE_URL=https://<your-site-worker>.workers.dev \
   EMDASH_TOKEN=<an admin API token> \
     pnpm dlx tsx@4 sites/store/scripts/add-pricing-field.ts
   ```

   The field holds no data; new stores get it from the seed. If a product editor ever shows a
   raw JSON box labelled "Pricing & stock" instead of the cards, the console's admin module did
   not load (or the field lost its widget): leave the box empty and re-run the script.
4. **`wrangler tail`** (from `sites/staging`) — first boot should be clean: migrations +
   schema seed, no errors.

### 2.3 Failed-first-boot recovery

**Only for an actual failed boot** — errors in `wrangler tail` (migration failures, partial
schema seed). An empty `/products` catalog is NOT a failed boot (§2.2 step 1); never reset a
healthy database. Try these first, in order (EmDash 1.3.1, ADR-0045 "A failed first boot"):

- **A seed that failed or was cut off retries itself.** The next request applies what is
  missing (`onConflict: "skip"`) and marks the seed complete last. Load the site again.
- **"Database initialization is backing off after a recent migration failure"** clears by
  itself: EmDash waits 30 seconds, then retries. Migrations already applied are skipped.
- **"The migration lock has been held since …"** does NOT clear by itself: the Worker was
  stopped in the middle of a migration (for example by the Workers Free CPU limit) and left
  EmDash's lock row behind. Release it as EmDash's own message links to
  (docs.emdashcms.com, "release a stuck migration lock"), for example in the D1 console of the
  Cloudflare dashboard, then load the site again.

Only when a migration half-applied a step that cannot run twice (the retry keeps failing on
the same migration) is the database beyond repair. Then start a new one:

1. `wrangler d1 delete YOUR-D1-DATABASE-NAME` and `wrangler d1 create YOUR-D1-DATABASE-NAME`.
2. Update `database_id` in your `wrangler.local.jsonc` with the new id.
3. **Rebuild** (the wrangler config is read at build time — §2.1 step 4), redeploy, then
   claim the admin again (§2.1 step 5 → §2.2). The new database has no generated token, so
   without `OTTA_SETUP_TOKEN` a new link is logged.

### 2.4 D1 sessions (`"primary-first"`) and `global_fetch_strictly_public`

> The site's `wrangler.jsonc` does **not** carry the `global_fetch_strictly_public`
> compatibility flag (issue #375). One consequence of running without it: a fetch to a
> hostname on the site's **own zone** is routed to that zone's origin, not back through
> Cloudflare, so never add an egress host on the site's own zone.
>
> D1 `session` in `sites/store/src/emdash-options.ts` is **`"primary-first"`**: every
> request EmDash has not authenticated — every shopper — and every write and cron run starts
> on the primary, so a shopper's redirect after a write (placing an order, signing in,
> resuming a payment) always reads what it just wrote, even with read replicas on. It is
> **not** `"auto"`: that mode gives read-your-writes (a bookmark cookie) only to requests
> EmDash authenticates and starts every other request on any replica, so a lagging replica
> would show a just-placed order as not found or bounce a just-signed-in buyer to the login
> page. `"auto"` needs a shopper-side bookmark first. EmDash-authenticated requests resume
> from their `__em_d1_bookmark` cookie. That cookie is never set on an **anonymous**
> storefront response, so shopper pages stay cacheable as before; an admin browsing the
> storefront while signed in does get one, which is harmless. Read replication itself is switched on separately, on the D1 database
> (dashboard or REST API); until it is, every query goes to the primary anyway.
>
> **Before you switch read replication on, check it on a replicated staging D1 (issue #490).**
> `pnpm test:d1` (`session-storage.d1.spec.ts`) proves the storage paths run over a D1
> session handle, but not replica lag: miniflare has no replicas, so it cannot return a
> stale read. Staging has to show that, and each step below has to be able to fail:
>
> 1. Enable read replication on the staging D1 only. Run the staging Worker from a region
>    away from the primary, and confirm in `wrangler tail` that storefront GETs report
>    `served_by_primary: false`. If every query still says `true`, no replica is serving and
>    the steps below prove nothing.
> 2. Shopper requests start on the primary (`primary-first`; shoppers carry no bookmark).
>    Repeat each flow 20 times; any one failure fails the check:
>    - place an order, then load `/checkout/pay`: it must find the order (a 404 fails);
>    - sign in, then load `/account/orders`: it must stay signed in (a bounce to `/login`
>      fails).
> 3. Signed-in EmDash requests resume from the `__em_d1_bookmark` cookie. Repeat 20 times:
>    - change a product's price in the admin, then reload: the new price must show;
>    - let a Stripe test webhook mark an order paid, then load the admin order list: the
>      order must show as paid on the first load.
>
> To roll back, disable read replication on the D1 (dashboard or REST API). Every query
> then goes to the primary again; there is nothing to migrate.
>
> **The old pairing invariant is moot, but its rule stands:** the flag blocks the request the
> D1 Sessions API makes to route queries (emdash issue #1273). With EmDash 1.0.1 the symptom
> is a **~5 s stall on the first session query of every new isolate**; EmDash's hang guard
> then turns sessions off for that isolate, silently, and a **write caught in flight**
> (placing an order, a cart change, the Stripe webhook settle) **may be rejected** with a
> 500 rather than re-run. Nothing fails at deploy time. So the flag must never come back
> while a session mode is set. Pinned by `sites/staging/test/wrangler-config.test.ts` (flag
> absent, template hygiene) and `sites/staging/test/site-config.test.ts` (`"primary-first"`;
> never flag + session together, `sites/store/src/lib/wrangler-pairing.ts`).
>
> **Your own `wrangler.local.jsonc` is not checked.** If you made it by copying the template
> before issue #375 (§2.1 step 2), it may still list the flag: delete
> `"global_fetch_strictly_public"` from its `compatibility_flags`, leaving `["nodejs_compat"]`.
> (A build-time guard used to refuse that file; it was removed in issue #455.)
>
> A **custom domain** on the site (issue #32) is what unlocks zone-level WAF rules.

### 2.5 Per-IP rate limits (anonymous writes and sign-in)

The storefront's writes are anonymous by design: anyone can create a cart, change it, place an
order, or ask for a sign-in link. The site limits them per client IP with two Cloudflare
[Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
bindings, checked in its middleware (`sites/store/src/lib/rate-limit.ts`, issues #91 and #29).
**Set this up before you open customer sign-in to real customers:**
[ADR-0004](./adr/0004-customer-auth-mechanism.md) makes per-IP limiting on the sign-in request a
prerequisite, because the per-address throttle can be used to lock a customer out.

Add the bindings to your `wrangler.local.jsonc` (the tracked template carries them commented
out), then build and deploy as in §2.1:

```jsonc
"ratelimits": [
	{ "name": "RATE_LIMIT_AUTH", "namespace_id": "1001", "simple": { "limit": 10, "period": 60 } },
	{ "name": "RATE_LIMIT_WRITES", "namespace_id": "1002", "simple": { "limit": 60, "period": 60 } },
],
```

Each `namespace_id` is a string holding a positive integer, unique within your Cloudflare
account. Two Workers that share one share its counters. `period` must be `10` or `60` seconds.
The site sends that period as `Retry-After` from its own table (`RETRY_AFTER_SECONDS` in
`sites/store/src/lib/rate-limit.ts`), so a changed `period` needs that constant changed too;
a changed `limit` needs nothing. Check Cloudflare's current plan availability for the binding
before relying on it.

| Binding | Limit | Routes (POST on the site, plus GET on `/checkout/resume`; any method but OPTIONS on the plugin mount) |
|---|---|---|
| `RATE_LIMIT_AUTH` | 10 / min | `/account/login/request`, `/account/verify/confirm`, `/checkout/resume`; plugin `storefront/account/login/request`, `storefront/account/login/verify`, `storefront/order/resume` |
| `RATE_LIMIT_WRITES` | 60 / min | `/cart/add`, `/cart/update`, `/cart/remove`, `/cart/switch-currency`, `/checkout/place`, `/checkout/new-cart`; plugin `storefront/cart/create`, `storefront/cart/lines/{add,update,remove}`, `storefront/checkout/place`, `storefront/order/abandon` |

The plugin routes are at `/_emdash/api/plugins/otta/<route>`. They are counted on GET too,
because EmDash's plugin dispatcher runs a route for a GET as well, taking its input from the
query string. `/checkout/resume` counts on GET as well, because its GET (the order page's
"Complete payment" link) runs the same resume step.

The key is the route class plus `CF-Connecting-IP`. An IPv6 client is keyed by its /64, and an
IPv6 spelling of an IPv4 address (`::ffff:a.b.c.d`, `::a.b.c.d`, NAT64 `64:ff9b::a.b.c.d`) by
that IPv4 address. If the zone uses **Pseudo IPv4: Overwrite headers**, `CF-Connecting-IP`
holds a 240.0.0.0/4 stand-in for an IPv6 client; the site then keys on `CF-Connecting-IPv6`
instead (and reads that header only then, so a client cannot choose its own key).

Over the limit, the request is answered **429** with `Retry-After: 60`: EmDash's JSON error
envelope (`{"success":false,"error":{"code":"RATE_LIMITED",…}}`) on the plugin mount, and a
short HTML page with a "Go back" link on the site's form endpoints. The site's own pages call
the plugin in-process, not over HTTP, so a shopper's add-to-cart counts once.

**Check it works.** In a scratch copy of your config, set `RATE_LIMIT_WRITES`'s `limit` to `1`,
run `wrangler dev`, and POST to `/cart/add` twice within a minute (for example
`curl -si -X POST -d sku=x http://localhost:8787/cart/add` twice): the second answer is
`429 Too Many Requests` with `Retry-After: 60`. Without the binding both pass, and the log shows
`rate limiting is OFF for writes routes`. Put the real limit back before you deploy.

**Without the bindings the site fails open:** every request passes, and the Worker logs
`rate limiting is OFF for <class> routes` once per isolate. It also passes when a request has
no `CF-Connecting-IP`, or when the binding call fails (logged at most once every five minutes,
so an ongoing failure stays visible). Cloudflare counts per location and only
approximately, so treat the numbers as a ceiling on abuse, not an exact quota.

**What the per-IP key does and does not cover:**

- **IPv6 allocations are often larger than a /64.** Many ISPs hand a subscriber a /56 or a
  /48, which holds 256 or 65,536 /64s. A client with such a block can rotate through /64 keys.
  6to4 addresses (`2002::/16`) are the same: each embeds an IPv4 address and carries a whole
  /48 behind it. The limit still raises the cost of a flood, but treat it as a speed bump
  against a determined attacker with IPv6, not a wall. A WAF rule (below) or Cloudflare's bot
  products are the next layer.
- **Many customers can share one address.** Mobile carriers' CGNAT, offices, schools and
  public Wi-Fi put many people behind one IPv4 address. They then share one budget, and the
  auth class is the tight one: ten sign-in requests a minute across the whole network. If real
  customers report "Too many requests" on sign-in, raise `RATE_LIMIT_AUTH`'s `limit` in
  `wrangler.local.jsonc` (for example to 30) and rebuild and deploy (§2.1 steps 4 and 5). Raise
  `RATE_LIMIT_WRITES` the same way if busy shared networks hit the cart limit. The code needs no
  change: the binding enforces the number, and the site only reads `Retry-After` from its own
  table.

**Deliberately not limited.** These public routes are left out on purpose:

- **Reads** (plugin `storefront/product`, `storefront/list`, `storefront/cart/read`,
  `storefront/checkout/summary`, `storefront/order`, `storefront/payment-config`,
  `storefront/shopper-state`, and the site's GET pages). They create nothing and send no mail.
  Flooding them costs the attacker as much as the store, and a limit there would throttle
  crawlers and every page view behind a shared address. Cloudflare's own DDoS protection covers
  volume.
- **Session-holder routes** (plugin `storefront/account/orders`, `account/order`,
  `account/addresses`, `account/me`, `account/logout`, and the site's `/account/logout`). They
  answer only for a valid session token, so there is nothing to guess beyond the token itself.
- **`entitlements/download`** and the site's download endpoint. Each download re-checks the
  buyer's entitlement, and a buyer may fetch a file several times.
- **The Stripe webhook** (`/webhooks/stripe` and plugin `webhooks/stripe/settle`). Stripe's
  signature authenticates it, and refusing a genuine delivery would leave a paid order
  unsettled.
- **The admin and `/otta-admin/*`.** EmDash's own authentication guards them.

**Optional: a WAF rule as well.** With a custom domain on a zone you control (issue #32), a
Cloudflare WAF rate-limiting rule stops a flood before it runs the Worker at all, which the
binding cannot (a refused request is still a Worker invocation). For example, Security → WAF →
Rate limiting rules: match `http.request.uri.path in {"/account/login/request"
"/account/login/request/"} or starts_with(http.request.uri.path,
"/_emdash/api/plugins/otta/storefront/account/login/request")`. The expression has no method
condition: Cloudflare allows only the path on **Free** (path, URI, query and host on **Pro**),
and the plugin route answers GET too. This is a **partial first layer**, not the coverage the
bindings give: it names only the sign-in request. Free allows 1 rate-limiting rule and Pro 2, so
to cover more of the `auth` and `writes` routes at the edge, add them to the same expression. The
edge matches the raw path while the site decodes it and collapses repeated slashes, so an encoded
or `//` variant can get past the WAF; the bindings still catch it, and they stay the complete
limit. Count by IP, 10 requests per minute, action Block. Check your plan first: on the **Free**
plan, rate-limiting rules allow only a 10-second counting period (and few rules), so the
equivalent there is about 2 requests per 10 seconds. Longer periods and more counting options
need a paid plan. Keep the bindings too: they are versioned
with the code and cover every route listed above.

### 2.6 One-click: the store template and the Deploy to Cloudflare button

> **Status.** Live. The template is public at
> [UrumiAI/otta-store-template](https://github.com/UrumiAI/otta-store-template) and installs
> `0.2.0` from npm. A real button run on Workers Free (deploy, storefront, claim through the
> `[otta-setup]` log link and a passkey) passed on 2026-11-10. What is still unconfirmed is
> listed under "Not yet confirmed" below.

The template is a small repository: `astro.config.mjs` (the adapter plus
`otta({ template: 1 })`), `wrangler.jsonc`, `.dev.vars.example`, `src/worker.ts` and
`src/live.config.ts` (a few lines each), `package.json` with exact pins, its
`package-lock.json`, `scripts/deploy.mjs` (and its `scripts/deploy.test.mjs`), `.github/dependabot.yml`, `README.md`, `LICENSE`, `.gitignore`,
`.node-version` and `tsconfig.json`. No store code: that is the `@urumi.ai/otta-store`
dependency.

**What the button does.** It clones the template into your GitHub account (a copy, not a
fork), creates the D1 database (`DB`), the two R2 buckets (`MEDIA`, and the private
`DOWNLOADS`) and the KV namespace (`SESSION`) the template's `wrangler.jsonc` declares, asks
for the one secret (`EMDASH_ENCRYPTION_KEY`, from `.dev.vars.example`), and connects Workers
Builds, which runs `npm run build` (`astro build`) and `npm run deploy` on every push to your
production branch. `npm run deploy` runs `scripts/deploy.mjs`: it applies any pending database
migrations from the build (90 on a new store at EmDash `1.3.1`, 96 at `1.5.0`), checks that none is pending and the database has none this build does not know, then runs
`wrangler deploy`, so a new store is never live on an unmigrated database. The Worker is not
left to migrate itself on its first boot: on Workers Free that was cut off after 34 of 90
migrations and left the migration lock held (503 on every request). Do not deploy a new store
from the template with plain `wrangler deploy`. The template also turns on `IMAGES`, both rate limits
(`RATE_LIMIT_AUTH`, `RATE_LIMIT_WRITES`, so cash on delivery can be offered, ADR-0044), the
every-minute cron and Workers Logs. `send_email` stays commented out (ADR-0043).

**Before you click:** R2 needs a payment method on the account (its free allowance still
applies). Email Sending needs Workers Paid; leave it off until then.

**Claiming the store.** The button does not ask for `OTTA_SETUP_TOKEN`. Either:

- open the Worker's **Logs** in the dashboard right after the first deploy, visit
  `/_emdash/admin` once, and search the logs for `[otta-setup]`: the line holds the setup link
  (§2.2); or
- before anyone visits the site, add `OTTA_SETUP_TOKEN` as a secret (Worker → Settings →
  Variables and Secrets; at least 32 random characters of `A-Z a-z 0-9 - _`), and open
  `/_emdash/admin/setup?setup_token=<it>`. Nothing is logged then.

Finish the setup wizard with **Sample content** for the three demo products (unpriced until
you price them, §2.2 step 3). Enter Stripe keys, or turn on cash on delivery, in the admin's
Store settings afterwards.

> **Turn off non-production branch builds.** Workers Builds also builds other branches, such
> as Dependabot's, and uploads each as a preview version. A preview version shares your
> production D1 database, and the first request to its preview URL runs that release's
> **forward-only migrations against your live data**. The template's `wrangler.jsonc` sets
> `"preview_urls": false`, so those versions get no URL; as a second safeguard, turn the builds
> off too. In the dashboard: your Worker → Settings → Builds → **Branch control** → turn off
> builds for non-production branches. Review an update by reading its release notes, not by
> opening a preview.

**Updates.** `.github/dependabot.yml` opens one pull request a week for Otta's packages
(`@urumi.ai/*`), and its own for Wrangler. Merging it deploys the new version. It never
touches EmDash, Astro or React: `@urumi.ai/otta-store` declares them as **peer dependencies**
(EmDash and `@emdash-cms/cloudflare` exactly, the others to the tested minor), so a site has one
copy of each, and npm refuses (`ERESOLVE`) to install a combination that would need a second.
If the build fails, nothing is deployed and the store keeps running the last version that
built. Three kinds of release need the merchant:

- **One that moves those pins** never arrives as a working pull request: Dependabot holds the
  update back, or its build stops at `npm install` with `ERESOLVE`, before `otta()` runs. It is
  announced in the release notes; the merchant follows [`UPGRADING.md`](./UPGRADING.md) and
  bumps the pins by hand.
- **One that changes the template's other files** (a binding, a file) raises the **template
  contract**: its build fails with `@urumi.ai/otta-store <version> needs template contract
  <n> …`, naming the section of [`UPGRADING.md`](./UPGRADING.md) that says what to change. Make
  the change, set `otta({ template: <n> })`, and push. The contract message covers these
  template-file changes only.
- **One that changes how stock is written** needs a coordinated cutover: the store closes before
  the update deploys. Its pull request builds like any other, so **do not merge it first**; the
  release notes say when a release is one of these, and
  [`UPGRADING.md`](./UPGRADING.md#releases-that-change-how-stock-is-written) has the steps.

**Build settings.** `OTTA_EMAIL_FROM`, `OTTA_EMAIL_FROM_NAME` and `OTTA_EXTRA_ALLOWED_HOSTS` keep
their meaning (§3, §4). In the template, set them as options in `astro.config.mjs`
(`emailFrom`, `emailFromName`, `extraAllowedHosts`) or as **build variables** in Workers Builds
(Settings → Builds → Variables), never as Worker secrets. The build guards run on the
template too: the downloads bucket must not be the media bucket, and a sender needs the `EMAIL`
binding.

**Not yet confirmed:** how the button's secret prompt treats an empty value (the admin then
refuses to save payment keys), and whether Workers Builds provides `CLOUDFLARE_ACCOUNT_ID` to the deploy
script (it reads `account_id` in `wrangler.jsonc`, then that variable, then the only account the
API token can see; the first lines of the build log say whether it was present). If the build
stops because it cannot find the account id, add `CLOUDFLARE_ACCOUNT_ID` as a build variable. If the build's token cannot change D1, the deploy
stops and says to add **Account → D1 → Edit** to it. The template's README lists the failure
messages and recovery steps.

## 3. Secrets & tokens checklist

Three of these are **Worker secrets** on the site (`wrangler secret put`); the rest are
**plugin credentials** the operator types into the admin console's **Store settings** page (General tab), which
persists them to write-only plugin `kv` under `settings:*`. On Workers, **every `wrangler
secret put` below** needs `--config wrangler.local.jsonc`: without it, wrangler defaults to
the tracked template and uploads the secret to the placeholder-named Worker, not yours. In
order of appearance in a deployment's life:

| Secret | Where it lives | Required? | When to set |
|---|---|---|---|
| `EMDASH_ENCRYPTION_KEY` | Worker secret | yes | before the site's first boot |
| `OTTA_SETUP_TOKEN` | Worker secret | optional (without it the site generates the setup token and logs its link, §2.2) | before the first visit to `/_emdash/admin`; unused once setup is finished |
| `OTTA_WH_TOKEN` | Worker secret **+** admin Settings (same value, both halves) | optional outer gate on the settle routes | with the Stripe webhook secret |
| Stripe webhook signing secret | admin Settings (`settings:stripeWebhookSecret`) | for Stripe payments — **together with the secret key** (see below) | before enabling Stripe |
| Stripe secret key | admin Settings (`settings:stripeSecretKey`) | for Stripe payments — **together with the webhook secret** (see below) | before enabling Stripe |
| Email sender (`OTTA_EMAIL_FROM`; SPF, DKIM at Cloudflare) | a **build variable**, not a secret, plus the `send_email` binding `EMAIL` in your wrangler config (the build refuses a sender without it), an active Cloudflare Email Sending domain and Workers Paid; set it LAST (§3 Email); or another EmDash email provider plugin | optional | when wiring real email |

> **Never put a secret in the build environment.** Set every secret only as a Worker secret
> (`wrangler secret put`) or in admin Settings. Do not export it in the shell or CI job that
> runs `pnpm build`, and keep it out of `sites/staging/.env`. Astro reads the build's whole
> environment, `.env` files included. It writes the value of any variable whose **name**
> appears in a server module that uses `import.meta.env`, or that a module reads as
> `import.meta.env.KEY`, into the worker bundle in plain text (issue #584). emdash's OAuth
> routes name `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_SECRET` and
> their `EMDASH_OAUTH_*` forms, so a build that had one of those set shipped it. The build
> guards against this (`sites/store/src/lib/build-path-scrub.ts`):
>
> - it **removes** secrets from its own `process.env` before Astro reads it, and warns with
>   their names (never the values). A secret is any variable on the list there (emdash's
>   `EMDASH_AUTH_SECRET`, `AUTH_SECRET`, `EMDASH_ENCRYPTION_KEY`, `EMDASH_PREVIEW_SECRET`,
>   `EMDASH_IP_SALT`, the OAuth and Turnstile secrets, storage and database credentials;
>   Otta's `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `OTTA_WH_TOKEN`; deploy tokens such
>   as `CLOUDFLARE_API_TOKEN`), any variable whose name contains `SECRET`, `TOKEN`,
>   `PASSWORD`, `SALT`, `CREDENTIAL`, `API_KEY`, `ACCESS_KEY` or `PRIVATE_KEY`, and any that
>   ends in `_KEY`, `_PASS` or `_DSN`. `PUBLIC_*`, `*_SITE_KEY`, `*_PUBLISHABLE_KEY` and
>   `*_PUBLIC_KEY` are left alone. A build that needs Cloudflare remote bindings must
>   authenticate with `wrangler login`, not a `CLOUDFLARE_API_TOKEN` in the build env, because
>   the build drops that token;
> - it **deletes `dist/server/.dev.vars`**, the plaintext copy of your local `.dev.vars` (or
>   `.env`) that the Cloudflare Vite plugin writes there. `wrangler deploy` never uploads it,
>   but any copy of `dist/` would carry it. A built `dist/` run with `astro preview` therefore
>   has no local vars;
> - it **fails the build, and deletes `dist/server`**, if a secret's value (16 characters or
>   more) is in the bundle anyway, for example from a `.env` file, which the first step cannot
>   reach. It also searches `dist/client`, where prerendered pages land, and a hit there deletes
>   `dist/client` too. Remove the variable from the build environment and the `.env` file, then
>   build again.
>
> For `astro dev`, keep local secrets in `sites/staging/.dev.vars` (gitignored). The dev
> Worker reads it, and Astro never does, so nothing in it can reach a bundle. A
> `sites/staging/.dev.vars` also replaces the env that the e2e stack injects (its throwaway
> `EMDASH_ENCRYPTION_KEY` arrives through `CLOUDFLARE_INCLUDE_PROCESS_ENV`, which wrangler
> ignores when `.dev.vars` exists), so move it aside, or put the e2e key in it, for
> `pnpm test:e2e`. The same goes for the e2e setup token (`OTTA_SETUP_TOKEN`, ADR-0042): with a
> `.dev.vars`, a fresh e2e stack only knows the token the suite presents if the file sets
> `OTTA_SETUP_TOKEN` (the harness then presents that value); a `.dev.vars` without it makes the
> dev Worker generate its own, and every `/_emdash` call of the run is refused until you claim the
> store by hand. A dev `.env`
> that holds only `EMDASH_ENCRYPTION_KEY` still builds: no server module names that key today,
> and the build fails if one ever does.
>
> The removal does not change the deployed site. Under `@astrojs/cloudflare`, emdash reads its
> env only from the Worker (`virtual:emdash/env` re-exports `env` from `cloudflare:workers`,
> which is always defined), so the build-time `import.meta.env` fallback was never used.
>
> **If you deployed a build that had one of these set**, treat the secret as exposed:
>
> 1. Rotate it at its provider (for an OAuth client secret: GitHub, Google or Microsoft;
>    for a Stripe key: the Stripe dashboard).
> 2. Put the new value in place: `wrangler secret put <NAME> --config wrangler.local.jsonc`
>    for a Worker secret, or admin Settings for a Stripe key.
> 3. Delete the old `dist/` and any copy of it (CI artifacts, caches, tarballs).
> 4. Remember that Cloudflare keeps earlier Worker versions, and their bundles hold the old
>    value in plain text. Rotation is what makes those copies harmless.

- **`EMDASH_ENCRYPTION_KEY`** — **required.** Generate with `npx emdash secrets generate`;
  never committed, never echoed into logs; **back it up in a password manager**. EmDash
  encrypts plugin settings declared `secret` with it (AES-GCM), and Otta declares three: the
  Stripe secret key, the Stripe webhook signing secret and the webhook edge token
  (`settings:otta-wh-token`) (ADR-0037). The site's Otta
  descriptor must keep its `settingsSchema` for that to happen. Other plugin settings, the
  email keys and order data are **not** encrypted with it.
  - **Enter these keys on Otta's Store settings page only.** Declaring them makes EmDash also show
    a Settings gear for the plugin under Plugins; its form stores whatever is typed, without
    Otta's checks. Otta checks every stored key's shape when it reads it: an empty or
    malformed value is never used (payments refuse, the webhook route answers 503) and
    Otta's Store settings page shows "saved, but not valid" until it is entered again there.
  - **Where it is read:** EmDash reads it from `process.env`. On Workers that is the Worker
    secret (`nodejs_compat` populates `process.env`). **Local development (`astro dev`):**
    put `EMDASH_ENCRYPTION_KEY=<key>` in `sites/staging/.dev.vars` or `sites/staging/.env`
    (both gitignored; generate a separate dev key). `.dev.vars` is the safer choice because
    Astro never reads it into a build (above). When it exists, the dev Worker reads it instead
    of `.env`, so keep every local secret in the one file: a key left in `.env` beside a
    `.dev.vars` (for example one holding only `OTTA_SETUP_TOKEN`) is silently ignored, and
    saving payment keys then fails. Exporting the key in the shell does **not** work: the dev Worker runs in
    workerd, which does not inherit the shell environment. The Playwright stack and CI's
    e2e job use a throwaway test key (`playwright.config.ts`).
  - **Missing:** saving any of those three keys fails, and a key already saved encrypted
    cannot be read. Payments then refuse as "not configured", the webhook route answers
    503 (Stripe retries it), and Settings shows the key as "saved, but cannot be read".
    Nothing falls back to an unencrypted copy.
  - **Lost:** the three keys cannot be recovered. Set a new key, then enter each key again in
    Settings (or remove it there).
  - **Rotating:** put the new key first and keep the old one after it, comma-separated
    (`EMDASH_ENCRYPTION_KEY=<new>,<old>`). New saves use the new key; both still decrypt.
    Keep the old key listed until all three keys have been entered again in Settings (they
    are write-only, so each must be copied again from Stripe or its provider), then drop
    it. Or delete the re-save marker (below) and redeploy: the first cron tick re-saves all
    three under the new key. Keep the old key listed until the log shows `payment keys
    re-saved through the settings layer` after that redeploy; then drop it and check that each
    key still reads "— set" in Settings (if one does not, list the old key again). A rotation
    alone never triggers the re-save.
  - **Deleting the re-save marker** makes the next new isolate re-save every stored key under
    the current key. It is one kv row, `state:paymentSecretsEncrypted`; deleting it loses
    nothing. Trusted mode (the default):
    `wrangler d1 execute YOUR-D1-DATABASE-NAME --remote --config wrangler.local.jsonc --command "DELETE FROM options WHERE name = 'plugin:otta:state:paymentSecretsEncrypted'"`.
    A sandboxed deployment keeps it in `_plugin_storage` instead:
    `... --command "DELETE FROM _plugin_storage WHERE plugin_id = 'otta' AND collection = '__kv' AND id = 'state:paymentSecretsEncrypted'"`.
    Then redeploy so a new isolate runs it.
  - **Upgrading a site that already has these keys saved:** the first cron tick after the
    deploy re-saves them encrypted (it needs the key set; until then it retries and
    logs one warning naming `EMDASH_ENCRYPTION_KEY`). It first reads every key and changes
    nothing if any cannot be read, so a wrong key cannot strand a working one — but if every
    key is still unencrypted, whichever key is set at that tick is the key they are saved
    under, so set the right one before deploying. It logs counts only (it never touches a
    leftover x402 key). Earlier backups and D1 Time Travel
    history still hold the earlier copies until they age out, so rotate a live Stripe key
    after the upgrade.
  - **After every deploy (required check):** open Otta's Store settings (General tab) and confirm that every
    payment secret you use (Stripe secret key, webhook signing secret, `OTTA_WH_TOKEN`) reads
    "— set". Re-enter any that says "saved, but not valid" or "saved, but cannot be read" —
    keys saved before 2026-10-02 or through EmDash's settings gear can read as not valid.
    While the webhook secret or `OTTA_WH_TOKEN` reads "saved, but not valid" or "saved, but
    cannot be read", every Stripe webhook answers 503 (an unset token is not checked).
  - **A custom site** must declare the schema (`PAYMENT_SECRET_SETTINGS_SCHEMA` in its
    descriptor `settingsSchema`) before upgrading. If it was added later, enter the three
    keys again in Settings, or delete the re-save marker (above) so the re-save runs again.
  - **Rolling back:** after the re-save, a build without the `settingsSchema` cannot
    read the three encrypted values, so Stripe payments and webhooks stop until you roll
    forward or enter the keys again. Nothing is lost. Keys entered while the old build runs
    are stored plain; after rolling forward, the first cron tick encrypts each of them again
    (the marker records which revisions it encrypted).
    Rolling back to the earlier (v1) encryption build re-saves every payment key once, and
    rolling forward again does it once more. Each re-save only rewrites the same value
    under the current key, so this is harmless.
  - **Rolling back past the tax-rate precision change (#475):** a build from before it
    knows only whole basis points. If it re-saves a rate such as 8.875% (stored as 888 bps
    plus a finer value), the finer value can be left behind and still match, so after you
    roll forward the new build charges 8.875% where the old build showed 8.88%. Re-saving the
    form unchanged keeps 8.875%. After rolling forward, check each rate shown with 3 or 4
    decimals in Tax rates and re-enter the rate you intend (for example 8.88).
  - **Rolling back past "Customer billing address" tax (#467):** if the store taxes by the
    customer's billing address, a build from before it rejects `basedOn: "billing"` and
    ignores all saved tax options, falling back to its never-saved rule. Nothing is deleted.
    Do not save Tax settings while the old build runs: a save replaces the stored options.
    After rolling forward, re-check Tax settings.
  - **A base address with no region now takes its country's zone (#594):** if the shop base
    address has no region and any zone lists a region of that country (for example a
    `GB-LND` zone beside `GB`), digital orders, and physical orders under "Based on shop base
    address", are now taxed at the country zone's rate instead of 0%, and prices shown
    including tax rise to match. Orders already placed keep their saved tax. Check Tax
    settings and the country zone's rates before deploying. Rolling back returns these
    stores to 0%; nothing stored changes.
  - **Rolling back past cart-scoped mutation keys (#609):** the old build can't see keys
    recorded as `cart:<cartId>:<key>`, so an add retried across the rollback may add a
    second time (the cart shows it) and shared-cached product pages hit `LINE_NOT_FOUND`
    again. Holds are still swept normally.
    The new build still reads a same-cart record written under the bare key by an older
    build (it logs `[domain] cart mutation resolved a pre-#609 bare key` when it does).
    That fallback can be dropped in any later release once every store has run this one
    longer than its hold TTL plus one sweep tick (7 days at the maximum `holdTtlMinutes`).

> **The Stripe webhook endpoint is public by design, and permanently site-owned.**
> Stripe delivers to `POST /webhooks/stripe` on the site (`sites/store/src/pages/webhooks/stripe.ts`)
> — register **that** path in the Stripe dashboard, subscribed to exactly two events:
> `payment_intent.succeeded` and `payment_intent.payment_failed`. Those are the only events the
> settle route acts on — subscribe to nothing else. It is a transport shim: it reads the raw
> delivered bytes, never parses them, attaches the edge token, and dispatches the plugin's
> **public** `webhooks/stripe/settle` route in-process, replaying the status the plugin asks
> for so Stripe's retry behaviour stays correct. It holds no Stripe secret and verifies no
> signature itself.
>
> **The Stripe account may be shared with other software** (#595). A verified
> `payment_intent.*` event Otta did not create — no `metadata.order_id`, or one naming no order
> in this store — is answered 200 with reason `UNKNOWN_EVENT` or `ORDER_NOT_FOUND`, so the
> endpoint stays healthy; the second kind is logged at info level, naming the Stripe event id and
> the order id it carried, and records nothing (#616; `payment_events` rows that earlier releases
> left for such events are inert and need no cleanup). Foreign events also keep Settings' "last
> verified delivery" fresh: it proves the signing secret, not that Otta's own payments arrive.
>
> **The trust anchor is the Stripe HMAC**, verified unconditionally inside the plugin route
> against `settings:stripeWebhookSecret` — never switchable off by any token. A webhook is
> always unauthenticated, and an anonymous request only ever reaches the host's *public*
> plugin-route dispatcher, so the route being public is structural, not a relaxation.
>
> **`OTTA_WH_TOKEN` is the cheap outer gate** in front of that anchor: it lets the public
> route refuse an *unattributed* request before it reads another kv key, builds a gateway or
> opens a store. Provision the same value on both halves — `wrangler secret put
> OTTA_WH_TOKEN` on the site and the matching field in admin Settings. Unset on the plugin
> side, the gate **passes through** (degrading to "cryptographic anchor only", never to
> "nothing works" and never to "nothing is checked"); saved on the plugin side but
> unreadable (no usable `EMDASH_ENCRYPTION_KEY`), the route answers **503** and Stripe
> retries — the gate never opens because a read failed; set on the plugin side but unset on
> the site, **every delivery 401s** — that is the dangerous direction, and the reason the
> endpoint replays the 401 into Stripe's dashboard rather than swallowing it.

- **Stripe** — **set both the secret key and the webhook signing secret, or card checkout
  refuses every order.** The in-process commerce client builds the live Stripe gateway only
  when both are present (`packages/plugin/src/payments/stripe-wiring.ts`); with either one
  missing there is no `stripe` gateway at all, and every checkout fails before an order is
  created. That is deliberate, not a half-configured fallback: a gateway that could take a
  live payment but never verify its confirmation (or the reverse) would leave orders holding
  stock against a payment nothing can settle. Independently, until the webhook signing secret
  is set, the settle route answers `NOT_CONFIGURED`; it verifies deliveries with the
  **webhook secret only** (`packages/plugin/src/webhooks/stripe-settle-route.ts`), and uses the
  secret key, when set, only to refund a late payment (below). The pay
  page also needs the **publishable key**, entered in the same Settings group (issue #498;
  no rebuild) — see [`sites/staging/README.md`](./sites/staging/README.md).

  **Wallets (Apple Pay, Google Pay, Link).** The pay page already allows them (its
  `Permissions-Policy` opens `payment` to Stripe.js, issue #108), but Stripe offers a wallet
  only on a domain it knows: add every domain that serves `/checkout/pay` (the apex and each
  subdomain, e.g. `www.`) under Stripe Dashboard → Settings → Payment method domains, in live
  mode (live registrations carry over to sandboxes). Stripe does Apple's merchant validation
  itself, so no Apple Merchant ID and no `/.well-known/apple-developer-merchantid-domain-association`
  file is needed. A wallet button also needs HTTPS and a browser or device with that wallet
  set up; without a registered domain, buyers simply see the card form.

  **Upgrading a site built with `STRIPE_PUBLIC_KEY`:** remove that line from the environment
  and `sites/staging/.env` (a build or `astro dev` that still sets it refuses to start, saying
  so), restart, then paste the same `pk_…` key into Otta Settings → Payments & email →
  Stripe publishable key. Until it is entered, checkout says card payment isn't set up.

  With both secrets set, `createIntent` performs a real `POST /v1/payment_intents` over
  `ctx.http.fetch` (LIVE client secret, `metadata[order_id]` as the settlement key the
  webhook is matched on, the checkout `Idempotency-Key` travelling as Stripe's native one).
  Refunds from the admin console go to the same gateway (`POST /v1/refunds` over
  `ctx.http.fetch`, carrying the refund's idempotency key); with no gateway configured a
  refund is refused `REFUND_GATEWAY_UNAVAILABLE`. A live-intent failure (Stripe
  down or rejecting) refuses the checkout with `PAYMENT_INTENT_FAILED` and the `pending`
  order is kept deliberately — retrying with the same `Idempotency-Key` re-issues the *same*
  PaymentIntent, and the order-expiry sweep reaps it at the checkout TTL (releasing stock
  and any coupon use) if it never gets paid.

  **Late payments** ([ADR-0022](./adr/0022-declined-payment-keeps-order-pending.md), amended
  2026-10-02). A buyer can still pay after their order's hold lapsed and the order expired (a
  pay tab left open). Such a payment is now **refunded automatically** by the settle route,
  once, through `POST /v1/refunds` (key `late-payment-refund:<pi_…>`, each Stripe call bounded
  at 3 s): the order stays `expired`, its reconciliation flag is resolved with outcome
  `refunded` by `otta:auto-refund`, the buyer gets a "Payment refunded" email naming the
  refunded amount, and the order page says the payment was refunded. This needs the **secret
  key** on the settle path; without it the order is flagged for a manual refund as before, and
  the order page still shows the payment as captured rather than "nothing was charged". A
  transient Stripe error answers the webhook 503 (with `Retry-After`) so Stripe retries, and the
  cron's `late-refunds` leg keeps resuming it after Stripe stops (backing off 5 min → 15 min →
  hourly; best-effort — see §5); the flag reads `… automatic refund retrying` meanwhile. A
  retry that finds no Stripe gateway (a secret missing or unreadable) is treated the same way.
  After ~3 days of this it gives up — on every plan, Workers Free included — and flags the
  order `… needs checking (gave up retrying …) — verify in Stripe`, keeping the refund
  reservation as `unverified`. A cancelled order is refunded automatically only if its audit
  shows it was cancelled while unpaid.

  **Known gap — refunding by hand after a give-up.** Once a late refund is `unverified` (a
  give-up, or an ambiguous create), the order page keeps saying the payment "will be
  refunded" even after someone refunds it in the Stripe dashboard: nothing tells Otta the
  money went back. Resolve the reconciliation flag in the admin console so the order leaves
  the queue; the page copy follows the refunds ledger, and an admin "confirm refunded in the
  provider" action to finalize such a row is a planned follow-up.

  The window is also narrowed at the source. Checkout records the order's PaymentIntent, and
  from the order's hold deadline the cron's `cancel-intents` leg (right behind the outbox and
  the expiry legs) withdraws it once the order has expired or been cancelled unpaid:
  `POST /v1/payment_intents/{id}/cancel` over `ctx.http.fetch`, inside the tick's budget (see
  §5), each call given a fixed 1.5 s and started only with that much left (a tick running out
  never costs an attempt). The expiry itself never calls Stripe. A transient failure is retried
  by that leg on later ticks with backoff (5 attempts),
  then given up with one `[domain] gave up cancelling payment intent …` log line — harmless,
  since a payment on it is refunded as above. `/checkout/pay` also refuses (303 to the order
  page) an order that is no longer `pending` or whose hold has passed (the sweep expires such an
  order within about a minute). Orders placed before this change have no recorded intent and
  are not cancelled.

> **Live Stripe currencies.** Otta stores each amount in its currency's own minor unit (the
> currency table, `packages/domain/src/money/currencies.ts`) and sends it to Stripe unchanged,
> which is Stripe's `amount` (<https://docs.stripe.com/currencies>) for two- and zero-decimal
> currencies: USD, EUR, … and now JPY, KRW, VND and CLP; HUF and TWD charge as two-decimal.
> **Three-decimal currencies (BHD, JOD, KWD, OMR) are payable** (ADR-0035 amendment). Stripe
> takes their thousandths only in multiples of 10, so checkout rounds the order's **final
> total** half-up to 0.010 and shows the difference as a signed "Rounding" row (at most
> ±0.005); line prices, discounts, shipping and tax stay exact. The rounded total is what is
> charged, settled and reported. Refunds in these currencies are multiples of 0.010 (or the
> whole remaining amount); Otta refuses anything else, whatever asks. An amount that is not a multiple
> of 10 never reaches Stripe: the adapter refuses it before any network call (intent:
> `unsupported_amount`; refund: rejected). No other currency changes: no rounding row, no new
> field, identical Stripe requests. A code outside the table (ISK included)
> keeps its old treatment: typed in hundredths, Stripe's zero-/three-decimal codes refused,
> others passed through. The rule is `stripeRefusesCurrency` in
> `packages/payments-stripe/src/index.ts`.
>
> **Upgrading to the currency table — check before you deploy:**
>
> - **JPY, KRW, VND, CLP** amounts typed in the admin on an earlier version were stored **×100**
>   (a price typed `1500` was stored as 150000 and shown as ¥150,000). Live Stripe refused these
>   currencies, so such products were never purchasable; after the upgrade they are, at the
>   stored value. Check and re-enter every product price, shipping rate and fixed coupon in
>   those currencies first (the edit form now shows the stored figure, e.g. `150000`).
> - **HUF, IDR, COP, PKR** now display with ISO 4217's 2 decimals (ICU used 0). Amounts typed in
>   the admin were always stored in hundredths, so they now read correctly; amounts written in
>   whole units by another program (an import, a script) will read 100× smaller.
> - **Currency membership is enforced on the admin screens only** (a product's first price, new
>   shipping rates and coupons). Programmatic writes — the CMS product sync, the variant price
>   edit — still check only the code's shape.
> - **Percentage coupons**: a NEW cap or minimum spend now needs a currency (the coupon then
>   applies only to carts in it). Existing percentage coupons with a cap or minimum and no
>   currency keep working exactly as before.

> **Store currency.** Settings → Store → "Store currency" is the currency a **new** cart is
> created in (the storefront names none, so it is every shopper's cart). A store that never
> saves it keeps USD, exactly as before the setting existed — no migration. Every currency in
> the table can be the store currency (three-decimal ones included, with the rounding above);
> saving the select unchanged writes nothing. Changing it affects new carts
> only: carts already open keep their currency. **Decide it before pricing the catalogue.** A
> product's currency is fixed once it is priced, and a coupon's at creation, so products and
> coupons (fixed-amount, and percentage coupons with a cap or minimum spend) in another currency
> can't be bought or used in new carts (`CURRENCY_MISMATCH` at checkout), and they can't be
> moved to the new currency. Shipping rates are per currency, so add rates in the new one. A
> spent cart's replacement is in the currency the storefront names, else the saved store
> currency, else the spent cart's: **a theme that sends `currency` with `replacesCartId` keeps
> that currency; omit it to follow the store currency.** If the admin cannot read the store
> currency, it never guesses one into a saved value: the product picker, a new shipping rate and
> the coupon form ask you to choose. The admin's defaults follow it: an unpriced product's
> currency picker, the shipping rate filter and new-rate currency, and the coupon form's
> currency hint.

- **Email** — otta sends every email through the EmDash host's `ctx.email`
  ([ADR-0031](./adr/0031-email-through-emdash-host.md)). otta core ships no email provider and
  holds no email credential. The reference **site** registers EmDash's first-party Cloudflare
  provider for you ([ADR-0043](./adr/0043-site-default-cloudflare-email-provider.md)):

  **Do these IN ORDER, and set `OTTA_EMAIL_FROM` last.** EmDash auto-selects the only provider
  and remembers the choice. If the provider is selected but cannot send (no binding, domain not
  active, Workers Free), every send throws and each one is a **counted** attempt: an order-email
  row is parked `failed` after five tries (about 25 minutes) and is not re-queued, and sign-in
  links never arrive. That is worse than no provider (where mail simply waits, ADR-0031). So:

  1. **Be on Workers Paid.** **Workers Free merchants must leave `OTTA_EMAIL_FROM` unset.**
  2. **Onboard a sending domain** on Cloudflare (dashboard: Compute > Email Service > Email
     Sending > Onboard Domain, or `npx wrangler email sending enable mail.example.com`). The
     domain's DNS must be on Cloudflare; Cloudflare adds the MX, SPF, DKIM and DMARC records
     (usually live in 5-15 minutes, up to 24 hours). Wait until the domain shows **active**.
  3. **Add the binding** `"send_email": [{ "name": "EMAIL" }]` to your `wrangler.local.jsonc`
     (or uncomment it in `wrangler.jsonc` if you build without a local file). Keep it unrestricted: the build refuses `destination_address` / `allowed_destination_addresses` (they block sends to buyers) and an `allowed_sender_addresses` that omits your sender. The tracked `wrangler.jsonc`
     carries it COMMENTED OUT (opt-in: it is not verified to deploy on a Free account with no
     Email Sending). An **existing** `wrangler.local.jsonc` does not get it by itself; add it.
  4. **Prove a send works first** (a test send from the dashboard, or `wrangler email sending`
     / a Worker using the binding to an address you control) BEFORE the next step.
  5. **Set `OTTA_EMAIL_FROM`** at **build** time. For deploy builds set it in the shell or CI
     environment. A value in `sites/staging/.env` also reaches `astro dev` (and registers the
     provider there), so keep it out of `.env` for local dev. Example:
     `OTTA_EMAIL_FROM=store@mail.example.com`, optionally `OTTA_EMAIL_FROM_NAME="Acme Goods"`.
     A plain ASCII address only. Rebuild and redeploy to
     change it. The **build fails** on a malformed address, and on a set address whose selected
     wrangler config (`wrangler.local.jsonc` if present, else `wrangler.jsonc`) has no
     `send_email` binding named `EMAIL`, at the top level and in every `env.<name>` block
     (wrangler does not inherit `send_email` into an env). Unset registers **no** provider
     (fail-closed below). The playground build, `astro dev` and `astro check` import the same
     config, so a malformed value, or a set value with no binding, fails them too.

  **What Cloudflare Email Sending requires** (checked 2026-11-03; re-check before relying on it):
  - **Plan: Workers Paid.** Outbound sending is "Not available" on Workers Free; Paid includes
    3,000 emails per account per month, then $0.35 per 1,000
    ([pricing](https://developers.cloudflare.com/email-service/platform/pricing/)). Sends to
    verified destination addresses in your own account are free on every plan, which is useful
    for testing only.
  - **Your own domain, on Cloudflare DNS.** You can only send from an onboarded domain
    ([get started](https://developers.cloudflare.com/email-service/get-started/send-emails/)).
    There is no sending from a `*.workers.dev` hostname, as that is not a domain you can onboard.
    The Worker itself may stay on `workers.dev`; only the **sender domain** must be yours, but
    the sign-in link also needs a real storefront URL (below).
  - **Arbitrary recipients: yes, once a sending domain is onboarded.** Before that, only your
    account's verified destination addresses
    ([limits](https://developers.cloudflare.com/email-service/platform/limits/)). New accounts
    start with "a conservative daily quota" that grows with sending reputation; Cloudflare
    publishes no numeric daily limit. Per message: 50 recipients, 25 MiB.
  - **Transactional only.** No marketing or bulk mail.
  - **Privacy: the provider logs recipient and subject.** On every send EmDash's Cloudflare
    provider calls `ctx.log.info` with the `to` address and the `subject`, and Workers Logs are
    persisted (this repo turns invocation logs off for the same reason, wrangler.jsonc). Buyer
    email addresses therefore sit in your Worker logs for the log retention period. Decide that
    is acceptable, or set a short retention / turn console logs off, before enabling it.
  - **Local dev.** The binding's behaviour under the local simulator is not documented. On a
    FRESH local D1 neither the console provider nor this one is auto-selected when this one is
    registered, so dev mail is not captured until you pick one in EmDash Settings > Email; an
    existing D1 keeps its saved selection.

  **A Free-plan merchant cannot use this default** (Workers Free has no outbound sending), and
  a merchant with no domain on Cloudflare cannot either: leave `OTTA_EMAIL_FROM` unset. They
  keep the fail-closed state, or install another provider:
  [`docs/email-providers.md`](./docs/email-providers.md) and
  [`examples/email-provider/`](./examples/email-provider/) show how to bring any vendor.
  The from-address, SPF, DKIM and any API key belong to the provider. In `astro dev` with NO
  email provider registered EmDash's console provider is used and captured mail is readable at
  `/_emdash/api/dev/emails` (see the local-dev caveat above when this default is registered).
  With **no provider** nothing is sent and nothing is lost: the order emails wait in the
  outbox **without spending attempts** (the cron sweep's `order-emails` leg reports `skipped`),
  the console says "no email provider" on every write that would have emailed, and Settings →
  "Payments & email" says so on one line. When a provider is selected the queue goes out —
  only email enqueued in the last **72 hours**; anything older is completed unsent, with no
  attempt spent, so buyers never get days-old status mail. On a sandboxed host, allow up
  to 5 minutes after selecting a provider: until the host's last "no provider" answer
  lapses, order emails stay queued and a sign-in request sends nothing. With a provider, a settled payment's **order confirmation goes
  out inline** from the settle route, and an admin's status move, fulfilment, cancel or refund
  sends its email inline from the console write (best-effort, a few seconds at most); the
  `order-emails` leg is the backstop that delivers anything those attempts missed, on its next
  run ([ADR-0005](./adr/0005-transactional-email-transport.md), 2026-10-02;
  [ADR-0026](./adr/0026-admin-order-actions-never-claim-money-that-did-not-move.md)).
  Delivery is **at-least-once**: `ctx.email` takes no idempotency key, so a send that timed
  out may have been delivered; each timeout counts as one of the row's five attempts, which
  bounds duplicates. **Magic-link login mail** goes out through the same pipeline, and only
  once Settings → "Sign-in page address" (`settings:loginLinkUrl`) holds the absolute URL of
  the storefront's `/account/verify` page — the emailed link points there and never at the
  request's origin. The save requires `https://` (plain `http://` only for `localhost`,
  `127.0.0.1` or `[::1]`), because the link carries a sign-in token, and that token now passes
  through the site's email hooks and provider, so treat them as trusted code.
  With no provider or no sign-in page URL, `requestLoginLink` answers the same generic
  success and logs once server-side. For the reference site, set it to
  `https://<your-site>/account/verify`. **Order emails link to the order page** through the
  same setting: its origin plus `/orders/<order id>`, the page a shopper is sent to after
  checkout (a bearer link — anyone holding it sees the order's public view, which carries no
  address or email). Two assumptions: the storefront is served from the **root** of that
  origin (a path on the sign-in page URL, such as `/shop/account/verify`, is dropped — the
  site's own links are root-absolute), and the URL is **https**. An `http:` URL is used only
  for `localhost`, `127.0.0.1` or `[::1]` (local development); any other http URL gives no
  order link, because a bearer link must not travel in clear text. Unset or invalid, order
  emails go out with no link; it is never taken from a request's `Host`. The sign-in email
  (and the sign-off of every order email) names the store from Settings → "Store display name"
  (`settings:storeDisplayName`), else the EmDash site name. The sign-in email states the
  link's real lifetime (15 minutes). Order emails list the order's own line snapshot, totals
  and ship-to, with money formatted as the storefront formats it.

> **Upgrading a store that used the built-in email senders.** The email API key, from-address,
> provider and region settings are gone, and a build-time email URL is ignored. Until an
> EmDash email provider is selected the store's email waits in the outbox. Configure the
> sender address and domain records in the provider instead.
>
> **Leftover email and x402 keys (delete them by hand).** Earlier builds stored the email
> API keys and the x402 settings in plugin kv as **plain text**. A one-time cron purge used to
> delete them; it was removed in issue #455, so a store that never ran it still holds them.
> Nothing reads them any more. The rows are:
>
> - email: `settings:emailApiKey`, `settings:emailApiKeyGen`, `settings:emailSmtp2goApiKey`,
>   `settings:emailSmtp2goApiKeyGen`;
> - x402: `settings:x402PayTo`, `settings:x402Accepts`, `settings:x402FacilitatorApiKey`,
>   `settings:x402FacilitatorApiKeyGen`, `settings:x402FacilitatorSecret`,
>   `settings:x402FacilitatorSecretGen`.
>
> First **revoke** the email API keys (Resend, SMTP2GO) and the x402 facilitator key at the
> provider: a key copied into a backup or D1 Time Travel stays live until revoked. Then delete
> the rows. Trusted mode (the default):
> `wrangler d1 execute YOUR-D1-DATABASE-NAME --remote --config wrangler.local.jsonc --command "DELETE FROM options WHERE name IN ('plugin:otta:settings:emailApiKey', 'plugin:otta:settings:emailApiKeyGen', 'plugin:otta:settings:emailSmtp2goApiKey', 'plugin:otta:settings:emailSmtp2goApiKeyGen', 'plugin:otta:settings:x402PayTo', 'plugin:otta:settings:x402Accepts', 'plugin:otta:settings:x402FacilitatorApiKey', 'plugin:otta:settings:x402FacilitatorApiKeyGen', 'plugin:otta:settings:x402FacilitatorSecret', 'plugin:otta:settings:x402FacilitatorSecretGen')"`.
> A sandboxed deployment may hold them in **either** table (the sandbox bridge routes `settings:`
> keys to `options`, while older bridge versions wrote them to `_plugin_storage`), so run the
> trusted-mode command above **and** this one:
> `... --command "DELETE FROM _plugin_storage WHERE plugin_id = 'otta' AND collection = '__kv' AND id IN ('settings:emailApiKey', 'settings:emailApiKeyGen', 'settings:emailSmtp2goApiKey', 'settings:emailSmtp2goApiKeyGen', 'settings:x402PayTo', 'settings:x402Accepts', 'settings:x402FacilitatorApiKey', 'settings:x402FacilitatorApiKeyGen', 'settings:x402FacilitatorSecret', 'settings:x402FacilitatorSecretGen')"`.
> Deleting a row that is not there is a no-op. The purges' own marker rows
> (`state:legacyEmailSecretsPurged`, `state:legacyX402SettingsPurged`) can be deleted the same
> way (they are not `settings:` keys, so sandboxed mode holds them in `_plugin_storage` only),
> or left: nothing reads them.

> **Leftover theme key (optional to delete).** Builds before issue #501 read the storefront theme
> from plugin kv `settings:storeTheme`. Otta now renders Tempered, its only theme, and nothing
> reads that key. It is not a secret, so leaving it is harmless. To delete it, run
> `wrangler d1 execute YOUR-D1-DATABASE-NAME --remote --config wrangler.local.jsonc --command "DELETE FROM options WHERE name = 'plugin:otta:settings:storeTheme'"`.
> A sandboxed deployment may also hold it in `_plugin_storage`:
> `... --command "DELETE FROM _plugin_storage WHERE plugin_id = 'otta' AND collection = '__kv' AND id = 'settings:storeTheme'"`.

### Cash on delivery (no Stripe needed)

Cash on delivery is a second payment method beside Stripe, and each is enabled on its own. The
design is [ADR-0044](./adr/0044-cash-on-delivery-is-an-offline-payment-method.md). It has **no
secrets and no webhook**, and it needs no egress. A store with only cash on delivery takes orders
with none of the Stripe values above.

**Before you switch it on:**

- **The site must have the `RATE_LIMIT_WRITES` binding (§2.5).** Cash on delivery mints unpaid
  orders that hold stock, so the per-IP write limit is what bounds how fast one client can do
  that. Without the binding the site leaves cash on delivery out of checkout, and
  `/checkout/place` refuses it with "That payment method isn't available for this order", even
  with the setting on. The plugin cannot see the site's bindings, so the site attests to it
  ([ADR-0044](./adr/0044-cash-on-delivery-is-an-offline-payment-method.md) §7).
  - The site adds the `x-otta-cod-attest` header to its own in-process place request, only with
    the binding. The site middleware refuses that header (400) on every incoming request, so a
    direct call to the plugin's public place route can never place a cash-on-delivery order.
  - The plugin derives the client's network itself from `cf-connecting-ip`: an IPv4 address, or
    an IPv6 /48. That is wider than the rate limiter's /64, because one host can often rotate
    through the /64s of a /48. It stores only an HMAC of the network under a random per-store secret
    (`settings:codNetworkKeySecret`), and drops it once the order is paid or cancelled.
  - **If you host the plugin behind a site other than the reference one**, that site's edge must
    strip or refuse `x-otta-cod-attest` too.
  (The tracked `wrangler.jsonc` template leaves the binding commented out, so a plain local
  `astro dev` offers no cash on delivery. The Playwright e2e stack runs on
  `sites/staging/wrangler.e2e.jsonc`, the template plus this one binding, selected by
  `OTTA_E2E_WRITE_LIMIT=1`; `astro build` refuses that variable, so it never reaches a deploy.)
- **Physical carts only.** Cash on delivery is offered only for a cart with at least one item to
  deliver. A digital-only cart never sees it.
- **Address and phone required.** A cash-on-delivery order needs a full delivery address and a
  phone number for the courier, on every store, including stores with no shipping zones.
- **Email.** The buyer is emailed when the order is placed, when it ships and when it is marked
  paid, so configure an email provider: see
  [ADR-0043](./adr/0043-site-default-cloudflare-email-provider.md).

**Switching it on:**

1. In the admin, open **Otta → Store settings → General** and find the **Cash on delivery**
   group under Payments.
2. Switch on **Offer cash on delivery at checkout**. Optionally, add instructions for buyers, up to
   500 characters, for example "Please have the exact amount ready." The checkout shows them
   under the method.
3. Review the auto-cancel window and the three caps (below), then click **Save cash on delivery**.
   It is stored as plain plugin kv: `settings:codEnabled` (only a saved `true` turns it on),
   `settings:codInstructions`, `settings:codAutoCancelDays`, `settings:codMaxOpenPerBuyer`,
   `settings:codMaxOpenPerClient` and `settings:codMaxUnitsPerOrder`.

**The order's life.** A cash-on-delivery order has two states of its own. Neither is `pending`,
neither counts as revenue, and neither expires at the checkout hold:

| State | Meaning | What you can do |
|---|---|---|
| `awaiting_payment` ("awaiting payment") | Placed, unpaid, not shipped. Its stock is set aside. | **Mark paid**, **Record shipment**, **Cancel order** |
| `shipped_awaiting_payment` ("shipped, awaiting payment") | Shipped before payment. The cash is due at the door. | **Mark paid (delivered)**, **Cancel order** |

- **Checkout.** With Stripe set up too, the buyer chooses between Card and Cash on delivery, and
  the button reads "Place order" for cash on delivery. A cash-on-delivery order skips the pay
  page. Its confirmation page says "Order placed. You'll pay in cash when your order is
  delivered", and the next add to cart starts a new cart.
- **Ship before pay (the usual flow).** In **Orders**, open the order, go to the **Fulfilment**
  tab and **Record shipment** with the carrier and tracking. The order moves to
  `shipped_awaiting_payment`, and the buyer is emailed the tracking and the amount to have ready.
  When the courier hands over the cash, click **Mark paid (delivered)**. The order moves to
  `delivered`; then **Mark completed** as usual.
- **Paid first** (collected in store, say). Click **Mark paid** on an `awaiting_payment` order.
  It moves to `paid`, and from there the ordinary processing, shipped, delivered and completed
  steps follow.
- **Mark paid asks first.** Both Mark paid buttons open a confirm: "Confirm you received {total}
  in cash. This records the payment and emails the buyer." Only then does Otta record a payment
  for the order total, commit the stock, grant any downloads and send the "payment received"
  email. History records who marked it paid. Clicking again after a failure is safe: it
  finishes the same payment, never a second one.
- **Stock.** The items stay set aside until the order is marked paid (the stock is committed) or
  cancelled (the stock goes back on sale). Cancelling a `shipped_awaiting_payment` order means
  the parcel came back, so its units go back on sale too.
- **Auto-cancel.** An `awaiting_payment` order not paid or shipped within the window (**14 days**
  by default, `settings:codAutoCancelDays`; `0` turns it off) is cancelled by the scheduled
  sweep, with "Not paid within N days". That releases its stock and its coupon use and emails the
  buyer. A shipped order is never auto-cancelled. The window applies to every open order, so
  lowering it cancels older orders on the next tick.
- **Caps.** A buyer email may hold at most **3** open cash-on-delivery orders
  (`settings:codMaxOpenPerBuyer`). One client network may hold at most **20**
  (`settings:codMaxOpenPerClient`): carrier and office NAT put many honest buyers behind one
  address. A store behind an extra proxy in front of Cloudflare sees every buyer at the proxy's
  address, so all its buyers share one network and the per-network cap trips at 20: raise it or
  set it to 0 there. One order may hold at most **10** physical items
  (`settings:codMaxUnitsPerOrder`, 0 to 1000), so one unpaid order cannot take a product's whole
  stock off sale for the auto-cancel window.
  "Open" means `awaiting_payment` or `shipped_awaiting_payment`; `0` means no cap. The
  per-network cap counts only `awaiting_payment`: a shipped order is never auto-cancelled, so it
  would hold a shared network's slot until it is marked paid. Over a buyer or network cap,
  checkout refuses the order and asks the buyer to pay another way. Over the items cap, it asks
  the buyer to order fewer items for cash on delivery. Two orders placed at the same
  instant can both pass; the per-IP write limit bounds that.
- **Which cap refused a buyer.** The buyer's message is the same for both open-order caps (it
  never says they have orders open), so the store tells you instead. The **Cash on delivery**
  group in Store settings shows the last refusal: "Cash on delivery: last refused by the cap on
  unpaid orders per network at 2026-12-02 10:15 UTC" (or per buyer email, or both), from the
  plugin kv record `state:codLastCapRefusal`. The record is rewritten at most once a minute
  per isolate for the same cap(s) and never expires, so its time can be up to a minute old.
  Saving the Cash on delivery settings deletes it, but right after a save the line can be
  missing, or can still show a refusal from just before the save, until the next refusal is
  recorded or the next save. The worker log has a line for every refusal,
  `[domain] cash on delivery refused OFFLINE_ORDER_LIMIT: the per-network cap fired`, with the
  open counts and the caps (`byBuyer`, `perBuyer`, `byNetwork`, `perNetwork`); in a Cloudflare
  deployment, find it in the worker's logs (`wrangler tail`, or Workers Logs). Neither records
  the buyer's email or the network. A per-network refusal on a store that sells to mobile
  buyers often means a carrier's IPv6 /48: carriers hand each phone its own /64 from a shared
  /48, so 20 unshipped orders from one carrier refuse its next buyer. If honest buyers are being
  refused, raise **Most unpaid orders per network** (up to 100) or set it to 0, and save. A
  per-buyer refusal is one email's own unpaid orders: raise **Most unpaid orders per buyer
  email** only if your buyers really do keep more open.
- **Orders list.** A cash-on-delivery order carries a "Cash on delivery" badge, and the Status
  filter's **awaiting payment (COD)** lists the orders still waiting for their cash.
- **Refunds.** Return the cash yourself, then record it in **Money → Refunds**. That records a
  manual refund; Otta moves no money for cash on delivery. **Cancel order** on a paid
  cash-on-delivery order is refused until it has been refunded.
- **Turning it off** stops checkout offering it. Orders already placed with it are unchanged and
  can still be marked paid, shipped, cancelled or refunded.

## 4. Egress and `allowedHosts`

The plugin's only egress is `ctx.http.fetch`, gated by the descriptor's `allowedHosts`
allowlist (capability `network:request`). That allowlist is resolved at **build** time
(`packages/plugin/src/manifest.ts`, fed by `sites/staging/astro.config.ts`) and contains:

| Host | When |
|---|---|
| `api.stripe.com` | always |
| each host in `OTTA_EXTRA_ALLOWED_HOSTS` | when set (see below) |

No email host: email is not plugin egress. It goes through the host's `ctx.email`
(capability `email:send`, [ADR-0031](./adr/0031-email-through-emdash-host.md)), and the
EmDash email provider makes its own requests under its own allowlist. The only
deployment-supplied hosts are the operator extras below.

**Extra hosts: `OTTA_EXTRA_ALLOWED_HOSTS`.** A comma-separated list of hostnames to add to
the allowlist, read from the shell env, then `sites/staging/.env`, at
**build** time, e.g. `OTTA_EXTRA_ALLOWED_HOSTS=api.example.com,hooks.example.org`.
Nothing in Otta calls an extra host today: the plugin's own `ctx.http` calls go to
`api.stripe.com` only. The variable is for a deployment that adds code calling out through
the plugin's `ctx.http` (a fork or a later integration); leave it unset otherwise.
Entries are trimmed and lowercased, empty entries are dropped, duplicates collapse, and
the order is stable (Stripe, then extras as given). Each entry must be a public DNS hostname:
letters, digits and hyphens in dot-separated labels, with at least one dot. These **fail the
build** with an error naming every refused entry, so a typo is loud rather than silently
ungranted:

- a wildcard (`*`, `*.example.com`), or anything with a scheme, port, path or userinfo;
- an IPv4 literal (including hex forms such as `0x7f.0.0.1`) or an IPv6 literal;
- a single-label name (`localhost`, `intranet`);
- `localhost`, `local`, `internal`, `localdomain`, `home.arpa` and `lan`, and any name
  under them (`app.localhost`, `printer.local`, `metadata.google.internal`,
  `localhost.localdomain`, `nas.lan`);
- the wildcard-IP DNS services `nip.io`, `sslip.io` and `xip.io` and any name under them
  (`127.0.0.1.nip.io`), and the loopback names `localtest.me` and `lvh.me` and any name
  under them (`app.lvh.me` resolves to 127.0.0.1);
- any Stripe host other than `api.stripe.com`, above all `js.stripe.com`, which is loaded
  by the buyer's browser and is never plugin egress
  ([ADR-0012](./adr/0012-storefront-checkout-loads-stripe-elements-in-the-browser.md) §3).
  Listing `api.stripe.com` itself is a harmless no-op: it is always granted.

This is a **build-time sanity check against obvious mistakes, not SSRF protection**: any
public name can resolve to a private address. The capability stays `network:request`
(never `network:request:unrestricted`), and the runtime protection is EmDash's egress
check, which validates the resolved IP and blocks private, loopback and metadata addresses
whatever is listed here (the Worker deliberately runs without
`global_fetch_strictly_public`, §2.4). Listing a host means
trusting its DNS: EmDash validates the resolved IP and `fetch` then resolves again (a
DNS-rebinding window), and no platform flag backs this up. Allowlisted hosts, extras
included, also become allowed image sources in the plugin admin UI (EmDash behaviour for
`network:request`, already true for Stripe).

Stripe traffic goes through the same gate: `@urumi.ai/otta-payments-stripe` would default its
transport to `globalThis.fetch`, but the plugin constructs the live gateway with
`ctx.http.fetch` (`packages/plugin/src/payments/stripe-wiring.ts`) —
so the allowlist is the perimeter for `api.stripe.com` too. This
closes the caveat recorded in
[ADR-0020](./adr/0020-one-deployable-plugin-owns-commerce-truth.md) §2.

All of these are third-party hosts on the public internet. The Worker runs without
`global_fetch_strictly_public` (§2.4), so a URL on the site's **own** Cloudflare zone would
reach that zone's origin directly, skipping its Workers routes and security settings — keep
every allowlisted host (each `OTTA_EXTRA_ALLOWED_HOSTS` entry) off the site's zone.

Because it is build-time, adding a host means a rebuild and redeploy — a Settings edit
alone cannot widen it. That is deliberate: the allowlist is the perimeter, and an operator
editing a text field should not be able to move it.

## 5. Operations & scaling

**Cron.** The **site's** Cron Trigger is `* * * * *` — that drives the host's cron
*executor*, which claims due rows from its own task table. The **plugin** registers one task,
`commerce-sweeps`, also due every minute (`* * * * *`); the executor fires the plugin's `cron`
hook when it comes due. One task drives all sixteen sweep legs: they share a store composition
and a clock, and splitting them would only put sixteen rows in contention on the same documents. The
nine scan legs (`sku-transfers`, `order-sku-index`, `reporting-heal`, `coupon-orphans`,
`coupon-recount`, `stranded-holds`, `product-orphans`, `prune-carts`, `product-reconcile`) and the
sign-in challenge prune run at most every fifteen minutes inside that task (`product-reconcile`
checks every fifteen minutes but starts a new pass only once a day on Free, every six hours on
Paid — see below) (housekeeping: the scans read a page budget
of a collection per run); a scan cut short by the budget carries on next tick until its pass is done.
`prune-carts` (#39) deletes each cart that is active, has no lines, owes no hold work, was handed
off to no order, and has not been written for 30 days (the cart cookie's lifetime), together with
its `cart_create_keys` record. It pages the active carts at most once a day (its kv cursor,
`cron:sweep:cursor:prune-carts`, records when the last pass finished) and deletes at most 50 carts a
run. A run that reaches 50 is stamped and carries on at its next fifteen-minute cadence, not the
next tick (it gets no second run in the tick either). Above a budget of 50 (Workers Paid) the 50
counts every run since the leg was last stamped, runs its share cut short included, so a backlog
drains at most 50 carts a quarter hour. At a budget of 50 or less (Workers Free) it also deletes at
most **300 carts a UTC day** (counted in the same cursor); once that is reached each cadence run is
one kv read until the UTC day turns.
A replay of a cart-create, rotation or re-currency key that hands out a fresh cookie also moves the
cart's `updatedAt`, so no cart cookie outlives its cart's window. A cart is never deleted while an
`order_keys` record names its storefront checkout (`checkout:<cartId>`); a headless client that
checks out under a key of its own is not recognised by that guard (such a cart is still kept by
having lines, or by being checked out). Known residuals, left as follow-ups:
- **Legacy key records.** Carts minted before this release do not record their create key, so
  their `cart_create_keys` record, if they have one, stays behind; a late replay of that key
  re-creates the cart empty, now recording its key, and a later pass prunes both.
- **`cart_mutation_index` locators.** A pruned cart's mutation-key locators are not deleted (one
  key can be shared by many carts through a cached page, so a safe delete costs a read and a
  guarded delete per key). A locator whose cart is gone already answers "no record".
- **Digital-only carts.** A cart holding only digital lines (no hold) is never empty, so it is
  never pruned, and no other sweep removes it.
- **Carts replaced by a currency switch.** `replaceStaleCurrencyCart` releases the old cart's holds
  but keeps its lines, so that cart is never empty and never pruned.

**Draining a backlog writes rows.** Each declared index is an expression index over the whole
shared `_plugin_storage` table (see "Deploying it builds one index" below), so every row carries an
entry in each of Otta's declared indexes, plus the table row, its composite primary key's autoindex
and the host's own list index. Otta declares **50** indexes (counted by
`storage-index-sync-cost.test.ts`), so writing or deleting one row is about 53 rows written on D1
(50 + the table row + the autoindex + the list index), before any other plugin's indexes; the MCP
add-on's audit log adds a 51st, so 54 with it. A pruned cart deletes two (the cart and its
create-key record), about 106 (2 × 53). That is why a Free budget caps the drain at 300 carts a
day: about 31,800 rows written (300 × 106), under a third of D1 Free's 100,000 a day, which once
spent fails every write (add-to-cart and checkout included) until the UTC reset. A store with N
abandoned carts on its first day drains them in about N / 300 days on Free. On Workers Paid (a
budget above 50) there is no daily cap (D1 bills rows written per million and has no daily
ceiling). There the leg deletes at most 50 carts a cadence, counted in its cursor across every run
since it was last stamped. The leg's share stops a run sooner (about two dozen carts at the Paid
preset, 600); that run goes again in the same tick's second pass, on what the tick has left, or the
next minute, with only what is left of the 50. So a backlog drains at most about 4,800 carts a day
(96 fifteen-minute cadences of 50), about 508,800 rows written (4,800 × 106), idle or under load.
That holds when one tick, second pass included, reaches the 50 (an idle store at the Paid preset
does) and the cadence then restarts about 15 minutes later (the stamp is the tick's own time, so 15
or 16). When other legs use the tick and the second pass cannot finish the 50, the cap lands a
minute or two later and a day drains about 4,000–4,500. The cap is fixed, not scaled to the budget:
a Paid store with N abandoned carts drains them in N / ~4,500 days, and one whose abandoned-cart
inflow exceeds ~4,500 a day never clears (a 500,000-cart backlog takes over 100 days). A code
change raising `ABANDONED_CARTS_PER_RUN` is the lever (it is a constant, not a setting, and also
Free's per-run cap and the overlap overshoot), at about 106 rows written a cart. These figures are
derived from the index model, not measured on D1. Overlapping ticks can pass the day's cap, or a
cadence's, by one run (50 carts) per overlapping tick.

The cap keys off the **Background work per minute** setting, not the plan: 50 or less (every
budget Workers Free can run) counts as Free. So a Workers Paid store left at 50 or below is capped
at 300 carts a day too (choose the Paid preset to drain faster). A Free store that abandons more
than 300 empty carts a day never fully catches up; the rest wait their turn, untouched.
`product-reconcile` has a daily cap of its own on Free (200 repairs and a reserve of 30
deactivations, about 33,400 rows written; see "Rows written, and the daily repair cap" below), and
so does the Reports backfill (#572, below). All three together write about 81,000–86,000 rows a
day, which leaves about 14,000–19,000 for the store's traffic and the sweep's own cursor and
tick-state writes (about 480–600 rows a day on an idle store, up to about 1,540 while interrupted
adds keep the cart scan moving; see "The sweep's bookmarks" below).

`stranded-holds` is a one-off repair (#631): it reads the inventory until one whole pass releases
nothing, then records `done` in its kv cursor (`cron:sweep:cursor:stranded-holds`) and costs one kv
read a run from then on. Deleting that key starts it again. `coupon-orphans` waits at an order that is
past its hold until it expires, but only for an hour. Then it goes on to the others, keeps that order's
coupon use, and logs `coupon-orphans ANOMALY` with the order ids as it runs, until they expire or are
paid (#643). An `expiring order` line for the same id says why its expiry fails. Without one, the order
is waiting its turn in an expiry backlog, or for its payment to be withdrawn. `coupon-recount` sets a
coupon's use count back to the uses its redemptions hold when the two disagree (a release cut
between its delete and its decrement leaves it one high); it corrects only on a second look, at
least ten minutes after the first (each run rechecks the coupons it saw drift before walking on),
that finds the same drift with the counter untouched, and logs each correction by coupon code and
id. **Deploying it builds one index.** It counts a coupon's redemptions by state, through a new
`(couponId, state)` index on `coupon_redemptions`. EmDash builds a declared index as an expression
index over the whole shared `_plugin_storage` table, on the first scheduled tick after the deploy
(since 1.5.0, or the first non-GET Otta request, if sooner), wherever its index sync can finish: on
Workers Paid and on Postgres. On Workers Free under EmDash 1.5.x it cannot, and the build never
completes (see "EmDash's index sync cannot finish on Workers Free" below); what follows about
build cost applies where it does. On D1 that writes about one index row per plugin-storage row, every plugin's rows included,
and counts against the daily rows-written limit (100,000 on Free); on Postgres the plain `CREATE
INDEX` holds writes to that table until it finishes. A large store on Workers Free should deploy
well clear of its daily write ceiling (early in the UTC day, not after a sale), and a large
Postgres store at a quiet hour.

**Deploying #652 (Otta `0.3.0`) renames three indexes, and on Workers Free it needs a step from
you.** On `coupon_redemptions`, the lone `couponId`, `orderId` and `idempotencyKey` indexes become
the composites `(couponId, holdsUse)`, `(orderId, holdsUse)` and `(idempotencyKey, holdsUse)`.
Before it, releasing an order's coupon uses (on its cancellation or expiry, or one redemption by
id) read every redemption in the store: with 300 other redemptions on Miniflare D1, 307 rows read
per lookup, against 1 after. The count stays at 50 indexes, but EmDash 1.5.x checks tracked index
NAMES, so a fully indexed `0.2.0` store pays the full re-sync on its first request (147 queries:
the 141 above plus dropping and untracking the three old indexes). On Workers Paid that finishes
once and the check is one query again. **On Workers Free it never converges:** the sync reaches
`coupon_redemptions` only at about its 74th query, the 50-query cap cuts it off first every
time, nothing it tracks changes, and every Otta request of every new isolate (all of them are
POSTs: product pages, carts, checkout, Stripe webhooks) answers `503 STORAGE_INDEXES_NOT_READY`
indefinitely, while each cron tick spends its allowance on the same failed sync. Take one of the
two routes in [`UPGRADING.md`](./UPGRADING.md) ("Otta 0.3.0 renames three coupon indexes"): a
Workers Paid window for the deploy, or the three renames applied before the push with
`wrangler d1 execute --remote`. The second suits only a store with about 30,000 plugin-storage rows or
fewer, because the three builds write about three rows per plugin-storage row (every plugin's rows
included) against Free's 100,000 a day.

**Deploying the Reports month cache (#572, [ADR-0041](./adr/0041-reporting-month-cache-and-product-lines.md))
builds three indexes and starts a backfill.** `reporting-heal` lists the days whose top-products
lines need building by a new `(productsDirty, date)` index on `reporting_daily`, counts a month's
unstamped claims by `(appliedAt, date)` on `reporting_applied`, and reads `reporting_monthly` by
`month`. EmDash builds all three on the first scheduled tick after the deploy, like the coupon
index above, and like it only where the index sync can finish (not on Workers Free under EmDash
1.5.x): about three rows written per plugin-storage row, every plugin's rows included. A store
with 30,000 rows writes about 90,000 on that tick. **Past about 33,000 plugin-storage rows the
index build alone exceeds D1 Free's 100,000 rows written a day.** Once it does, every write fails
until 00:00 UTC, and the build does not finish. EmDash retries the build once per new Worker
process, so a store of 100,000 rows can hit the limit several days running. The held day below
is the UTC day of the first tick that sees the layout, not of the build: a deploy just before
00:00 UTC can have a request start the build's expensive first pass that day and the first tick
land after midnight, so the held day is the day after it. A store that size on Free should move
to Workers Paid before this deploy: the hold below covers only one of those days (the held day),
and on every other day the three capped legs run beside the build. Every later plugin-row write
then costs three index rows more (about 53 rows in all). **Whatever its size, a store on Workers
Free cannot finish this build under EmDash 1.5.x**: see the next paragraph.

**EmDash's index sync cannot finish on Workers Free.** Under EmDash 1.5.x, a release that changes
an Otta index, a new store's first boot, and possibly the upgrade to 1.5.x itself (below) need
Workers Paid. The first non-GET plugin request of each new Worker isolate checks the plugin's
storage indexes before it runs (the storefront sends every Otta route as a POST, reads included,
so this is the first product page, cart, checkout, payment webhook or admin action), and so does
every scheduled tick (twice a tick) until a check succeeds. The check is one D1 query, but **only
when `_plugin_indexes` already tracks every index Otta declares** and none it no longer declares.
Otherwise EmDash re-syncs **every** collection the plugin declares: one `SELECT` per collection,
then a `CREATE INDEX IF NOT EXISTS` and an upsert into `_plugin_indexes` per index, existing ones
included. For Otta's 40 collections and 50 indexes that is **141 D1 queries** (144 with the MCP
add-on's audit log; 142 for a release that adds one index, 140 for one that drops one), against
Workers Free's cap of 50 per invocation, which the sync shares with whatever the invocation ran
before it. On Free the sync is cut off at or before the 50th query each time and starts again from
the first collection on the next attempt, so it never finishes: every state-changing Otta request
of every new isolate answers `503 STORAGE_INDEXES_NOT_READY` (product pages without price or
add-to-cart, carts that look empty, webhooks Stripe keeps retrying), and each tick spends its query
allowance on the sync before Otta's sweep runs. That holds for a store of any size, and for a
**new store**, whose indexes are all missing.

**An existing Free store may be partly indexed already.** EmDash 1.3.x ran the same full sync,
under the same cap, once per Worker process at the end of a scheduled tick, after the cron work
(`syncPluginStorageIndexesOnce`), and it did not block requests: a missing index only made queries
slower. So on Workers Free it most likely got through only the first few collections each time,
and `_plugin_indexes` holds fewer than Otta's 50. Its names are the same under 1.5.0 (both name an
index `idx_plugin_otta_<collection>_<fields>`, and every Otta name fits in 63 characters;
`storage-index-names.test.ts`), so a store whose `_plugin_indexes` does track all 50 upgrades to
1.5.x at the one-query cost. One that is short hits the full re-sync on its first request after the
upgrade, and on Free that never finishes. [`UPGRADING.md`](./UPGRADING.md) ("EmDash 1.3.1 to
1.5.0", step 2) shows how to count the tracked indexes before upgrading, and what to do if they are
short.

So: before deploying a release whose notes say it changes an Otta index, before the first boot of
a new store on an EmDash 1.5.x release, and before upgrading a store whose count is short, move the
account to Workers Paid (1000 queries per invocation). Once a request has synced the indexes (the
count reaches 50, or 51 with the MCP add-on), the check is one query again, and the store can go
back to Free until the next release that changes an index.

How this was measured: `packages/plugin/test/storage-index-sync-cost.test.ts` runs the installed
EmDash 1.5.0's own `syncDeclaredStorageIndexes` (from its source, with the runtime's gate restated
and pinned as source text) against a real migrated SQLite database, counts every statement it
sends, replays it under a 50-statement cap to show it never completes, and starts it from a partly
indexed database to show the gate then re-syncs everything. The 1.3.x behaviour is read from
EmDash 1.3.1's source (`src/emdash-runtime.ts`, `src/plugins/storage-indexes.ts`). **None of this
was measured on a real Workers Free account or store**, and how many indexes a real 1.3.x Free
store tracks is not known: confirm both (`wrangler tail` on a fresh Free deploy, and the count in
UPGRADING.md on an existing one) before releasing `0.3.0`. The cap is Cloudflare's documented D1
limit (§5 "The plan this assumes").

**On Workers Free (a budget of 50 or less) the deploy day is held.** (It was written for an
index build that finishes. Under EmDash 1.5.x one cannot finish on Workers Free (above), so the
store should be on Workers Paid for that deploy. The hold follows the sweep's budget setting, not
the plan: a store that moves to Paid only for the build and keeps the Free preset is still held
that day, which leaves the day's rows written to the build as intended.) The first tick that sees a new
index layout records that UTC day in the sweep's tick state (`cron:sweep:cursor:state`). That day
the three capped legs spend no allowance: the Reports backfill builds no new day, `prune-carts`
deletes no cart and `product-reconcile` makes no repair, and each waits its cadence.
`reporting-heal` still rebuilds the days and months whose orders moved, and walks the closed day, as
on any day, and the verifier still re-checks clean months and rewrites one that has drifted (its day
re-check waits for the next day); those are few. The rest of the day's rows written are left to the
index build and the store's traffic. Only that one UTC day is held: a build that runs past 00:00
UTC, or fails and is retried on a later day, is not. A store with no tick state yet (a fresh
install) has no Otta rows to index and is not held; the build still writes an index row for each of
other plugins' rows in `_plugin_storage`.

From the next UTC day the backfill builds at most **100 days a day**, newest first: about 21,000
rows written in two currencies, 16,000 in one. It goes back 800 days at most (the 400-day custom
range and its previous period). Day documents only exist from the release that introduced them
(about 2026-09-07), so a store upgrading now has about 55 of them: one capped day. A store with a
year of them would build its trailing year in about four days, and 800 days in about eight. Until
a day is built, a report reads that day's orders, as it did before #572. So long periods cost more
queries, and can still be refused on Free, until the trailing year is built. Older days are always
read from their orders. On Paid there is no daily cap and no held day; the backfill builds up to
ten days a run, most minutes, while it has work. **On Free, deploy right after 00:00 UTC**, and
never after a sale. A large Postgres store should deploy at a quiet hour.

Each refresh run lists the days still to build in two queries, the dirty days and the never-built
ones, through the `(productsDirty, date)` index. So it reads those days (any older than 800
days too, which it then leaves out) and not the built ones. In a store where that index is not built
yet, each of the two reads every day document the store has, one per currency per day, through the
`date` index. That counts against rows read (5 million a day on Free), not rows written. A day
the sweep can never build in one tick is marked unbuildable, logged once as `reporting <day>: too
many orders to build its top-products lines`, and read from its orders from then on. On Free that
is a current-shape day of more than 500 orders. A legacy-shape day (stored before the guarded
rollup) also reads its claims, two or three per paid order, so on Free it is one of more than about
100 orders: its order and claim pages together past four. A day whose build keeps running out of
room though given the most a tick can is marked the same way after three runs in a row (a legacy
day still absorbing its claims gets as many more runs as that takes). A day that only runs short
because other legs used the tick is passed over until a tick has room for it, and the leg reports
itself deferred, so it moves to the head of a later tick. A run that passes a day over still logs
the days it built behind it (`[otta] cron sweep reporting-heal 2 (more next tick)`). Deferred long
enough, the leg warns `has been deferred N ticks in a row, the last because it ran and passed work
over (too little room left for its next unit)`, not `— the tick's budget is not reaching it`, the
warning of a leg the budget never reached.

`product-orphans` soft-deletes a
commerce row whose CMS product is gone (deleted or in the trash) when the delete hook's own
soft delete was lost. It reads each live row's document through `ctx.content` (the
`content:read` capability already declared) and is built for a CMS read that LIES: on the
sandboxed path EmDash's bridge answers `null` for any D1 error. The gates, in order:

- **The CMS must list at least one product** in each run, or the run judges nothing.
- **A missing document is re-read twice on the spot.** A row that misses and is then FOUND by
  a re-read proves the host is answering "missing" for documents that exist. One such
  contradiction makes the whole run FLAKY: it records no strike, wipes the strikes of every row
  it read, and moves the walk past them. A real deletion misses on every look of every pass, so
  it never looks flaky.
- **A miss counts as a strike only in a run that read some other document successfully.** If
  nothing on the page was found, the run reads the product the list returned, and a `null` there
  is treated as an outage.
- **The row is tombstoned on the third strike,** each strike from a run at least fifteen minutes
  after the last. Any read that finds the document wipes its strikes. A list or canary trip
  wipes all strikes.
- **Strikes expire** after seven days, or four full passes when a pass takes longer, so a
  catalog whose pass outlasts a week (roughly 30,000 products on Free) still reaches the third
  strike.
- **Limits:** at most five tombstones a minute, a failed read never counts, and rows younger than
  fifteen minutes are not read.

Each of those stops logs a `cron sweep product-orphans` error line. Measured on an otherwise
idle store, a pass over a 1000-product catalog takes about 350 ticks (about six hours) on the
Workers Free preset, and about 7 on Paid. An orphan is tombstoned on the third pass that finds
it: on Free, a 1000-product catalog's orphan went after about 900 ticks, and worst case it is up
to about eighteen hours. The leg has no deadline, so it is never promoted ahead of other legs
by aging.

`product-reconcile` (#95) repairs a commerce row whose content sync was lost — every content hook
is fire-and-forget, and since publish atomicity a save of live content sends nothing, so a lost
publish no longer heals on the next save. It walks the CMS `products` collection through
`ctx.content` (`content:read`, already declared), a hundred documents a page behind the host's own
cursor (kept in `cron:sweep:cursor:product-reconcile`), reads each page's commerce rows, and
nominates every **published** document whose row is missing, behind the content's `updatedAt`,
carrying a different title, inactive, or out of step with the variant repeater, and every active
row whose document is **not** published (a lost unpublish). Each nominated product is then
repaired from a fresh read of its row and then its document: the publish hook's own sync (title,
activation, variants) from the live content — which is what `ctx.content` returns: a pending draft
lives in its revision, not the content columns — or a deactivation. Reading the row first means a
publish or unpublish landing mid-walk is never overwritten with a stale page. It never activates
a product its document read did not show published, never writes an unpublished product's title,
never touches a tombstoned row, never overrules a newer lifecycle event (every flip is
watermarked), writes no commercial field and touches no order.

One window is left: a merchant unpublish (or republish) landing between the repair's document read
and its activate (or deactivate) finds the row not yet flipped, so the hook's own flip is a no-op,
and the repair's flip then leaves the product wrongly buyable (or wrongly unbuyable). So every
repair is **checked** on the product's next visit — later in the same tick when the budget allows,
else the next tick the leg runs — by the same row-then-document read: a repair that held is
counted then; a document that moved meanwhile is repaired again at its own watermark; a repair
that did not hold on an unchanged document is logged as an anomaly ("attempted and is still out of
sync"), never as re-synced. The wrong state lasts until that visit, not until the next pass. The
row-then-document ordering assumes both reads see the primary database (one D1 session); it must be
revisited before D1 read replication (#490) is enabled. A product leaves the nominated set once its
repair is checked or has failed, so a repair that cannot hold never pins the walk; one cut short by
the tick's query ceiling three runs in a row is stepped past and logged. Either is tried again on
the next pass.

**Rows read, and the pass interval.** A pass is cheap in queries but not in D1 *rows read*:
EmDash's `ContentRepository.findMany` runs an unbounded `COUNT(*) … WHERE deleted_at IS NULL` over
the whole collection beside every page, so a pass over N products reads about
**N·⌈N/100⌉ + 2N rows** (the counts, the pages, the commerce rows), plus a handful per product
repaired. Each page is listed **once a pass**: a pass the budget stops part-way keeps the page's
nominated products in its cursor document and resumes them by id, so the count is not paid again
per tick of a long repair. For an in-sync catalogue:

| Products | Rows read a pass | Share of D1 Free's 5M rows/day at one pass a day |
|---:|---:|---:|
| 1 000 | ~12 000 | 0.2% |
| 3 000 | ~96 000 | 1.9% |
| 5 000 | ~260 000 | 5.2% |
| 10 000 | ~1 020 000 | 20% |
| 20 000 | ~4 040 000 | 81% |

**Above about 15 000 products, do not run the Free preset's interval on Workers Free**: one pass a
day of 20 000 products reads about 4 million of the 5 million rows D1 Free allows, leaving the
storefront almost nothing. Move the store to Workers Paid (and the Paid preset), or keep the
catalogue on Free below that size.

So passes are spaced **from the start of one to the start of the next**: 24 hours on Workers Free
(any background-work setting below the Paid preset), 6 hours on Workers Paid. On Free, six-hourly
passes of a 10 000-product catalogue would read four fifths of the day's allowance — and past it
every D1 query (storefront, checkout, admin) fails until the UTC reset. On Paid, D1 includes 25
billion rows read a month, so four passes a day are noise. Between passes the leg reads only its
cursor document, every fifteen minutes. A pass that runs long cannot pull the next one closer, and
an unfinished pass resumes every tick until it ends.

Costs in queries: an in-sync page costs seven (the list's four, two row reads of fifty ids each —
D1's 100-parameter bound — and the cursor write), and no commerce writes. Every visit to a
nominated product reads five (recording the attempt, the row, the document); a repair adds the
sync's six writes (eleven in all) or a deactivation's two (seven), and the visit that checks it is
the five reads alone. The leg only starts when its floor fits — the entry's seven queries (the
cursor read, the list, the row reads) plus one repair's eleven, of the roughly twenty-eight a Free
tick can spend — so on a busy Free store, where the customer-facing legs take most of each tick,
repairs run only on the quieter ticks. Measured on Free with the cursor's reads and writes counted,
107 drifted products healed in 335 ticks — about 460 repairs a day at the leg's own pace — so a
catalogue-wide outage of 1000 products would take a little over two days; on the Workers Free
preset the daily cap below holds it to 200 a day, about five days. "Publish changes" repairs a
product at once.

**Rows written, and the daily repair cap.** By the same index model as "Draining a backlog writes
rows" above, every `_plugin_storage` document write is about 53 rows written (50 declared indexes
plus 3), and a repair's sync is about three document writes (the upsert, the activate, the
variant write) plus its SKU claims — about **159 rows written a product** (3 × 53). At the leg's
own pace (about 460 repairs a day) a first install over an existing catalogue, where every product
has no commerce row, would write about 73,000 rows a day for days on end, which beside
`prune-carts` and the store's own traffic passes D1 Free's 100,000 a day, after which every
write fails until the UTC reset. So on the Workers Free preset the leg makes at most **200 syncs a
UTC day** (counted in its cursor document): about 31,800 rows written (200 × 159).

The count is kept in thirds of a repair: a sync spends three, a lost unpublish's deactivation (one
document write against a sync's three) spends one. Syncs stop at 600; deactivations may also spend a
**reserve of 30** above it that no sync can touch, so a day the syncs spent in full — every day of a
large first install — still deactivates up to 30 lost unpublishes. The reserve adds at most about
1,590 rows written (30 × 53), so the leg's daily bound is about **33,400** (31,800 + 1,590). A lost
unpublish leaves a withdrawn product on sale, where a lost publish only leaves one off sale, so a
page's deactivations also go before its syncs. Only a repair's writes count — not the visit that
checks it, not a product found in sync, not one its own hook synced first — and the count is kept
when the tick's query ceiling stops a run part-way through a repair. The cursor document also keeps
the count in whole repairs, rounded up, which is what a release from before #664 reads: a same-day
rollback stops at the cap rather than counting the day again.

Once no sync fits, the walk holds its page: the pass keeps its start, its page and its nominated
products and carries on after 00:00 UTC, so nothing is skipped. While it is held and a deactivation
still fits, the leg **scans for lost unpublishes** in a separate lap: it lists the catalogue from
the top, one page at a time, reads each page's commerce rows and deactivates only a product whose
row is active while its document is not published — on a page ahead of the walk or behind it. A
scanned page costs what a walked page does (seven queries: the list, two row reads, the cursor
write) and writes nothing else. A lap runs at most once per pass interval (24 hours on Free), and
its place persists across ticks and days; a cursor the CMS no longer accepts restarts it from the
top. When the lap has nothing left to do the leg is stamped and runs only at its fifteen-minute
cadence (one kv read, and the checks of the day's last repairs). A tick whose only news is the lap
listing its next page is not logged: no `cron sweep used …` line and no leg line, unless the lap
deactivated something or another leg has news.

**The lap's reads.** A capped first install therefore pays **a full pass of reads every day** it is
capped: about N²/100 + 2N rows read (the rows-read table above), on top of the walk's own few pages.
That is about 1 million rows a day at 10,000 products (a fifth of D1 Free's 5 million) and nears the
whole 5 million at about **22,000 products** — the same ceiling as one pass a day, and the same
advice: above about 15,000 products, move to Workers Paid.

A first install over N products therefore heals in about **N / 200 days** on Free (a 1 000-product
catalogue in five days; "Publish changes" repairs any one product at once), and the Settings page
says so beside the **Background work per minute** choice while it is at 50 or less. On a capped day
a lost unpublish is found by the lap in progress or, if the lap has already passed its page, by the
next one, a pass interval later; on a day the cap does not hold the walk, the walk itself finds it.
So a withdrawn product is off sale within about a pass interval **plus the time the lap (or the
walk) takes to reach its page**. At the Free preset's default of 30 queries that time depends on the
rest of the housekeeping: the leg's start alone is 18 of the 30, so behind another housekeeping
leg's walk — a long `product-orphans` pass on a large catalogue — it runs only one tick in four
(it goes first among the housekeeping once passed over for three ticks), and a lap of P pages
then takes up to about 4·P minutes (about seven hours at 10,000 products) rather than a page or
two a minute. A backlog in the legs a customer waits on (expiries, emails, cancels) comes first and
delays it further while it lasts.
On a day the syncs spent, what the lap finds is deactivated at most **30 a day** (the reserve); any
more stay nominated at the lap's place and are deactivated the next day, from the new day's
allowance. On Workers Paid there is no daily cap.

Together the three capped legs bound the sweep's **daily rows written on Free** at about
81,000–86,000 (81,090–86,390): `prune-carts` about 31,800 (300 carts), `product-reconcile` about
33,400 (200 syncs and the reserve of 30 deactivations) and the Reports backfill about 15,900–21,200
(100 days of three or four writes). That leaves about 14,000–19,000 (13,610–18,910) of D1 Free's
100,000 for the store's own traffic (carts, checkouts, orders, admin edits) and the sweep's own
cursor and tick-state writes (about 480–600 on an idle store). On the deploy day of a new index layout none of the three spends its
allowance (see "Deploying the Reports month cache" above). All three caps key off the **Background
work per minute** setting the same way — 50 or less counts as Free — and all three are derived from
the index model, not measured on D1. Overlapping ticks can pass the day's repair cap by at most one
run's repairs.

What it does not repair: a **leaked price** from before PR 1b (the sync carries no commercial
field and the published content holds no price to compare against — re-price it in Pricing &
inventory), a **leaked title written under the save key the live content derives** (a pending
pre-fix draft at the same `updatedAt` and `version`: the upsert would replay it as a no-op, so
none is sent — publishing the product again repairs it), and a **variant orphaned by a leaked
draft** that the live repeater still declares (the orphan carries the draft's newer watermark and
a declare resurrects only on a strictly newer one — publishing the product again brings it back).

Logs: a product with no commerce row at all — every product, on a catalogue published before the
plugin was installed — is a first sync, logged at info. Any other repair logs a
`cron sweep product-reconcile` warning naming the product and why ("a lost publish sync", "a lost
unpublish"); the leaked-title case above is said once a pass at info; reaching the Free daily
repair cap is said once a day at info (by the run that leaves no room for another sync); a failed or no-op repair logs an error.

**A dense block of real orphans is struck out like any rows,** five a minute at most. An example
is a bulk delete of an import whose hooks were all lost. Measured with every read truthful:
- 60 products, with 20 adjacent orphans plus one more, were all tombstoned by tick 123 on Free
  and tick 34 on Paid.
- 250 products, with a 40-orphan block and two lone orphans, by tick 379 on Free and tick 41 on
  Paid.

**The residual risk on a sandboxed host:** a CMS database failing reads at random is
indistinguishable from deletions, until a re-read contradicts it. The simulations tombstoned no
live product across 128 seeded cases:
- 40 live products, 360 one-minute ticks, `get` failing to `null` with probability 0.15–0.9,
  alone or with the list failing too, four seeds, both presets;
- 250 live products with p straddling 0.2–0.35, at 0.5 and 0.9, and in twenty-minute bursts
  (0.6/0.25, 0.9/0.3), three seeds, both presets.

That is seeded PRNGs and one independent-failure model, not a proof. A host that returned `null`
for one specific live document on every read, while other reads succeeded, would be
indistinguishable from a deletion; nothing in EmDash 1.0.1 is known to do this. The tombstone is final, so
a live product ever struck out that way sells again only once it is duplicated in the CMS (a new
id, and its pricing re-entered).

**While CMS reads are failing, real orphans WAIT.** A flaky run strikes nothing, and every list
or canary trip wipes the strikes gathered so far. So under sustained failures (on Paid, under
any; on Workers Free, even under a list that fails one time in twenty) an orphan may not be
tombstoned for hours, or at all while the failures last. That is the safe direction.

The outbox, the two expiry legs, the
intent-cancel drain and the hold-intent completer run every tick, so on an idle store a
fifteen-minute hold expires within about a minute of its deadline and a queued email goes out
within about a minute.

**Each tick is budgeted — in time and in D1 queries.** The `cron` hook declares a 15 s timeout
(the host stops waiting for a hook after it; raised from EmDash's 5 s default so a slow email
provider's send fits). The tick's budget starts at hook entry: 9.5 s of wall time — waiting on
D1 and the provider, not CPU, so Workers Free's CPU limit is unaffected — and, by default, 30 storage/kv/egress calls (each one D1 query or one
subrequest — see "Background work per minute" below), checked before each leg and before each
unit of work inside one (each hold or order flip, each outbox claim, each scanned page or row,
each reporting day, each pruned challenge). The expiry legs' candidate lists are bounded by a
count and stopped by the budget too, and never offer a lapsed hold that can no longer be expired
(so a few such holds cannot block the live ones behind them). The counter enforces a ceiling with
a bounded commit window. A leg refused at the ceiling is logged by name as
`stopped at the tick's query ceiling` and resumes next tick.

**Which leg runs first.** `cancel-intents` first (a due PaymentIntent is withdrawn before
anything else spends the tick), then `expire-orders`, the outbox, `hold-intents` (a paid order's
stock commit) and `expire-holds`, then `late-refunds`, and housekeeping last. Each leg may use
only a share of the tick, never less than one unit of its own work; a leg its share stopped
gets a second go on whatever the other legs left. **No leg is starved**: a leg passed over for
three ticks in a row with work goes to the head of the next tick (right behind
`cancel-intents`), and one passed over for nine goes ahead of even that, once — on Free a hold
expiry does not fit behind an intent cancel at all. Four housekeeping legs with no deadline
(`product-orphans`, `prune-carts`, `coupon-recount`, `product-reconcile`) never jump ahead of
the others; `product-reconcile`, whose start is most of a Free tick, still goes **first among the
housekeeping** once passed over for three ticks — behind every money leg — so a long
`product-orphans` walk cannot hold it off. Three of them (`product-orphans`, `product-reconcile`,
`prune-carts`) also share one turn ahead of `expire-holds`, at most every fourth minute: the one
passed over longest, once it has waited nine ticks and the legs before `expire-holds` have finished
their work. Without it, carts holding many interrupted adds could spend every Free tick on the cart
scan. A tick that did work logs one line naming what each leg spent:

```
[otta] cron sweep used 27 of 30 queries (180ms of 9500ms): cancel-intents 2, expire-orders 14,
  order-emails 8, overhead 3; deferred to the next tick: hold-intents, expire-holds
```

The expiry never flips an order whose payment intent is due and not yet withdrawn: the
withdrawal comes first, in the same tick or the one before. And a provider call is always
recorded. An email is sent, or an intent withdrawn, only with room left for its record, and
the record can finish in a bounded commit window. The same window protects a guarded coupon
release, which checks its room once more right before it deletes the redemption: without enough left
to give the use back as well, it stops there and a later tick frees the coupon. And a single call can
save the cart-prune or stranded-hold bookmark after a ceiling stop.
That window is four calls. A budget keeps back what it has above 30, up to all four, so from 34 up
the window fits inside the configured limit. From 30 to 33 a commit may use the rest of it beyond
the limit when a unit costs more than its estimate. The tick summary reports the actual total. The
worst case for each of those is 34 of Workers Free's 50, leaving 16 for the host.
**If you set a custom budget, keep it at least 4 under your plan's per-invocation limit after the
host's own share.**

A leg the budget did not reach is listed as deferred and runs on a later tick — that is not a
failure, and a backlog (say, hundreds of expired holds after an outage) drains over several
ticks. Five deferrals in a row of the same leg log a warning.

**Interrupted adds.** An add to cart that died before it took stock stays on its cart, because a
retry of it may still take that stock. `expire-holds` looks at such adds again and again: it reads
them, writes nothing to their carts, and saves in the cadence state where it stopped, so the next
tick carries on from there and the holds behind them get their turn. An add still like that a day
after it was started is forgotten: its record is taken off the cart, and no stock moves because it
never took any. So these adds cannot pile up, and an empty cart that held one can be pruned like any
other. If the shopper sends that request again later, it runs as a new add. The saved position
includes the remaining cart IDs from one page.
If older carts becoming due push a saved cart off that page, a budgeted point read
can continue from its saved entry. Work behind the current position gets its
turn when the scan wraps. Free can attempt one hold per admitted tick, so
sustained arrivals can lengthen the wait.

**The sweep's bookmarks.** Each scan's place, the daily counts and the cadence stamps are kept
between ticks in the plugin's `ctx.kv` (EmDash's `options` table), one key each, under
`cron:sweep:cursor:`. The host stops waiting for a slow tick but does not cancel it, so two ticks
can overlap. A tick saves a bookmark only over the revision it read (EmDash's `compareAndSet`), so
a late tick never puts an older bookmark back over a newer one. Its save is dropped, with one
`cron sweep cursor not saved` warning, and is not retried. A bookmark that cannot be **read** is
never taken for "none stored": that would make every scan due at once and start a capped leg on a
new daily allowance.

| Condition | What happens | Recovery |
| --- | --- | --- |
| One bookmark read or save fails | It is logged (`cron sweep cursor read failed` / `write failed`). A scan whose bookmark could not be read fails visibly and does no work. After a failed save the scan's work still counts as done, and some of it may be checked again, which changes nothing. | A failed read: the scan's next fifteen-minute cadence. A failed save: its next run. |
| The cadence state (`cron:sweep:cursor:state`) cannot be read | Orders and holds still expire, and emails, intent cancels and hold completions still run. Every maintenance leg waits, reported as deferred. On Workers Free a late refund may not resume, because it no longer leads a tick; one past the age limit is still handed to a human. The cart scan starts from its first page every tick, so **expired holds behind a long run of interrupted adds may wait**, and their stock stays off sale until then. A failing order's back-off is unknown too, so it may be retried every tick, ahead of others. No daily allowance starts again. | Automatic, from the last saved bookmarks |
| Bookmarks can be read but not saved | Each tick stays within its query budget, but **a daily cap is not guaranteed**: finished work cannot be counted. Scans repeat their last stretch. The cart scan does too, from the place it last saved; once that place is five minutes old it starts from the first page instead, with the same wait for holds behind a long run of interrupted adds. | Automatic once saves work |
| Two ticks overlap | The late tick's count is lost, so a cap can be passed by one run's work. | None needed |
| A release from before this rule is still running beside this one | It saves unconditionally, so it can still overwrite a newer bookmark. A late save from this release loses to it. | Complete once the older version has stopped |
| Ordinary `ctx.kv` calls fail but the conditional ones work | The sweep runs, on the Free preset (the setting cannot be read). | Automatic |

EmDash 1.5.0, the oldest version Otta supports, has the conditional calls. On a host whose `ctx.kv`
lacks them the sweep falls back to plain reads and writes, and logs once per process that
overlapping ticks are not protected.

Reading or saving a bookmark is one query. On D1 a save writes one row, two when it creates the
bookmark, and none when it is lost or nothing changed (read from `meta.rows_written` on local D1,
`cron-bookmark-d1-rows.test.ts`). An idle store on the Free preset saved 482–585 bookmarks a day,
482–594 rows, in a two-day simulation on SQLite, with and without a CMS. With 60 interrupted adds
that never resumed, the cart scan moved on every tick, so the cadence state was saved every minute:
1,524–1,528 bookmarks a day, at most 1,537 rows. That simulation predates forgetting such adds after a
day, so it now describes only their first day. Those runs had no shopper traffic and were not measured
on a deployed store.

There is no second copy of a bookmark, in a document or in memory: while the conditional calls
fail, nothing remembers where a scan stopped.

**Order emails: every timeout counts as an attempt.** Each send gets at most 5 s, or what is
left of the outbox's share of the tick, whichever is sooner — and that limit covers the whole
send, including building the sender; 5 s is long enough for a slow-but-working provider to
deliver. Just before sending, the sweep checks the time again (the claim and the order reads take
time of their own); with too little left it hands the email back untried, due again in 30 s (so a
short tick cannot keep one email at the head of the queue). A send that **times out** counts as
an attempt and is retried on a later tick: `ctx.email` has no idempotency key, so the provider may
have delivered it, and counting it bounds the duplicates a slow provider can cause
([ADR-0031](./adr/0031-email-through-emdash-host.md)). A provider failure counts the same way,
and an email is parked `failed` after five attempts. With **no email provider selected** the
email is handed back without counting an attempt, due again in 5 minutes. There is no admin
action to re-queue a parked email yet (a follow-up); until there is, a parked email is a provider
or configuration problem to fix at the provider, and the customer will not receive that message.
otta's **Settings → Payments & email** shows the provider's last failed send ("last send
failed", its time and a short reason with no recipient address) until a send goes through again;
that clears the line, not the parked emails, which stay `failed`.

**The plan this assumes.** Cloudflare caps one Worker invocation at **50 D1 queries and 50
subrequests on Workers Free** (1000 queries and 10,000 subrequests on Workers Paid; see
Cloudflare's [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). The scheduled event
that runs the sweep also runs EmDash's own executor, scheduled publishing, cleanup and heartbeat,
so by default the sweep keeps itself to 30. Measured on the document store (each storage or kv
call counted once, `cron-leg-costs.test.ts`): an idle tick is **8 queries**; a tick where the
scans come due adds about 17–20 more; one email is about **12** (the claim, the order, the
store-name and sign-in-page reads, the send, marking it sent), plus 1 once per tick that
has an email due, to check the host has not just answered "no email provider", one hold
expired about
**20** with its list on Free, one order expired **13** for a one-line order (22 before the
QA2 fix; a three-line order 23, was 40), one order whose hold bookkeeping needs completing
about 7 plus 7 per extra line. A closed day's first rollup heal costs two calls per order
transition it absorbs; it is spread over ticks (about five absorbed a Free tick) instead of
being done in one.

**What Workers Free (30) sustains** — measured by `cron-sweep-backlog.test.ts`, which seeds work
in every leg at once (50 lapsed orders, ten of them with a payable intent, ten abandoned carts,
five paid orders owing their stock commit and confirmation, expired challenges, a stranded sku
carry, lost sku pointers, an unhealed closed day, orphaned coupon redemptions and a late refund)
and sweeps it minute by minute: no tick passed 30 queries; every leg did some of its work within
seven ticks and no leg waited more than six in a row; all 50 orders expired by minute 71 (about
0.7 a minute, while everything else progressed too); everything was done by minute 120. With
only an expiry backlog it is about **one order a minute**. So an order that lapses behind a
backlog of N others on Free stays `pending` (its stock off sale; the pay page already refuses
it) for about N to 1.5·N minutes. Free sustains about **0.7 expiries a minute** under a backlog; a
store whose orders lapse faster than that holds their stock off sale longer and longer — raise the
budget (the Paid preset, on Workers Paid) in that case. A store that abandons more than about one
checkout a minute, or that wants a lapsed order's stock back on sale within a minute or two under
load, has outgrown the Free preset.

`cancel-intents` (withdrawing a lapsed or unpaid-cancelled order's Stripe PaymentIntent) runs
first in every tick: about 5 calls per order (one of them the Stripe cancel; up to 7 when Stripe
refuses the cancel and the intent is read back and, on its last attempt, given up) plus up to 5
secret reads to build the gateway, at most 20% of the time and 30% of the queries, 1–10 orders a
tick scaled from the budget, each cancel given a fixed 1.5 s and started only with that much
left; the intents of the orders the tick's expiry is about to flip are withdrawn right after
that flip, in the same tick. `late-refunds` (resuming a late payment's automatic refund after a
transient Stripe failure) is **best-effort**: a tick with nothing due pays one query for it and
logs nothing. One resume is about 20 calls (two of them Stripe subrequests, the rest mostly the
refund's finalize and its reporting write) plus up to 5 secret reads to build the gateway; a
unit is started only with 3.5 s left (a pre-flight, a whole 2.5 s create — a create that times
out is ambiguous, so it is never started with less — and the writes after it). It runs after
the money legs and the outbox; only where it cannot fit there — **Workers Free** — does it,
while refunds are pending, **lead one tick per fifteen minutes** (ahead of even
`cancel-intents`), resuming one refund: that lead tick takes most of that minute's budget, so
the intent cancels and the expiry wait one minute together (at most once per fifteen minutes,
and only while late refunds are pending). In the other minutes a cheap give-up step — no Stripe call, its own list of the
oldest retries, about 9 calls — runs at the head of the tick, so a refund past the ~3-day limit
is handed to a human within a tick on every plan. On Paid it never leads and resumes up to five
a tick, within 40% of the query budget.

**Background work per minute (Settings → Checkout & holds).** The query budget is an
operational setting, beside the cart hold TTL, with two presets: **Workers Free (30)**, the
default, and **Workers Paid (600)** — set it to the plan the store actually runs on. The sweep
reads it once per tick (that read counts against the budget) and sizes its per-tick bites from
it and the measured costs: Free takes 1 hold, 1 order and 1 email a tick at most (a second never
fits a Free tick); Paid up to 18, 18 and 15, which clears a backlog of the size QA saw (14–18 due
in one tick) in about one tick.
The 9.5 s time budget applies on both plans, so on Paid it — not the query count — is usually
what ends a busy tick. The setting has one use outside the sweep: at more than 50, a product save
that brings back more than 20 removed variants with SKUs restores all of them at once instead of 20
a save. **30 is also the minimum**: below it the costliest critical unit (a hold
expiry with its list, 22 calls, plus the tick's own reads and reserve) could not start
behind the other legs' due checks, and hold expiry would stall. Any whole number from 30 to 900 is accepted on save
(anything else is refused with a message, never clamped); a stored value outside those bounds is
ignored for the Free preset. **Choosing Paid on Workers Free is a mistake the platform
punishes**: ticks then fail with D1's "too many API requests by single Worker invocation" once
there is a backlog. Against D1's *daily* Free limits the cadence is small: about 12,000 queries a
day from the sweep when idle (8 a minute, plus the scans every fifteen), writing almost none. The
idle reads touch a handful of rows each; a scan run reads up to a page (100 rows) of its
collection, and each coupon the recount judges costs two index-served counts over that coupon's
own redemptions. That stays well under the 5 million rows read and 100,000 rows written a
day for a store of ordinary size. The host's own share of each scheduled event was not measured; on Free, 20 queries is the
allowance left for it, and on Paid the 600 preset leaves 400 of the 1000.

**Choosing the budget.**

- **On Workers Free, keep 30.** It is the most the sweep can take and still leave the host's
  own work in the same event (its executor, scheduled publishing, cleanup, heartbeat) about 20
  of the 50. Watch the `cron sweep used N of 30 queries` lines: a store whose ticks are
  routinely full, with `deferred to the next tick` naming the same legs minute after minute, or
  with expiry lag growing after a sale, needs Workers Paid — not a higher Free number. A hold
  release starts only when the tick has room for the dearest one, 22 calls with the reads that
  find it, so it is not cut off part-way. That is all an idle Free tick has left: in simulation
  20 expired holds take 26 ticks to release, two more than before the cart scan kept its place.
- **31 to 34 gain nothing over 30.** The first four calls above 30 are kept back to record provider
  calls, so the legs still get 30, and the same 20 holds still take 26 ticks. From 35 on the legs
  get more.
- **On Workers Paid, choose 600.** That clears tens of expiries and emails a tick and leaves 400
  of D1's 1000 per-invocation queries for the host. Anything up to 900 is accepted, for a store
  that measured its host share; past that the 9.5 s time budget, not the query count, ends a
  busy tick anyway.
- **Never more than the plan allows.** A number above 50 on Workers Free makes the sweep plan
  ticks the platform refuses partway (D1's "too many API requests by single Worker invocation"):
  the work is not lost — every unit is a guarded write a later tick completes — but nothing
  finishes reliably.
- The log line's per-leg figures say where a full tick went: a leg that keeps taking most of the
  budget with the same work (a large closed day's rollup heal, a huge outbox) is what to
  investigate, not the budget.

Two kinds of `wrangler tail` lines mean something beyond a slow tick:
`[cron] Hook failed for otta:commerce-sweeps: Error: Hook timeout` (a single storage call or
email request hanging past every guard — the email send is the usual suspect, so check the
provider), and D1's "too many API requests by single Worker invocation" (the host's own work in
that event used more of the 50 than the 20 the sweep leaves it).

Nothing needs to register that task by hand. The site lists the plugin in its `plugins`
array, so the host fires `plugin:activate` for it on its own at most once (EmDash 1.2+, at
the first boot with no plugin state row, never retried; an admin re-enable fires it again);
the plugin does not rely on that. It wraps its four
content-sync hooks and the two public catalog routes (product list and product page) in
`withSweepBootstrap` (`packages/plugin/src/cron/index.ts`), which ensures the task exists
once per isolate on the first such request (the tick does the same, for a cron-only isolate)
and retries on the next if that fails. It reads the task row first and writes only when the
schedule differs.

Every leg is **idempotent** and runs in its own try/catch with its own label, so a leg that
throws cannot starve the others beside it; a tick always returns a summary. A leg logs one line
when it did work or has more left, nothing when idle, and one `console.error` on failure
(visible in `wrangler tail`). Per
[ADR-0019](./adr/0019-commerce-aggregates-are-one-document-each.md), these sweepers are not
an optimization — a coupling that spans two aggregates is made idempotently completable
rather than transactional, so **a missing sweeper is a correctness bug**. Do not relax the
site's cron: the task is due every minute, so a slower trigger directly lengthens how long an
expired hold keeps stock off sale and how long a queued email waits. With five minutes or more
between ticks the cart scan also loses its saved place every time and starts from the first page,
so expired holds behind a long run of interrupted adds may never get their turn.

**Scaling.** Commerce truth is one document per aggregate in the site's D1 database, written
by compare-and-set; every command carries an idempotency key the store enforces once-only,
and the sweeps are idempotent, so concurrent isolates racing the same sweep never
double-release or double-send. A hot aggregate therefore retries rather than blocking: the
contention budget is a measured number recorded in ADR-0019, not a hope. The scaling ceiling
is that single D1 database.

**Access logs and Stripe's return URL.** After a card payment Stripe redirects the buyer to
`/orders/<id>?payment_intent=…&payment_intent_client_secret=…&redirect_status=…`. The order page
answers that one request with a 303 to `/orders/<id>` (`private, no-store`) with Stripe's
parameters removed (the page's own `error` parameter, if any, is kept), so the secret does not
stay in the browser's URL, but **the request itself still appears in any access log in front of
the site**. The client secret does not expire, and with the store's publishable key (public) it
reads the PaymentIntent back, including the buyer's name and shipping address. Redact the query
string on `/orders/*` (at least `payment_intent_client_secret`) wherever you log requests.
Otta's own code does not log the URL on that route. The browser may still keep the URL it was
redirected from, secret included, in its history; nothing on the server side can remove that.

- **Cloudflare.** Otta's code logs nothing on the return request: it answers with the 303
  first. **Workers Logs invocation logs do record the request method and URL, query
  included,** and keep them for 3 days (Free) or 7 (Paid). The shipped `wrangler.jsonc` and
  `wrangler.playground.jsonc` therefore set `observability.logs.invocation_logs` to `false`
  (console logs stay on) because of this secret, so there is no per-request line for it.
  Console lines that other code writes during a request may still carry that request's
  metadata, so treat Workers Logs as sensitive for their retention window. If you turn
  invocation logs back on, the secret sits in Workers Logs for 3–7 days. The same applies to
  Workers Observability traces (`observability.traces`, off by default) if you enable them,
  because spans may record the URL. `wrangler tail` shows the URL live and stores nothing; a Tail Worker receives
  `event.request.url`, so don't let one persist the query. For Logpush, in the job's field
  selection: on the `http_requests` dataset leave out `ClientRequestURI` and keep
  `ClientRequestPath` (there is no `ClientRequestQuery` field in that dataset); on
  `firewall_events`, drop `ClientRequestQuery` (and `ClientRefererQuery`); on
  `workers_trace_events`, the URL is inside `Event`, which is one JSON object and cannot be
  filtered field by field, so leave `Event` out of the job's fields or do not push that dataset
  at all. Field names and options change, so confirm them in Cloudflare's
  [Logpush docs](https://developers.cloudflare.com/logs/logpush/) and
  [Workers Logs docs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
- **Caddy.** Inside the site block, filter the access log's request URI:

  ```caddyfile
  log {
  	output file /var/log/caddy/access.log
  	format filter {
  		wrap json
  		fields {
  			request>uri query {
  				delete payment_intent_client_secret
  			}
  		}
  	}
  }
  ```

  The `wrap json` line and the `fields { … }` wrapper are what Caddy 2.6 needs. Without
  `wrap`, 2.6.2 refuses to load the config (`missing "wrap"`); newer versions accept both
  lines, so leave them in. The filter acts on every request's URI, which is harmless for other
  routes. Use `replace payment_intent_client_secret REDACTED` to keep a marker instead. Apply
  it with `caddy validate --config /etc/caddy/Caddyfile` and then
  `caddy reload --config /etc/caddy/Caddyfile` (or `systemctl reload caddy`), not a restart: a restart takes down
  every site in the Caddyfile, and a reload with a bad config keeps the old one running. See
  Caddy's [log directive docs](https://caddyserver.com/docs/caddyfile/directives/log#filter).

  Caddy's error log is a separate matter, as nginx's is below. On a proxy error (the app
  restarting while a buyer comes back from Stripe, say) the `http.log.error` logger records the
  full request URI, query included, and the site's `log` block does not filter it: that block
  covers the access log only. Under systemd that log goes to the journal, where `sed` cannot
  reach it. Restrict who can read the journal (the `systemd-journal` and `adm` groups), and to
  purge it, run `journalctl --rotate && journalctl --vacuum-time=1s` (or a longer age), which
  drops archived entries of **every** unit on the host, not just Caddy's; or delete the old
  journal files under `/var/log/journal/` yourself.
- **nginx.** Log a URI with the query stripped for `/orders/`, instead of `$request`. This must
  **replace** your logging, not add to it: remove or change every existing `access_log`, in
  `http {}` and in any `server {}` or `location {}` that sets its own, because several
  `access_log` directives all write, and any left in place keeps logging the full URL.

  ```nginx
  # http {} context
  map $request_uri $otta_logged_uri {
  	~^(?<orders_path>/orders/[^?]*)\? $orders_path;
  	default $request_uri;
  }
  log_format otta '$remote_addr - $remote_user [$time_local] '
                  '"$request_method $otta_logged_uri $server_protocol" '
                  '$status $body_bytes_sent "$http_referer" "$http_user_agent"';
  access_log /var/log/nginx/access.log otta;
  ```

  nginx's `error_log` is a separate matter: at the default `error` level it records
  `request: "GET …?query"` for proxy errors (an upstream that is down, a timeout), and its
  format cannot be changed. Restrict access to it and include it in the purge below. Also check
  any upstream or CDN logs.

**Purge, do not just rotate.** Delete or scrub access logs written before the redaction was in
place, including rotated `.1` and `.gz` archives and copies shipped elsewhere (a SIEM, Logpush
destinations). Rotation alone keeps them. Workers Logs age out after 3–7 days. The secret
cannot be revoked, so removing it from the logs is all there is to do. For example:

```sh
# the live log: rewrite it in place, keeping the same file, so the server keeps writing to it
# (sed -i would swap in a new file and the server would go on writing to the deleted one).
# Lines written between the sed and the cat are lost or overwritten, so do it in a quiet period.
sed -E 's/payment_intent_client_secret=[A-Za-z0-9_]*/payment_intent_client_secret=REDACTED/g' access.log > access.log.tmp && cat access.log.tmp > access.log && rm access.log.tmp
# rotated plain files (names vary: access.log.1 for nginx)
sed -i -E 's/payment_intent_client_secret=[A-Za-z0-9_]*/payment_intent_client_secret=REDACTED/g' access.log.1
# .gz archives (access.log.2.gz for nginx; Caddy gzips by default: access-<timestamp>.log.gz):
# sed -i would match nothing in compressed data, so rewrite each one
zcat access.log.2.gz | sed -E 's/payment_intent_client_secret=[A-Za-z0-9_]*/payment_intent_client_secret=REDACTED/g' | gzip > access.log.2.gz.new && mv access.log.2.gz.new access.log.2.gz
```

Or simply delete archives written before the redaction.

**Upgrading and rolling back.** Deploy a new version **all at once** (`wrangler deploy`),
not as a gradual rollout that keeps old and new Workers serving side by side. A release that
changes a stored document's shape migrates it forward on first write, and an old Worker still
serving traffic can write the old shape back over it. The reporting day document is the live
case ([ADR-0023](./adr/0023-reporting-rollup-is-a-guarded-delta.md)). A pre-delta Worker's
**rollup** rewrites a migrated day document from the copy it read: any events counted since
that read are lost, and its own state move is kept only in an old-style field the new code
ignores. The next event on that day clears the old field in one write, logs a `tainted`
reporting anomaly, and carries on from the counters that survived. A pre-delta Worker's
**reconcile** writes the old shape back, which the new code migrates forward on its next
write. Either way the day's figures can be wrong (almost always low; a rare race during the
overlap can count one event twice) until a reconcile covering it runs, and
the scheduled reconcile reaches a day only once it has closed. So after a rollback past such a
release, or a rollout that overlapped versions, treat today's report figures as provisional
until then. Orders, stock and payments are unaffected — only the reporting rollup is.

The month cache and top-products lines behind long Reports periods (#572,
[ADR-0041](./adr/0041-reporting-month-cache-and-product-lines.md)) have the same exposure in
another form. A Worker from before that release moves day documents without marking their month
document or their product lines stale. So after a rollback past it, or a rollout that overlapped
it, a long report can read a month or a day's top products that no longer match the day documents.
A pre-#572 recompute is detected (the lines' `productsEpoch` stops matching) and that day is read
from its orders, but a pre-#572 live event is not. The `reporting-heal` leg's verifier repairs
these as it comes round: every built month is re-checked within hours, and every closed day's
lines within days on a store with a year of history. Each repair logs `[otta] cron sweep
reporting-heal ANOMALY reporting <month or day>: … was rebuilt`. Until those lines stop
appearing, treat long-period figures (past 186 days) and top products as provisional. Short
periods read the day documents directly and are covered by the paragraph above.

The same rule covers the Stripe return scrub (PR #550). The 303 records the return in a cookie
and the next request reads it, so in a gradual rollout the two can be served by different
versions, and the order page can briefly show "awaiting payment" with **Complete payment** for an
order that was paid. That does not double-charge, but it does not fix itself either: the page
keeps showing it until the buyer reloads. A buyer who presses **Complete payment** and pays
again is paying on an order that is still `pending`, and **Complete payment** resumes that
order's own PaymentIntent (`lib/checkout-resume.ts`), not a new one. Stripe refuses to confirm a
PaymentIntent that has already succeeded or is processing, and the pay page treats that refusal
as "landed" (`refusalOf` in `pages/checkout/pay.astro`) and sends the buyer back to the order
page. No second charge is made. A reload after the cut-over shows the right state.

**Stock stranded under a cancelled order (#599).** Before this fix, the cron sweep's recovery of
a crashed checkout could adopt a hold for an order that an admin cancelled (or that expired) at
the same moment. The units then stayed off sale for good, because nothing releases an adopted
hold of a terminal order. The fix stops **new** cases. Units already stranded on a live store are
returned by the `stranded-holds` sweep leg (#631), with no operator step: it walks the
inventory and releases each hold still `adopted` by an `expired`, `cancelled` or `failed` order
that owes no other hold work. Each release logs one line naming the sku, the order and the units
it returned: `[otta] cron sweep: released 1 hold(s), 2 unit(s) of SKU-42, still adopted by
cancelled order … (#631)`. A run the tick's budget cuts short carries on the next minute, so a
pass over a large inventory takes as many minutes as it needs, not fifteen-minute steps. Once a
whole pass finds nothing, the leg records that the repair is done and stops reading the inventory
(see §5).

**Before deploying this release**, run this **read-only** query (D1 / SQLite) and keep its output:

```bash
wrangler d1 execute YOUR-D1-DATABASE-NAME --remote --config wrangler.local.jsonc --command "SELECT inv.id AS sku, h.value ->> '$.reservationId' AS reservation_id, h.value ->> '$.qty' AS qty, h.value ->> '$.orderId' AS order_id, o.data ->> '$.state' AS order_state FROM _plugin_storage inv, json_each(inv.data, '$.holds') h JOIN _plugin_storage o ON o.plugin_id = 'otta' AND o.collection = 'orders' AND o.id = h.value ->> '$.orderId' WHERE inv.plugin_id = 'otta' AND inv.collection = 'inventory' AND h.value ->> '$.state' = 'adopted' AND o.data ->> '$.state' IN ('expired', 'cancelled', 'failed')"
```

Each row is one hold still `adopted` by an order that no longer claims it; `qty` is the units it
keeps off sale. No rows means nothing is stranded. If there are rows, **do not** correct the
counts with a manual stock adjustment now: those units come back on their own when
`stranded-holds` releases the hold, and an adjustment would count them twice and let the store
oversell. Do not edit `_plugin_storage` rows by hand either.

**If you already corrected stock by hand** for some of those skus (before this release), the
leg's release adds those units a second time. Keep the query's output, and as each release line
for one of those skus appears in the log, take back the quantity you added by hand (up to the
units the line names) with a stock adjustment on that sku. Skus you never adjusted need nothing.

**Upgrading the EmDash host (0.38 → 1.0.1).** The host runs its own schema migrations on the
**first request** after the deploy, with no separate step: EmDash 1.0.1 adds
`078_menu_item_translation_groups` through `089_auto_seed_completion` on top of 0.38's
`077_plugin_storage_revisions`. Most of them are **not reversible**, so rolling the Worker back
to 0.38 afterwards does not roll the database back. **Before deploying, take a D1 backup** —
note a Time Travel bookmark (`wrangler d1 time-travel info <database>`) or export the database
(`wrangler d1 export <database> --remote --output=<file>.sql`) — so a failed upgrade can be
restored with `wrangler d1 time-travel restore <database> --bookmark=<bookmark>`. After a
restore, check Stripe for payments made since the bookmark: a payment for an order the restore
removed is acknowledged as `ORDER_NOT_FOUND` and is not refunded automatically — refund it from
the Stripe dashboard. The same holds
for any later host release that adds migrations (`sites/staging/test/host-pin.test.ts` pins the
reviewed tip, so a new one fails CI first).

**Upgrading the EmDash host (1.0.1 → 1.3.1).** Two more host migrations, both for EmDash's own
redirects table and neither reversible: `090_redirect_enable_loop_guard` (a trigger that refuses
to re-enable a redirect into a loop) and `091_redirect_artifacts` (new `_emdash_redirect_state`,
`_emdash_redirect_artifacts` and `_emdash_redirect_generation_artifacts` tables, plus revision
triggers on `_emdash_redirects`). No Otta table or plugin-storage row is touched. Take the same
D1 backup first. The first boot on 1.3.1 also runs each config plugin's `plugin:install` /
`plugin:activate` once (new in 1.2). Otta's handlers never fail, but if the Worker log shows
`EmDash: plugin:install failed for config plugin "…"; disabling it` (or `plugin:activate`
failed), that plugin and its cron stay off until an admin re-enables it under **Plugins**.

One behaviour change on the Worker: since 1.3.1, a site in the default `auto`
migration mode whose migrations a request could not finish answers **503** until they are
applied, instead of serving pages without content. If a deploy answers 503, read the Worker log
and apply the pending migration from the CLI, after §2.1 step 4's build (which writes
`.emdash/migrations.json`). The CLI does not find the database on its own: point it at
`wrangler.local.jsonc` (or name the D1 with `--d1 <name|uuid>`), and set
`CLOUDFLARE_API_TOKEN` (D1 edit on the account) plus `CLOUDFLARE_ACCOUNT_ID` unless that file
sets `account_id`:

```bash
cd sites/staging
pnpm exec emdash migrate --status --wrangler-config wrangler.local.jsonc   # pending, lock id
pnpm exec emdash migrate --wrangler-config wrangler.local.jsonc            # --take-over-lock <id> if stuck
```

A non-interactive run (CI) also needs `--expected-target-fingerprint` with the fingerprint
`--status` prints. A site still on **0.38** that jumps straight to 1.3.1 should run this
**before** deploying, and deploy right after it completes: 1.3.1's Worker will not start a
content-sized migration (`079_datetime_normalization`, which rewrites every entry and revision)
on a request once it would touch more than 5,000 rows, and answers 503 until it is applied. A
smaller site still migrates on its first request, but running it from the CLI first is safe
either way. See EmDash's
[core-migrations guide](https://docs.emdashcms.com/deployment/core-migrations/).

**Upgrading the EmDash host (1.3.1 → 1.5.0).** Six more host migrations, `092` to `097`, none of
which changes Otta's commerce documents. Two need a look first: `095_plugin_storage_unique_scope`
is a maintenance-window migration on a site with plugin storage `uniqueIndexes` (Otta declares
none), and `092_plugin_kv_options` copies sandboxed `ctx.kv` rows into `options`. In the default
`auto` mode the Worker applies them on its first request, so run the two checks and the CLI
migration in [`UPGRADING.md`](./UPGRADING.md) ("EmDash 1.3.1 to 1.5.0") before deploying, with the
`--wrangler-config wrangler.local.jsonc` form above in place of `--d1`.

## 6. Troubleshooting

| Symptom | Cause → fix |
|---|---|
| A ~5 s stall on a new isolate's first request, an occasional 500 on a write, and `[emdash] A D1 session query hung …` in the logs | `global_fetch_strictly_public` + D1 `session` both on (emdash #1273): remove the flag from `wrangler.local.jsonc` (§2.4), rebuild, redeploy |
| `/products` empty right after deploy | Healthy (§1) — sample content lands via the wizard checkbox, not first boot |
| `POST /webhooks/stripe` reports `NOT_CONFIGURED` | The Stripe webhook signing secret is unset — provision it in admin Settings (§3) |
| Every Stripe delivery answers 503 after a deploy | The webhook signing secret or `OTTA_WH_TOKEN` reads "saved, but not valid" or "saved, but cannot be read" in Otta's Settings — re-enter it there; for "cannot be read", first check `EMDASH_ENCRYPTION_KEY` (§3) |
| Every Stripe delivery 401s | `OTTA_WH_TOKEN` set on the plugin side but not on the site (or the values differ) — §3 |
| An expired order is flagged `late payment … needs checking (…) — verify in Stripe` | A buyer paid after expiry and the automatic refund's outcome is unknown — most often a refund create that hit the settle path's 3 s timeout (the price of answering Stripe inside its delivery window: a timed-out create may still have been processed, so it is held `unverified` rather than retried blind) — or Stripe already shows it refunded, or the retries gave up after ~3 days. Check the PaymentIntent in Stripe before refunding again, then resolve the flag in the admin console |
| An expired order is flagged `late payment … automatic refund failed (…) — refund it manually` | Stripe definitively refused the automatic refund (or it would exceed the order total). Refund in Stripe or the admin console, then resolve the flag |
| An expired order is flagged `settle on expired` and nothing was refunded | The Stripe secret key is not set (so the settle route cannot refund), or it is a cancelled order with no audit evidence it was unpaid — refund in Stripe and resolve the flag |
| Sweeps never run | Nothing has bootstrapped the schedule, or the runtime wired no cron executor — check that the site's Cron Trigger is present and load `/products` or a product page once (§5) |
| An outbound call to Stripe never leaves | The host is not in the build-time `allowedHosts` allowlist (§4) — rebuild and redeploy |
| Order or sign-in emails never arrive, the outbox keeps them `pending` | No EmDash email provider is selected (Settings → "Payments & email" says so) — install and select one (§3 Email) |
| Uploading a product's download file answers `DOWNLOAD_RECORD_UNREADABLE` ("This product's stored file record is unreadable…"), and the log shows `[site-staging] download record unreadable: product "<id>"` | That product's stored download record has no string `key` (a hand-edited or corrupted document; Otta's own writes can't produce one). Buyers of it are refused at download time, and the hourly download-orphan sweep stops at this product each pass. There is deliberately no detach button. Fix the record in plugin storage: plugin `otta`, collection `product_commerce`, the document for that product id. Set `downloadAsset` to `null`, then upload the file again from the product's editor. Or, if the file is still in the DOWNLOADS bucket under `dl/<productId>/`, set a descriptor whose `key` is that object's key. Take a D1 backup first |

## 7. Playground (`try.otta.sh`)

A second deploy of `sites/staging`, not a second copy of the store. It is
EmDash's playground mode: one Durable Object database per visitor, the Otta
plugin registered trusted in-process (the same registration as §2, still no
Worker Loader), and the sample products priced on first open. Opening
`/playground` shows EmDash's loading page, which finishes at `/_emdash/admin`.
Otta then sends that boot to the shop at `/products`. A later visit to
`/_emdash/admin` stays in the admin; the note on each page links both.
The sample product photographs are static files under
`public/playground-products/` (Otta-branded tee, mug, and sticker shots
consistent with the marketing page; see `CREDITS.txt` there), served as
`<img src="/playground-products/…">`, not the Cloudflare Images binding.
EmDash's media library is the other set: seven demo rows whose bytes are
the static files under `public/playground-media/`. The library asks for
`/_emdash/api/media/file/playground-v1-<filename>`, and the playground
storage adapter loads that from `/playground-media/playground-v1-<filename>`
on the Worker's asset binding. See `CREDITS.txt` in that directory.
The marketing site's "Try in Playground" link is
`https://try.otta.sh/playground`.
Each page also carries a small GitHub star prompt (`src/lib/playground-star.ts`,
`public/scripts/playground-star.js`): a card in the corner, once per session,
that collapses to a pill when dismissed. The page never waits on GitHub. The
script asks the same-origin `/_otta/stars` for the count (the admin's CSP is
`connect-src 'self'`), and the Worker fetches it from `api.github.com`
unauthenticated, cached per colo for an hour (ten minutes after an error).
GitHub's per-IP rate limit on shared Cloudflare egress is the usual reason the
count is missing; the prompt then reads "Star", and the log shows
`[otta-playground] github stars: HTTP 403`.
This script is playground-only chrome the middleware injects, outside the storefront's
client-JS fence on the terms in [ADR-0040](./adr/0040-playground-chrome-is-outside-the-client-js-fence.md).

```bash
pnpm --filter @urumi.ai/otta-site-staging build:playground
cd sites/staging && wrangler deploy
```

`wrangler.playground.jsonc` is what the playground build reads. The route
`try.otta.sh` is a custom domain. `wrangler deploy` creates that DNS record
only when the `otta.sh` zone is on the same Cloudflare account the deploy
token can edit. There is no shared Stripe key and no `EMDASH_ENCRYPTION_KEY`
on this worker: checkout tells the visitor card payments are not set up, which
is the truth. The Astro adapter adds a `SESSION` KV binding and Wrangler
provisions it on deploy; do not put a namespace id in the tracked file.

What this deploy is not: a one-click deploy of someone else's store, and not
a place that claims pay-per-crawl, MCP or x402. Those are not in the build.
