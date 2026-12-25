# Upgrading an Otta store

A store made from the one-click template ([`DEPLOYMENT.md`](./DEPLOYMENT.md) §2.6) gets Otta
as a dependency, `@urumi.ai/otta-store`. Most releases need nothing from you: merge the
Dependabot pull request and Workers Builds deploys it. Each version's release notes are in
[`docs/release-notes/`](./docs/release-notes/).

Three kinds of release need you.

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

**One that needs a coordinated cutover. Do not merge the Dependabot pull request first.** Such a
release changes how stock is written, and the old and new versions must never write at the same
time. The pull request looks like any other and its build passes, so nothing stops you from
merging it: the release notes say when a release is one of these. Follow
["Releases that change how stock is written"](#releases-that-change-how-stock-is-written).

## Releases that change how stock is written

Otta keeps each SKU's count, its holds and the record of recent stock movements in one document.
A release can add something to that document that the previous version does not understand. If
both versions write during the switch, the old one can miss a decision the new one made, and the
count can end up wrong. So for these releases the store closes, the old version stops, and only
then does the new one start. The first such change is the settlement of cart-held stock
([ADR-0019](./adr/0019-commerce-aggregates-are-one-document-each.md), "Cart-held settlement").

These steps are for a store made from the template. A store deployed by hand, and one on
Postgres, are covered after them. **They were checked against Cloudflare's documentation and with
Wrangler 4.131.1 on a local machine, never on a live Cloudflare account.** The stock check was
rehearsed the same way, on local databases. Plan for the store to be closed for an hour or more, at a
quiet time.

### Before you start

1. **Leave the Dependabot pull request open**, and push nothing to the store's repository until
   the switch. Any push to the production branch redeploys the store and turns its cron back on.
2. **Stop branch builds.** In the dashboard: your Worker → **Settings** → **Build** → **Branch
   control**, turn off **Enable Preview Builds** (older Workers call it builds for non-production
   branches). Otherwise the open pull request can be built and run
   [against your live database](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/).
   If your Worker has [Previews](https://developers.cloudflare.com/workers/previews/), delete
   every one that uses the store's database: closing the store does not close them.
3. **Check that `wrangler.jsonc` says `"preview_urls": false`.** The template does. A
   [Version URL](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)
   runs an old version on your production database, is on by default when `workers.dev` is on, and
   leaves no logs. Leaving the setting out keeps whatever was set before, so it must be written.
   If it is missing, add it to `wrangler.jsonc` in your working copy, and push that change to the
   Dependabot pull request's own branch, never to the production branch.
4. **Note the version that is live**: `npx wrangler deployments status`. The steps below call it
   the old version.
5. **Get the stock check that belongs to this release.** You need Git and Python 3.9 or newer, Node,
   the store's own Wrangler (run `npm install` in the store's repository) and your Wrangler login. Take
   the full 40-character commit from the release notes, and fetch exactly that one next to the store's
   repository. A plain `git clone` gives you `main`, which can already have moved on:

   ```bash
   release=<commit from the release notes>
   git init ../otta-release
   git -C ../otta-release fetch --depth 1 https://github.com/UrumiAI/otta.sh.git "$release"
   git -C ../otta-release checkout --detach FETCH_HEAD
   git -C ../otta-release rev-parse HEAD
   node -p "require('../otta-release/sites/store/package.json').version"
   mkdir -p ../otta-check
   ```

   The last two lines printed must be that same commit, and the version of `@urumi.ai/otta-store` that
   the Dependabot pull request installs. If either is different, a command fails, or the release notes
   name no commit, do not close the store and do not use `main` instead: ask which commit it is.

   Read `docs/store-emdash/inventory-cutover.md` in that folder now, not while the store is closed. It is
   [the guide to the check](./docs/store-emdash/inventory-cutover.md), and says which results let you
   continue.

### Close the store

1. In the store's repository, save this as `maintenance-worker.js`:

   ```js
   export default {
     fetch() {
       return new Response("The store is closed for a short upgrade. Please try again soon.\n", {
         status: 503,
         headers: { "Retry-After": "600", "Cache-Control": "no-store" },
       });
     },
   };
   ```

2. Copy `wrangler.jsonc` to `wrangler.maintenance.jsonc` and change two values in the copy:
   `"main"` to `"./maintenance-worker.js"`, and `"crons"` to `[]`. The
   [empty list](https://developers.cloudflare.com/workers/configuration/cron-triggers/) is what
   removes the cron; deleting the setting would leave it running. Keep everything else, above all
   `name`, `preview_urls`, `workers_dev`, and any `routes`: this deploy applies them exactly as a
   normal one does. If you turned `workers.dev` off only in the dashboard, write
   `"workers_dev": false` in both files, or the deploy can turn it back on.
3. Deploy the copy:

   ```bash
   npx wrangler deploy --config wrangler.maintenance.jsonc --keep-vars
   ```

   `--config` is right here, and only here. A normal deploy
   [follows the build's own configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#generated-wrangler-configuration);
   naming a file skips that, so this uploads the small Worker and not your last build.
   [`--keep-vars`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy)
   keeps variables set in the dashboard. A deploy never deletes secrets.

This closes the storefront, the admin, the webhooks and the cron together. Stripe retries a
webhook that gets a 503.

### Confirm that the old version has stopped

Deploying does not stop work that is already running. A cron change takes
[up to 15 minutes](https://developers.cloudflare.com/workers/configuration/cron-triggers/) to
reach every location and a cron run can last
[another 15](https://developers.cloudflare.com/workers/platform/limits/), so wait at least 30
minutes. That is a minimum and proves nothing: a request has no time limit while its client stays
connected. Then check **all** of these:

- **The store answers 503**, on every address it has (your domain and, if it is on, `workers.dev`),
  for the home page and for `/_emdash/admin`.
- **Only the maintenance version is deployed**: `npx wrangler deployments status` shows one
  version, at 100%, and it is not the old one.
- **The old version's own address does not run it.** Request
  `https://<first 8 characters of the old version's ID>-<worker>.<subdomain>.workers.dev/`. It
  must not show the store.
- **The old version is quiet.** In the dashboard, your Worker → **Metrics** → **Invocations by
  version** shows none for the old version since the wait began, cron runs included.
  `npx wrangler tail <worker> --version-id <old version ID>` watches it live. Neither is
  complete: a request that is still running may not show until it ends, a busy tail is sampled,
  and Version URLs cannot be logged at all.
- **Otta's data is not changing.** Run this, wait at least five minutes, and run it again:

  ```bash
  npx wrangler d1 execute <your-database-name> --remote --command \
    "SELECT collection, count(*) AS documents, max(updated_at) AS last_write, sum(instr('123456789abcdef', substr(revision, 1, 1)) * 1048576 + instr('123456789abcdef', substr(revision, 2, 1)) * 65536 + instr('123456789abcdef', substr(revision, 3, 1)) * 4096 + instr('123456789abcdef', substr(revision, 4, 1)) * 256 + instr('123456789abcdef', substr(revision, 5, 1)) * 16 + instr('123456789abcdef', substr(revision, 6, 1))) AS revisions FROM _plugin_storage WHERE plugin_id = 'otta' GROUP BY collection ORDER BY collection"
  ```

  It only reads. Every write gives a document a new random revision, so `revisions` changes even
  when the number of documents does not. Every row must be the same both times.

**If any check fails, keep the store closed, wait and repeat them all.** If the data keeps
changing, something is still writing: find it before you go on, or
[stop before the switch](#stop-before-the-switch). Passing every check is good evidence, not a
guarantee: a stalled old request could still write later.

### Back up

Record a [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) bookmark and
keep it somewhere safe: `npx wrangler d1 time-travel info <your-database-name>`. Cloudflare keeps
7 days of history on Workers Free and 30 on Workers Paid. The bookmark can move on without any
write by the store, so use the query above, not the bookmark, to see whether data changed.

### Check the stock records

1. Make a folder for this attempt, and copy the stock records into it. Wait at least five minutes, then
   copy them again and compare. Run everything from the store's repository, in one terminal:

   ```bash
   check=../otta-check/attempt-1
   mkdir "$check"
   python3 ../otta-release/scripts/copy-inventory-snapshot.py <your-database-name> "$check/first.sqlite"
   ```

   ```bash
   python3 ../otta-release/scripts/copy-inventory-snapshot.py <your-database-name> "$check/second.sqlite" --compare "$check/first.sqlite"
   ```

   **Each time you start this section again, use a new folder**: `attempt-2`, then `attempt-3`. The
   script never writes over a file, and you may need the earlier results.

   The script only reads. It runs `wrangler d1 execute` page by page, because D1
   [does not support exporting](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
   a database with virtual tables, and product search creates some. If either command says `CHANGED`,
   something is still writing: go back to "Confirm that the old version has stopped".
2. Run the report on the second file. If the second copy printed a command with higher limits, which a
   large store needs, add those limits here:

   ```bash
   python3 ../otta-release/scripts/check-inventory-cutover.py "$check/second.sqlite" > "$check/report.json"
   echo $?
   ```

3. Decide by the number it prints:
   - **0**: continue.
   - **1**: look up every code under `counts` in
     [the guide](./docs/store-emdash/inventory-cutover.md#decide). Continue only if it says you may. If
     units are still held, it asks you to stop and account for every reservation first.
   - **2**, a copy that failed, or anything you are unsure about: do not switch. Follow the next
     section. An error does not show that the old version may reopen.

The copies and the report contain product, stock and cart identifiers. Never commit or post them.

### Stop before the switch

Whatever made you stop, one question decides what happens next: **has the new version ever run on this
database?** The old version does not understand what the new one writes, not even after one write.

**Reopen the old version only if you know that it has not.** All of these must be true:

- The new version was never deployed, not even for a moment or for part of the traffic. Check
  `npx wrangler deployments list`, and your Worker's **Deployments** in the dashboard for anything older
  than the ten it shows.
- No branch build, Preview or Version URL of it was ever opened while it could reach this database.
- No stock report shows a code that only the new version writes. The guide
  [names them](./docs/store-emdash/inventory-cutover.md#continue), and says when they count.

The report alone never proves it: a report without those codes, an error and a failed copy all leave the
question open.

- **All true:** build and deploy the old version again by pushing an empty commit to the production
  branch (`git commit --allow-empty`). A rollback in **Deployments** is not enough: it selects a version,
  and
  [cron triggers are deployed separately](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/).
  Keep the attempt's folder. To try again, start from "Close the store", with a new bookmark and a new
  folder.
- **Any of them false, or you cannot tell:** do not deploy the old version. Keep the store closed, keep
  the bookmark and every copy and report, and ask for help. If the new version is live now, follow "You
  merged first, by mistake" below.

### Switch

1. Do anything the release notes ask for before the switch.
2. Run the data query once more. **If it differs from your last result, an old write arrived
   late.** What you checked and backed up no longer describes the store: go back to "Confirm that
   the old version has stopped", then take a new bookmark and check the stock records again, in a new
   folder.
3. Merge the Dependabot pull request. Workers Builds deploys the new version
   to all traffic and restores the cron. Never split traffic between the two versions with a
   gradual deployment.

**Once the new version may have run, the old one must not come back**, not even after an error or an
unclear result. If the build fails, the store stays closed: fix the build, or go through
["Stop before the switch"](#stop-before-the-switch).

### After the switch

1. `npx wrangler deployments status` shows one version at 100%, and the cron is listed again under
   the Worker's **Settings**.
2. Load a product page, place a test order, and check that the product's stock went down by what
   you ordered. Look again 30 minutes later, after the cron's maintenance work has run at least
   twice: stock and orders should still agree.
3. Copy the stock records once more, and run the report. One copy is enough here. Use a new folder each
   time, as before:

   ```bash
   check=../otta-check/after-switch-1
   mkdir "$check"
   python3 ../otta-release/scripts/copy-inventory-snapshot.py <your-database-name> "$check/second.sqlite"
   python3 ../otta-release/scripts/check-inventory-cutover.py "$check/second.sqlite" > "$check/report.json"
   echo $?
   ```

   The guide says
   [what should be gone, what can stay, and what to do about the rest](./docs/store-emdash/inventory-cutover.md#after-the-switch).
4. **While anything in that report is unexplained, delete nothing.** Afterwards, delete what is in
   `../otta-check`, except the list of held units if the guide tells you to keep it.
5. Then delete `maintenance-worker.js` and `wrangler.maintenance.jsonc` too.

**If the old version turns out to have written after the switch** (it appears in **Invocations by
version**), close the store again, keep the data as it is, check the stock records again in a new
folder, and compare the affected products' stock with a physical count before you reopen the new version.

### If something goes wrong

- **You merged first, by mistake.** Do not roll back: the new version has already written, and the
  old one does not understand what it wrote. Take a bookmark now, check that only the new version
  is deployed, and compare stock with your orders, starting with products that sold during the deploy.
  Check the stock records as in step 3 of ["After the switch"](#after-the-switch), and follow that part
  of the guide. If it tells you to close the store, use the maintenance Worker. Never reopen the old
  version, whatever the report says.
- **You need to go back after the switch.** Deploying the old version again is **not** safe on its
  own, for the same reason, and a Worker rollback
  [does not change the database](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).
  Restoring the bookmark does undo the new version's writes, but it also discards every order,
  cart and customer since then. Close the store and prefer a fixed new version. The guide's
  ["Going back"](./docs/store-emdash/inventory-cutover.md#going-back) says why a clean report does
  not change this.

### A site deployed by hand, or on Postgres

**By hand** (DEPLOYMENT.md §2.1 to §2.5): the same steps, run in `sites/staging`, copying
`wrangler.local.jsonc` instead of `wrangler.jsonc`, and passing `--config wrangler.local.jsonc` to
the other `wrangler` commands and to `copy-inventory-snapshot.py`. Skip fetching Otta: once you have
merged its new code, both scripts are in your checkout, at `../../scripts/`. Keep the copies
outside it: run `mkdir -p ../../../otta-check`, and use `../../../otta-check` wherever these steps say
`../otta-check`. Merging Otta's code into your checkout deploys nothing. The switch is your own build and
plain `wrangler deploy` (§2.1), with `"preview_urls": false` in `wrangler.local.jsonc` first:
`sites/staging/wrangler.jsonc` does not set it. Before you merge, write down the commit you last
deployed. If "Stop before the switch" lets you reopen the old version, check out that commit, then build
and deploy it: building your merged checkout would deploy the new version.

**On Postgres:** the same order. Stop **every** process that runs the store, scheduled jobs
included, and confirm that none is left and that no database session of theirs is open. Back up
with `pg_dump`, then start only the new version. Never do a rolling restart. The stock check is not
available on Postgres: the report reads SQLite only. The rule in "Stop before the switch" is the same:
start the old version again only if you know that the new one has never run on this database.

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

## Otta 0.3.0 renames three coupon indexes

**Every store on Workers Free needs this for the `0.3.0` bump; a store on Workers Paid does
not.** `0.3.0` replaces three single-field indexes on `coupon_redemptions` with composites, so
releasing an order's coupon uses stops reading every redemption in the store (#652):

| `0.2.0` (dropped) | `0.3.0` (built) |
|---|---|
| `idx_plugin_otta_coupon_redemptions_couponId` | `idx_plugin_otta_coupon_redemptions_couponId_holdsUse` |
| `idx_plugin_otta_coupon_redemptions_orderId` | `idx_plugin_otta_coupon_redemptions_orderId_holdsUse` |
| `idx_plugin_otta_coupon_redemptions_idempotencyKey` | `idx_plugin_otta_coupon_redemptions_idempotencyKey_holdsUse` |

EmDash 1.5.x checks the indexes it tracks against Otta's declared names before the first
state-changing Otta request of each new isolate. A name it does not track starts a full
re-sync of every Otta index, about 145 D1 queries, and that request waits for it. On Workers
Free (50 queries a request) the re-sync is cut off long before it reaches `coupon_redemptions`,
so it never converges, and every Otta request answers `503 STORAGE_INDEXES_NOT_READY` until the
three new names are tracked. Take ONE of these routes. Count Otta's tracked indexes first
("EmDash 1.3.1 to 1.5.0", step 2): if it is not exactly 50 (51 with `mcp: true`), take route (a).

**Route (a): a Workers Paid window.** Move the account to Workers Paid (1000 queries a request),
push the bump, and once the deploy is live load a product page: its Otta request is a POST and
runs the re-sync, which finishes. Then check the three new names BY NAME (the dashboard's D1
console, or from your machine; both bypass the Worker's cap):

```bash
npx wrangler d1 execute <your-database-name> --remote --command \
  "SELECT index_name FROM _plugin_indexes WHERE plugin_id = 'otta' AND collection = 'coupon_redemptions' ORDER BY index_name"
```

It must return exactly these seven rows:

```text
idx_plugin_otta_coupon_redemptions_couponId_holdsUse
idx_plugin_otta_coupon_redemptions_couponId_state
idx_plugin_otta_coupon_redemptions_createdAt
idx_plugin_otta_coupon_redemptions_holdsUse
idx_plugin_otta_coupon_redemptions_idempotencyKey_holdsUse
idx_plugin_otta_coupon_redemptions_orderId_holdsUse
idx_plugin_otta_coupon_redemptions_redemptionId
```

and `SELECT count(*) FROM _plugin_indexes WHERE plugin_id = 'otta'` must return 50 (51 with
`mcp: true`). Then the check costs one query again and the store can go back to Free.

**Route (b): rename them yourself, from your machine, before you push.** `wrangler d1 execute`
goes through Cloudflare's API, not the Worker, so the Worker's query cap does not apply. Take it
only when both hold; otherwise take route (a):

- the count of Otta's tracked indexes is exactly 50 (51 with `mcp: true` already on), and
- the store's writes fit in one UTC day. The three `CREATE INDEX` statements write about one
  index row per row of `_plugin_storage` each, every plugin's rows included, so about three
  rows written per row. Measure it:

  ```bash
  npx wrangler d1 execute <your-database-name> --remote \
    --command "SELECT count(*) AS storage_rows FROM _plugin_storage"
  ```

  Three times `storage_rows`, plus the store's normal writes for that day, must stay under
  Workers Free's **100,000 rows written a day**: in practice, about **30,000** `storage_rows`
  or fewer. Past the limit every D1 write fails, orders included, until 00:00 UTC. Run it
  **early in the UTC day**, never after a sale.

Save this as `otta-0.3.0-coupon-indexes.sql`:

```sql
CREATE INDEX IF NOT EXISTS "idx_plugin_otta_coupon_redemptions_couponId_holdsUse" ON _plugin_storage(plugin_id, collection, json_extract(data, '$.couponId'), json_extract(data, '$.holdsUse'));
CREATE INDEX IF NOT EXISTS "idx_plugin_otta_coupon_redemptions_orderId_holdsUse" ON _plugin_storage(plugin_id, collection, json_extract(data, '$.orderId'), json_extract(data, '$.holdsUse'));
CREATE INDEX IF NOT EXISTS "idx_plugin_otta_coupon_redemptions_idempotencyKey_holdsUse" ON _plugin_storage(plugin_id, collection, json_extract(data, '$.idempotencyKey'), json_extract(data, '$.holdsUse'));
INSERT INTO _plugin_indexes (plugin_id, collection, index_name, fields) VALUES ('otta', 'coupon_redemptions', 'idx_plugin_otta_coupon_redemptions_couponId_holdsUse', '["couponId","holdsUse"]'), ('otta', 'coupon_redemptions', 'idx_plugin_otta_coupon_redemptions_orderId_holdsUse', '["orderId","holdsUse"]'), ('otta', 'coupon_redemptions', 'idx_plugin_otta_coupon_redemptions_idempotencyKey_holdsUse', '["idempotencyKey","holdsUse"]') ON CONFLICT (plugin_id, collection, index_name) DO UPDATE SET fields = excluded.fields;
DROP INDEX IF EXISTS "idx_plugin_otta_coupon_redemptions_couponId";
DROP INDEX IF EXISTS "idx_plugin_otta_coupon_redemptions_orderId";
DROP INDEX IF EXISTS "idx_plugin_otta_coupon_redemptions_idempotencyKey";
DELETE FROM _plugin_indexes WHERE plugin_id = 'otta' AND collection = 'coupon_redemptions' AND index_name IN ('idx_plugin_otta_coupon_redemptions_couponId', 'idx_plugin_otta_coupon_redemptions_orderId', 'idx_plugin_otta_coupon_redemptions_idempotencyKey');
```

Run it **before** pushing the bump: after the database migrations ("EmDash 1.3.1 to 1.5.0",
step 3), and before the push.

```bash
npx wrangler d1 execute <your-database-name> --remote --file otta-0.3.0-coupon-indexes.sql
```

**If it errors partway, run it again.** Every statement is safe to repeat (`IF NOT EXISTS`,
`IF EXISTS`, an upsert, a delete), and a second run leaves exactly the same indexes.

Running it first is safe for the `0.2.0` store still serving. Its EmDash (1.3.1) has no index
check on requests. Its coupon reads either never used the three dropped indexes, or move to the
new composites: the delete guard counts through `(couponId, holdsUse)`, and the
`releaseByOrder` and `release` lookups already read the host's own `created_at` index. Its
writes do not depend on which indexes exist. 1.3.1's only index work is a sync once per Worker
process at the end of a scheduled tick. On Workers Free that sync is cut off long before it
reaches `coupon_redemptions`. If it ever got there, it would put the three old indexes back; the
first `503` after the push would show that, and running the script again fixes it.

Then push the bump, and once the deploy is live run route (a)'s two checks: the same seven
names, and 50 (51). The first Otta request's check is then one query, and it passes. **If a
product page or cart answers `503 STORAGE_INDEXES_NOT_READY` after the push, run the script
again** and reload. The `CREATE INDEX` statements are EmDash's own (its `generateCreateIndexSql`),
so EmDash treats the result exactly as if it had built them.

How this was checked:
- `packages/plugin/test/storage-index-sync-cost.test.ts` replays this exact block, read from this
  file, against a store synced with `0.2.0`'s layout. It shows EmDash 1.5's check then passes in
  one query, and that a second run changes nothing.
- `packages/store-emdash/test/coupon-index-rename-preflight.test.ts` runs `0.2.0`'s own coupon
  reads before and after the block. They return the same answers, and none plans worse.
- Both ran on SQLite with EmDash's schema, not on a real D1 database.

## EmDash 1.3.1 to 1.5.0

The Otta release after `0.2.0` that moves EmDash (its release notes say so) needs `emdash` and
`@emdash-cms/cloudflare` at exactly `1.5.0`, together. Since 1.5.0, `@emdash-cms/cloudflare`
declares `emdash` as an exact peer, so npm refuses (`ERESOLVE`) a `package.json` where the two
differ. Astro, `@astrojs/cloudflare`, `@astrojs/react`, React and wrangler do not move: 1.5.0
asks for `astro >=6`, `@astrojs/cloudflare >=12`, `wrangler >=4.99.0` and React 18 or 19.
`@emdash-cms/auth-atproto`, a new peer of `emdash`, is optional; a store does not need it. No
repository file changes, so the template contract stays at 1.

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
   **Otta `0.3.0` renames three of them** (on `coupon_redemptions`, #652), and 1.5.0's index check
   compares index NAMES, so the first Otta request after this bump re-syncs every index Otta
   declares, about 145 D1 queries, **whatever the count**. On Workers Paid that finishes on the
   first request and the store needs nothing more. **On Workers Free (cap: 50 queries a request) it
   never finishes:** each attempt is cut off around the 50th query, long before the sync reaches
   `coupon_redemptions`, so nothing it tracks changes and the next attempt fails the same way.
   Every Otta request of every new isolate then answers `503 STORAGE_INDEXES_NOT_READY` (product
   pages without price or add-to-cart, carts that look empty, checkout refused, Stripe retrying
   its webhooks) and the store does not recover on its own
   ([DEPLOYMENT.md](./DEPLOYMENT.md) §5, "EmDash's index sync cannot finish on Workers Free").
   **So every store on Workers Free must take one of the two routes in
   ["Otta 0.3.0 renames three coupon indexes"](#otta-030-renames-three-coupon-indexes) below
   for this bump, whatever its count.**

   The count says which route. At exactly 50 (51 with `mcp: true` already on), the store is
   otherwise fully indexed and either route works (route (b) only for a store with about 30,000
   rows of plugin storage or fewer; it says how to count them). Any other count means other indexes are
   missing too, and only route (a), a Workers Paid window, fixes that. A store that has run on
   Workers Free under 1.3.x is likely to be short: 1.3.x ran the same sync under the same cap and
   never retried it within a Worker process. **On Workers Free, turn on `mcp: true` in a later
   deploy, not in this bump:** it adds one more missing index. The count is a guide, not proof: a
   stale extra index beside a missing one also counts 50, so check the three names (route (a)'s
   query), and treat a `503 STORAGE_INDEXES_NOT_READY` in step 5 as the real signal. **This was
   worked out from EmDash's source and a local SQLite measurement
   (`packages/plugin/test/storage-index-sync-cost.test.ts`), not on a real Free store**; confirm
   it on one before relying on it.
3. **If the first two queries are both empty**, `092` and `095` have nothing to do, and no maintenance window is
   needed. Apply the migrations from your machine, then deploy:

   ```bash
   # in your store's repository, after bumping the versions in package.json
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
