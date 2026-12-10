# Upgrading an Otta store

A store made from the one-click template ([`DEPLOYMENT.md`](./DEPLOYMENT.md) §2.6) gets Otta
as a dependency, `@urumi.ai/otta-store`. Most releases need nothing from you: merge the
Dependabot pull request and Workers Builds deploys it. Each version's release notes are in
[`docs/release-notes/`](./docs/release-notes/).

Two kinds of release need you.

**A release that moves EmDash, Astro or React.** `@urumi.ai/otta-store` declares them as peer
dependencies (EmDash and `@emdash-cms/cloudflare` exactly, the others to the minor), and the
template's Dependabot never updates them, because a mismatch would install a second EmDash. So
such a release does **not** arrive as a working Dependabot pull request: Dependabot holds back
the Otta update, or the build stops at `npm install` with an `ERESOLVE` error, before Otta's
own checks run. It is announced in the release notes. Bump the versions its section below
lists in `package.json` by hand, together with the `@urumi.ai/*` packages, and push.

**A release that changes your repository's other files** (a new binding in `wrangler.jsonc`,
a new file) raises the **template contract**, the number your `astro.config.mjs` passes as
`otta({ template: N })`
([ADR-0045](./adr/0045-the-store-ships-as-an-astro-integration-for-one-click-deploy.md)).
Until you make the change, that release's build fails with

```text
@urumi.ai/otta-store <version> needs template contract <N>, but astro.config.mjs passes
otta({ template: <yours> }) …
```

and nothing is deployed: the store keeps running the last version that built. Follow the
section for each contract number between yours and the new one, in order, then set
`template` to the new number and push. This message covers template-file changes only; a
version move announces itself as above.

## Deploying this repository's `sites/staging` by hand

The store's source moved from `sites/staging/src` to `sites/store/src` in 0.2.0. If you deploy
`sites/staging` by hand (DEPLOYMENT.md §2.1 to §2.5) with local edits under its `src/`, the
pull that brings the move reports modify/delete conflicts for edited files git does not follow
to their new path: re-apply each edit to the same file under `sites/store/src/`, then `git rm`
the old path.

## The admin MCP tools log every call (a site with its own Otta descriptor)

`@urumi.ai/otta-mcp` logs every tool call to an audit log in the plugin's storage
([ADR-0046](./adr/0046-admin-mcp-tools-ship-as-a-plugin-wrapper.md), "Amendment: audit log").
`otta({ mcp: true })` declares what the log needs. **A site that registers the Otta descriptor
itself** and points its entrypoint at `@urumi.ai/otta-mcp/trusted` must also declare the
collection and the page, or **every tool call is refused with `AUDIT_UNAVAILABLE`** (nothing
runs unlogged):

```ts
storage: { ...COMMERCE_STORAGE_COLLECTIONS, ...MCP_AUDIT_STORAGE_COLLECTIONS },
adminPages: [/* your Otta pages */ MCP_AUDIT_PAGE],
```

All three come from `@urumi.ai/otta-plugin`. On Workers Free, deploy it on a quiet day: the log's
`at` index is built over every plugin-storage row that day (see the cost note in the
`@urumi.ai/otta-mcp` README).

## Your own middleware runs before Otta's

`otta()` registers the store's middleware after EmDash's (`order: "post"`), and Astro runs a
site's own `src/middleware.ts` between the two. So **a store's own middleware runs before
Otta's**, which holds the cross-site request check and, until the store is claimed, the
setup-link gate (ADR-0042). A site middleware that answers a request itself instead of calling
`next()` skips both for that request. Call `next()` for every path you do not own, and never
answer `/_emdash/*` or the cart, checkout and account routes.

## Upgrade the site with the plugin (cash on delivery's item cap)

The release after 0.2.0 refuses a cash-on-delivery order over the item cap with a new reason,
`OFFLINE_ORDER_TOO_LARGE` (#678), where 0.2.0 said `OFFLINE_ORDER_LIMIT`. The new site asks the
buyer to order fewer items. A **0.2.0 site** (`@urumi.ai/otta-store`, or a custom site's own copy
of its error messages) does not know the value and shows its generic error, "Something went
wrong — please try again shortly." The order is still refused, but the buyer is invited to retry
a cart that is refused every time. A store from the one-click template upgrades both together
in one Dependabot pull request. **A site that upgrades `@urumi.ai/otta-plugin` on its own must
upgrade `@urumi.ai/otta-store` in the same deploy**, or, with its own storefront, map
`OFFLINE_ORDER_TOO_LARGE` to "order fewer items" copy (ADR-0044, Consequences).

## Template contract 1

The first contract, `@urumi.ai/otta-store` 0.2.0. A store on it has:

- `astro.config.mjs`: the `@astrojs/cloudflare` adapter and `otta({ template: 1 })`;
- `src/worker.ts`: `export { default, PluginBridge } from "@urumi.ai/otta-store/worker";`;
- `src/live.config.ts`, which calls `defineLiveCollection` itself (Astro gives it to this
  file only):

  ```ts
  import { defineLiveCollection } from "astro:content";
  import { ottaLiveCollections } from "@urumi.ai/otta-store/live-config";

  export const collections = ottaLiveCollections(defineLiveCollection);
  ```

- `package.json`: exact pins of `@urumi.ai/otta-store`, `@urumi.ai/otta-plugin`,
  `@urumi.ai/otta-admin-react`, `emdash`, `@emdash-cms/cloudflare`, `astro`,
  `@astrojs/cloudflare`, `@astrojs/react`, `react`, `react-dom` and `wrangler`, and
  `"emdash": { "seed": "node_modules/@urumi.ai/otta-store/seed/seed.json" }`;
- `wrangler.jsonc`: `DB` (D1), `MEDIA` and `DOWNLOADS` (two different R2 buckets), `SESSION`
  (KV), `IMAGES`, `RATE_LIMIT_AUTH` and `RATE_LIMIT_WRITES`, the `* * * * *` cron,
  `nodejs_compat`, and Workers Logs on with invocation logs off.

There is nothing to upgrade from: it is the first.

## EmDash 1.3.1 to 1.5.0

Otta `0.3.0` moves EmDash ([its release notes](./docs/release-notes/0.3.0.md)). It needs
`emdash` and `@emdash-cms/cloudflare` at exactly `1.5.0`, together. Since 1.5.0,
`@emdash-cms/cloudflare` declares `emdash` as an exact peer, so npm refuses (`ERESOLVE`) a
`package.json` where the two differ.

The same release also moves **Astro**, for its security fix: `@urumi.ai/otta-store` 0.3.0 needs
`astro ~7.4.7` (the template pins `7.4.13`), and Astro 7.4 will not run on Node below `22.23.4`.
So also set `engines.node` to `>=22.23.4` and `.node-version` to `22.23.5`, and use Node
22.23.4 or later on your own machine for the steps below. `@astrojs/cloudflare`,
`@astrojs/react`, React and wrangler do not move: EmDash 1.5.0 asks for `astro >=6`,
`@astrojs/cloudflare >=12`, `wrangler >=4.99.0` and React 18 or 19.
`@emdash-cms/auth-atproto`, a new peer of `emdash`, is optional; a store does not need it. The
template contract stays at 1: `otta({ template: 1 })` does not check `.node-version`.

### The database migrations

EmDash 1.4.0 added no core migrations. 1.5.0 adds six, `092` to `097`. None of them changes
Otta's commerce documents (the `_plugin_storage` rows of collections other than `__kv`).

| Migration | What it does | On an Otta store |
|---|---|---|
| `092_plugin_kv_options` | Copies sandboxed plugins' `ctx.kv` values (`_plugin_storage` rows in collection `__kv`, keys not starting `settings:`) into `options` as `plugin:<id>:<key>`. Never overwrites a value already there; keeps the old rows. | Otta runs trusted, so its `ctx.kv` already lives in `options`. Nothing to copy, unless the store once ran Otta sandboxed (check 2 below). |
| `093_menu_item_orphans` | Moves menu items whose parent is gone to the top level. | CMS menus only. |
| `094_media_usage_file_url_reindex` | Marks the media "Used in" index for rebuilding. | CMS media only. |
| `095_plugin_storage_unique_scope` | Makes each plugin storage `uniqueIndexes` entry unique only within its own plugin and collection, rebuilding the tracked unique indexes. | Otta declares no `uniqueIndexes` (its once-only rules are create-if-absent documents), so with no other storage plugin there is nothing to rebuild (check 1 below). |
| `096_revision_kind_and_editors` | Adds two nullable columns, `kind` and `edited_by`, to `revisions`. | CMS revisions only. |
| `097_room_storage` | Creates `_emdash_rooms` and `_emdash_room_updates` for co-editing (off unless `coEditing: true`). | New empty tables. |

Like every migration, these are forward-only: rolling the Worker back afterwards restores the old
code, not the old database (see "Going back" below).

EmDash treats `095` as a **maintenance-window** migration for sites that have plugin unique
indexes: an older build still serving can recreate the old table-wide indexes, so it must not run
from a pre-deploy job beside live old code
([EmDash: updating](https://docs.emdashcms.com/deployment/updating/#fixed-plugin-storage-uniqueness)).
A store made from the current template (its `scripts/deploy.mjs` from template commit `6354edd`
on) therefore stops in `npm run deploy` on an existing store whenever `095` is pending, before it
migrates or deploys anything, and points here. Older stores do not stop: one made between
template commits `3807e1d` and `6354edd` applies every pending migration in the build, and one
made before `3807e1d` (whose `deploy` is plain `wrangler deploy`) leaves them to the new Worker's
first request. On those, run the checks below **before** pushing the version bump. EmDash also asks for a coordinated,
not rolling, upgrade for `092` when sandboxed `ctx.kv` values exist
([EmDash: plugin KV storage](https://docs.emdashcms.com/plugins/upgrading-sites/#plugin-kv-storage-when-changing-execution-mode)).

### Upgrading a store

1. **Take a recovery point.** Note a D1 Time Travel bookmark:
   `npx wrangler d1 time-travel info <your-database-name>`.
2. **Check what the two migrations would touch.** In the dashboard, open **Storage & Databases >
   D1**, your store's database, **Console**, and run:

   ```sql
   SELECT plugin_id, collection, index_name FROM _plugin_indexes WHERE index_name LIKE 'uidx_plugin_%';
   SELECT plugin_id, id FROM _plugin_storage WHERE collection = '__kv' AND substr(id, 1, 9) <> 'settings:';
   ```

   Rows from the first mean a plugin declares `uniqueIndexes`; rows from the second mean a
   plugin (Otta or another) once ran sandboxed with `ctx.kv` values. A store made from the
   template, with only Otta's plugins, returns no rows from either.

   **Then count the storage indexes EmDash tracks for Otta** (the dashboard console, or from your
   machine; both go through Cloudflare's API, not the Worker, so the Worker's query cap does not
   apply):

   ```bash
   npx wrangler d1 execute <your-database-name> --remote \
     --command "SELECT count(*) AS tracked FROM _plugin_indexes WHERE plugin_id = 'otta'"
   ```

   Otta's layout at `0.2.0` declares **50** indexes (Otta's plugin id is `otta`); a store that
   also turns on `mcp: true` declares **51** (the audit log's index, under the same plugin id).
   At exactly 50, and only if this upgrade does not also turn on `mcp: true`, 1.5.0's index check
   costs one D1 query and this upgrade does not need anything more. **On Workers Free, turn on
   `mcp: true` in a later deploy, not in this bump:** a store at 50 that turns it on here has one
   index missing, and its re-sync cannot finish on Free. Any other count means the first Otta request after the deploy re-syncs every index Otta declares,
   about 139 D1 queries, which **never finishes on Workers Free** (cap: 50 queries a request) and leaves
   every Otta request of every new isolate answering `503 STORAGE_INDEXES_NOT_READY`
   ([DEPLOYMENT.md](./DEPLOYMENT.md) §5, "EmDash's index sync cannot finish on Workers Free").
   A store that has run on Workers Free under 1.3.x is likely to be short: 1.3.x ran the same
   sync under the same cap and never retried it within a Worker process. If the count is not 50
   and the store is on Workers Free, move the account to **Workers Paid** before pushing the
   bump, deploy, load a product page (its Otta request runs the sync), and run the count again
   until it shows 50 (51 with `mcp: true`); then the store can go back to Free. The count is a
   guide, not proof: a stale extra index beside a missing one also counts 50, and EmDash then
   re-syncs everything, so a `503 STORAGE_INDEXES_NOT_READY` in step 5 is the real signal. A store on Workers Paid needs nothing
   more: its sync finishes on the first request. **This was worked out from EmDash's source and a
   local SQLite measurement, not on a real Free store**; confirm it on one before relying on it.
3. **If the first two queries are both empty**, `092` and `095` have nothing to do, and no maintenance window is
   needed. Apply the migrations from your machine, then deploy:

   ```bash
   # in your store's repository, after bumping the versions in package.json and .node-version
   npm install
   npm run build                       # writes .emdash/migrations.json
   export CLOUDFLARE_API_TOKEN=...     # D1 Edit on the account
   export CLOUDFLARE_ACCOUNT_ID=...
   npx emdash migrate --status --d1 <your-database-name>   # lists 092-097 as pending
   npx emdash migrate --d1 <your-database-name>            # asks you to confirm the target
   npx emdash migrate --check --d1 <your-database-name>    # exits 0: nothing pending
   ```

   Then commit and push. The build finds nothing pending and deploys. Until then the running
   1.3.1 Worker keeps serving: it sees at least as many applied migrations as it knows and does
   not migrate, and the new columns and tables are ones it never reads.
4. **If either of the first two returns rows**, follow
   EmDash's maintenance-window steps in the two pages linked above (route traffic to a
   maintenance page and pause the cron, deploy in `check` mode, migrate, verify, reopen) and, for
   `__kv` rows, review any value the migration log reports as conflicting before plugins write
   again.
5. **After the deploy**, open the admin, load the shop and a product page, and run one test
   order. Since 1.5.0, on each new Worker isolate, the first Otta request first checks that the
   plugin's storage indexes are in place and builds any that are missing. EmDash runs that check
   on every non-GET plugin request, and the storefront sends every Otta route as a POST, reads
   included, so this is the first product page, product list, cart, checkout, payment webhook or
   admin action that isolate serves. If the build fails, that request answers
   `503 STORAGE_INDEXES_NOT_READY` (a product page renders without its price and add-to-cart, the
   cart looks empty) and the next request or cron tick tries again. A shopper can reload; Stripe
   retries a webhook that got the 503, so no payment is lost. The check is one D1 query when the
   count in step 2 was 50: 1.5.0 keeps the names of every index Otta declares. Otherwise, and
   for any later release that changes an Otta index, it is a full re-sync that on Workers Free
   never finishes (step 2, and DEPLOYMENT.md §5, "EmDash's index sync cannot finish on Workers
   Free").

### A self-hosted Node/Postgres store

The steps above are for a store on Cloudflare (D1). `otta()` (`@urumi.ai/otta-store`) builds
only that: it wires D1, R2 and the Cloudflare Worker. No package exports the Otta plugin's
trusted descriptor, so a store on Node with Postgres hand-writes one in its own `emdash()` config,
over EmDash's Postgres adapter (`emdash/db/postgres`), modelled on
[`sites/store/src/otta-plugin-descriptor.ts`](./sites/store/src/otta-plugin-descriptor.ts): the
`@urumi.ai/otta-plugin/trusted` entrypoint, Otta's id, version, capabilities, allowed hosts and
pages, and `COMMERCE_STORAGE_COLLECTIONS` as its `storage`, widened with that file's cast so the
composite indexes survive EmDash's `string[]` field type. It upgrades like this:

1. **Move EmDash and Otta together.** Set `emdash` to exactly `1.5.0`, with every
   `@emdash-cms/*` package the store installs at `1.5.0` too, in the same change as the
   `@urumi.ai/*` packages. The new `@urumi.ai/otta-plugin` declares `emdash` `^1.5.0` as a peer,
   so npm refuses (`ERESOLVE`) an older one. `@emdash-cms/cloudflare` and the `otta()` peer
   check (which stops a build unless it and `emdash` are both exactly `1.5.0`) belong to the
   Cloudflare store above; a Node store needs neither.
2. **Take a `pg_dump` before the first boot on 1.5.0.** D1 Time Travel does not exist on
   Postgres, so this dump is the only way back:
   `pg_dump --format=custom --file=before-emdash-1.5.0.dump "$DATABASE_URL"`. Restoring it
   (`pg_restore --clean --if-exists --dbname="$DATABASE_URL" before-emdash-1.5.0.dump`) discards
   everything written since, as a Time Travel restore does.
3. **Run the checks in step 2 above** against the Postgres database with `psql` (all three
   queries are plain SQL that Postgres runs as written). If either of the first two returns rows,
   do not continue here: follow step 4 of the Cloudflare steps above (EmDash's maintenance
   window: stop the old process, migrate, verify, then start the new one). Never run
   `emdash migrate` while the old process still serves such a store.
   Then, after `npm run build`, apply the migrations with
   `npx emdash migrate --status`, `npx emdash migrate` and `npx emdash migrate --check`, as in
   step 3. The CLI connects through the environment variable the build recorded:
   `DATABASE_URL`, unless the store's `postgres({ migrationConnectionStringEnv })` names
   another (`--database-url-env <name>` overrides it). Then start the new version.
4. **After the first boot**, check as in step 5 above. The index check runs on Postgres too, with
   no query cap, so the sync always finishes. If any index is missing (the count in step 2 is
   short, run with `psql`), the first request builds it, and a plain `CREATE INDEX` holds writes
   to `_plugin_storage` until it finishes: boot the new version at a quiet hour.

### Going back

- **Stuck on "The migration lock has been held since …":** a migration was cut off (for
  example by the Workers Free CPU limit on a store that skipped the CLI step). It does not clear
  by itself: release the lock as [DEPLOYMENT.md §2.3](./DEPLOYMENT.md) describes, then load the
  site again.

- **Migrating failed:** restore the bookmark from step 1,
  `npx wrangler d1 time-travel restore <your-database-name> --bookmark=<id>`. A restore
  discards **everything** written since the bookmark, every order, cart and customer included,
  and that includes orders the running store took while you migrated (the old version keeps
  serving throughout). Check Orders for anything newer than the bookmark before restoring, and
  never restore once the store has taken traffic on the new version.
- **The new version misbehaves after the deploy:** roll the Worker back to the 1.3.1 version in
  the dashboard (**Workers & Pages** → your Worker → **Deployments**) and leave the database
  as it is. That is safe: the 1.3.1 runtime sees at least as many applied migrations as it knows
  and skips migrating, the `096` columns are nullable, the `097` tables are never read, and `092` copied nothing
  on a store whose check 2 came back empty (it never removes the old `__kv` rows either).
- **Not** a `git revert` of the bump and a push: the template's `npm run deploy` (template
  commit `3807e1d` on) refuses a database that has migrations its build does not know, and stops
  without deploying.

### What else changes

- **A new store starts in "staging".** Since 1.5.0, EmDash's setup marks a new site as staging:
  the admin shows a **Staging** badge until an administrator selects **Go live** under
  **Settings > General > Site Status**. Its `noindex` tag is added only to pages that render
  EmDash's `<EmDashHead>`, which Otta's storefront does not, so search engines are not affected;
  select **Go live** to clear the badge. Existing stores are not changed.
- **A failed `plugin:activate` now leaves a plugin off.** Re-enabling a plugin whose activate
  hook fails reports the error and keeps it inactive (1.5.0). Otta has no `plugin:install` hook,
  and its `plugin:activate` only (re)registers its cron task and never fails.
