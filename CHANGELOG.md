# Changelog

All notable changes to `@huloglobal/vendure-plugin-payments` are
documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and this project
adheres to [semantic versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.2] — 2026-12-14

### Fixed
- **MySQL 8.** The hosted page's session columns `completingAt`, `sessionCount` and `payLink` are added at start-up with `ADD COLUMN IF NOT EXISTS`, which MySQL 8 rejects with a syntax error that the plugin took for "already exists". So on MySQL 8 the columns were never added, and opening the hosted checkout page or a pay link failed. The indexes `idx_hpt_channel` and `idx_hulo_payment_txref` and the unique `uq_hs_order_variant` (`CREATE [UNIQUE] INDEX IF NOT EXISTS`) were never made there either. Licence SDK 0.16.1 turns each statement into an `information_schema` check and a plain one. Nothing changes on MariaDB or PostgreSQL.
- The admin's channel and payment-method lookups go through the licence SDK's dialect adapter like the rest of the plugin's SQL.
- Needs `@huloglobal/vendure-licence-sdk` 0.16.1 or later (MySQL 8 support; ids as numbers on PostgreSQL).

### Changed
- Checked on MySQL 8.4, MariaDB 12 and PostgreSQL 17: the full end-to-end suite passes on each, as a fresh install and as an upgrade from 0.6.1 and 0.3.8.

## [0.6.1] — 2026-12-10

### Security
- Adyen `liveUrlPrefix` must be a plain host label, so the API key can only go to Adyen.
- The hosted payment page accent colour must be a colour value (no CSS injection from settings).

## [0.6.0] — 2026-12-04

### Changed
- Update and security notices now come from the HULO licence server and only for installs with a valid licence key or an active evaluation (the request sends the plugin name, its version and the key or evaluation token; nothing about the shop's customers). Installs without one see no update banner, and the one-click "Update now" says to use npm or yarn instead. Installing any version from npm is unaffected.
- The admin shows a security banner when the installed version is affected by a published HULO security advisory, naming the advisory and the fixed version.
- Licence notices: `LICENSE` now states plainly that the AGPL-3.0 applies to this package however it was obtained (GitHub or npm), with no separate licence for the npm build, and explains section 13 for modified versions used over a network; SPDX and copyright headers in every source file; README "Licence and source code" section.

### Added
- The admin page shows a "source code" link to this exact version on GitHub (AGPL section 13) and a support line: support is for licensed customers, quoting the licence key or order number.
- Requires @huloglobal/vendure-licence-sdk ^0.16.0.

## [0.5.1] — 2026-12-02

### Changed
- **The 14-day evaluation can no longer be reset.** It now belongs to the shop, not the machine: the
  plugin reports its `publicBaseUrl` host and the HULO licence server keeps one evaluation per site
  (localhost and private hosts are keyed on the install's public address network). A reinstall, a
  new database or a new container hostname picks up the original evaluation; once it has ended it
  stays ended. Days left come from a signed answer counted on a monotonic clock, so changing the
  system clock or blocking the licence server can't extend it. Licensed installs are unaffected.
- Requires `@huloglobal/vendure-licence-sdk` ^0.15.8.

## [0.5.0] — 2026-11-16

Improvement round. Payment behaviour is unchanged; ops alerts look different and operators outside the default
channel see less.

### Changed
- **Ops alert e-mails** (disputes opened and closed, a provider confirming a different amount, a renewal that
  failed or ended the subscription, a subscription that could not be created) now use the shared e-mail design:
  a compact 600px card with the channel's logo or brand name over an accent bar, an info box with the order,
  provider, amount and references (references in a monospace font), a warning box where something needs doing,
  an *Open Payments in Admin* button and a sign-off. Every alert has an HTML and a plain-text part (before, text
  only). Amounts are formatted in the order's currency instead of raw minor units.
- Branding comes from the channel's hosted-page settings (brand name, accent colour when changed, logo). New
  optional `email` plugin option as the fallback for every channel: `accentColor` (default `#155dfc`), `logoUrl`,
  `storeName`, `supportEmail`, `footerText`.
- `renderEmail()` is exported for hosts that want their own payment e-mails in the same design.
- Dev dependencies: `@nestjs/schedule` ^12.0.4, `mysql2` ^3.24.6.

### Fixed
- **Channel scoping of subscriptions.** An administrator working in a non-default channel could list every
  channel's subscriptions (with customer e-mail addresses) and cancel, pause or resume them. The list is now
  limited to the operator's channel, and the actions answer 403 for another channel's subscription (404 for an
  unknown id). The dashboard's subscription figures and configured providers follow the dashboard's channel.
- The webhook event log (`GET /hulo-payments/events`) has no channel, so it is now shown only in the default
  channel; other channels get an empty list.
- The Providers tab listed every channel's payment methods and channels to operators of a single channel; it now
  lists their channel's only.
- A provider pay link asked for a **disabled** payment method by code was issued anyway; it is now refused
  (`no-provider`, "payment method … is disabled").
- An unknown or mistyped hosted-page link (404) now carries the same no-store, no-framing security headers as
  every other hosted-page response.

## [0.4.0] — 2026-11-13

Parity with HULO Payments for WordPress. Existing payment behaviour is unchanged by default: Stripe sessions,
captures, refunds made from Vendure and webhooks work exactly as in 0.3.8.

### Changed (tiers)
- **Pay links are free.** The admin's Pay by link tab and `POST /hulo-payments/pay-link` no longer need a
  licence. Provider links for the licensed providers (Adyen, PayPal, Mollie, Square, Checkout.com, Coinbase
  Commerce) still do, as those providers do everywhere; Stripe links and hosted-page links are free.
- **The weekly report and the set-up checklist are licensed** (licence or evaluation). On the free tier the
  scheduler sends nothing, *Send me a test* answers 402 and `GET /hulo-payments/setup` returns no items
  (`premium: false`). The report's settings and history are kept; it resumes when a licence is activated.
- `PREMIUM_FEATURES` (admin banners, weekly report) now lists what a licence really adds: the eight other
  providers, subscriptions, saved cards, surcharges, fallback after a decline, and the weekly report and
  checklist. The hosted checkout page and provider routing were listed as licensed but have always been free.

### Added
- **Fallback after a decline (licensed; fixes B9).** The per-channel *Fall back to the next provider on
  decline* setting was saved and shown but never read. Now, with a licence and the switch on, a failed
  payment or session on the hosted page answers with `fallback` (the other methods, next in the routing
  order first) and the page moves the failed method to the end and highlights the next one. Storefronts with
  their own checkout get the same order from `huloPaymentProviders(failedMethodCode: "…")` (new optional
  argument). Nothing is charged automatically. Unlicensed, or with the switch off, nothing changes.
- **Hosted-page pay links (free).** A pay link can now be this shop's own hosted payment page for the order
  (`mode: 'hosted'`, the default when no `methodCode` is given), offering every method enabled on the
  order's channel, bank transfer and pay later included, for 1 hour to 30 days. Paying it records the
  payment exactly like a checkout and turns the link's ledger row to `ok`. `GET /hulo-payments/pay-links?orderCode=`
  lists an order's links.
- **`PayLinkService`** (alias `HuloPayLinkService`) — a stable, exported service API for pay links
  (`createPayLink(ctx, { orderCode, amount?, currency, description, customerEmail?, returnUrl?,
  expiresInHours?, reference?, metadata? }) → { url, ref }`, plus `create(ctx, input)`,
  `listForOrder(orderCode)` and `PayLinkError` codes) so other plugins (HULO Quotations) can issue "Pay now",
  deposit and balance links. Documented in the README.
- **Part payments by link (free).** A pay link with an `amount` below what is left to pay is a Stripe link
  for that amount; paying it adds a partial payment, and the order reaches PaymentSettled only once its
  settled payments cover the total (deposit, then balance). Stripe accepts an intent below the order total
  only when the plugin stamped it `huloPartial` server-side; every other payment still has to match the total
  exactly. A link can never be for more than is left to pay.
- **Dashboard-refund reconciliation (free, per channel, off by default).** With Settings → Routing → *Record
  refunds made in the provider's dashboard* on, a refund made in Stripe's (or another provider's) own
  dashboard becomes a Settled Vendure refund on the order's payment, keyed by the provider's refund id, with
  an order-history note and one ledger row. A second event for the same refund (Stripe sends
  `charge.refunded` and `refund.updated`) changes nothing; Stripe events that name no refund (API versions
  from 2022-11-15) read the payment's refunds back; Mollie's running total is reconciled against the refunds
  Vendure already has. Never more than is left to refund. Refunds made from the order page are recognised
  (their ledger row, or a refund still in flight, in which case the event is answered 500 and redelivered)
  and are never counted twice. Payments made by another integration on the same provider account are not
  touched.
- **Per-IP rate limits on the public routes**: hosted page `GET` 120/min, its `/session` and `/complete`
  calls 40/min, provider webhooks 1200/min, CSP reports 60/min; `429` with `Retry-After` over the limit.
  Configurable with the new `rateLimits` option (`false` turns them off). Behind a reverse proxy on a private
  address the client IP is taken from `CF-Connecting-IP` / `X-Forwarded-For` / `X-Real-IP`.
- Stripe: `listRefunds` on the provider contract (`GET /v1/refunds?payment_intent=`); `refundedTotal` on
  normalised refund events (Stripe `charge.refunded`, Mollie).

### Fixed
- Saving settings through `POST /hulo-payments/settings` keeps the stored value of any field the request
  leaves out (it used to reset it).

### Docs
- README: pay links and the service API, fallback, refund reconciliation, rate limits, tiers table (no card
  is needed for the evaluation), the full webhook path (`<publicBaseUrl>/hulo-payments/webhook/hulo-stripe`)
  and which providers report disputes (Stripe, Adyen, PayPal, Mollie, Square, Checkout.com, GoCardless).

### Upgrade notes
- New columns are added on boot: `hulo_payment_settings.reconcileRefunds` (default 0) and
  `hulo_hosted_session.payLink` (default 0). No data changes.
- `POST /hulo-payments/pay-link` without `mode` and without `methodCode` now makes a hosted-page link (it
  used to pick the first provider that supports links). Pass `mode: 'provider'` for the old behaviour.

## [0.3.8] — 2026-11-13

### Fixed
- **Hosted payment page charges the recalculated total on Vendure 3.8+.** Vendure 3.8 recalculates prices,
  promotions and shipping when an order moves to `ArrangingPayment`. The hosted page moved the order there and
  then created the provider session (Stripe PaymentIntent etc.) from the order it had loaded before the
  transition, so a price or promotion change since the cart was built could open a session for the old total.
  The order is now reloaded after the transition. No change on Vendure 3.5 to 3.7.

### Security
- **Admin REST routes refuse a Shop-API session on Vendure 3.8+.** Vendure 3.8 binds every session to the
  API it was created on and refuses Shop-API sessions on the Admin API (GHSA-5fpx-9m35-w745), but it does not
  check REST routes added by plugins: an administrator's storefront session still carried their admin
  permissions into the HULO Payments admin REST routes (providers, payment methods, ledger, licence). Those routes now also require a session created on the Admin API
  (`isAdminApiSession` from the licence SDK 0.15.6, the same rule as Vendure's own AuthGuard). The admin UI
  is unaffected; administrators logged in before the 3.8 upgrade log in again once, as Vendure already
  requires. No change on Vendure 3.5 to 3.7.

### Compatibility
- **Tested with Vendure 3.8.2** (NestJS 12, `@nestjs/graphql` 14, Apollo Server 5), as well as 3.5 to 3.7.
  The peer range stays `@vendure/core >=3.5.0 <4.0.0`; nothing here needs 3.8.
- Requires `@huloglobal/vendure-licence-sdk` ^0.15.6.

## [0.3.7] — 2026-11-05

### Fixed
- **Ops e-mails and the weekly report failed when the mail server was slow to greet.** The plugin's SMTP transport allowed 5 seconds to connect and 5 seconds for the server's greeting. A mail server may hold its greeting while it checks the sending host's reverse DNS (Gmail has taken just over 5 seconds), so the weekly report and ops e-mails (disputes, failed renewals) failed with "Greeting never received". Connecting and the greeting now get 30 seconds each, and a whole send may take 60 seconds instead of 12. The socket idle timeout is 45 seconds instead of 10. It also runs while the server has not greeted yet, so it is longer than the greeting timeout, and a server that never greets is still reported as "Greeting never received" rather than a bare "Timeout". The ops webhook was not affected.
- **A failed-renewal webhook no longer waits for the ops e-mail.** When Stripe, PayPal or Mollie reported a failed renewal (`subscription.payment_failed`), the plugin answered the provider only after the ops alert (webhook and e-mail) had gone out, so a slow or unreachable mail server could hold the reply past the provider's timeout. The provider then showed a failed delivery and sent the event again (it was not applied twice). The alert is now sent in the background, as dispute and amount-mismatch alerts already were. The subscription is still marked past due and the failure recorded before the reply.

## [0.3.6] — 2026-11-05

### Package metadata
- The `license` field is now `AGPL-3.0-only`, matching `LICENSE`, which grants the GNU Affero
  General Public License version 3 (it said `AGPL-3.0-or-later`). Published npm builds remain under the
  separate commercial licence described in `LICENSE`. No code changes.

## [0.3.5] — 2026-11-04

### Fixed
- **PostgreSQL: a renewal is charged once.** With licence SDK 0.15.3 or older, the claims that stop double processing always looked successful on Postgres. The hourly renewal job and an admin "run now" could both charge the same subscription renewal, and two overlapping completions of one hosted checkout link could both run. The plugin now requires licence SDK `^0.15.4`, and each goes through once. The first weekly report is no longer skipped either (it used to start a week late). MySQL and MariaDB were not affected.
- **PostgreSQL: a licence key activated in the admin is now stored.** The plugin's licence store left out the conflict column that the Postgres upsert needs, so saving a key failed. Pasting a key into the admin applied it, answered with a server error and did not store it, so the plugin was unlicensed again after a restart. A key bought from the admin, which installs itself, was not stored either. MySQL and MariaDB were not affected.

### Package metadata
- A shorter `description` that npm shows in full (npm cuts descriptions at 255 characters).

## [0.3.4] — 2026-11-04

### Documentation
- The README now shows the plugin logo, hosted on huloglobal.com so it displays on npm and GitHub alike, linking to the product page. No code changes.

## [0.3.3] — 2026-11-03

### Security
- **Provider confirmations are bound to the exact order, amount and currency.** A client-supplied provider reference could mark a different (or larger) order paid:
  - Adyen: a completed Drop-in session of any order was accepted for any other order. The session's `reference` must now be the order code, and when Adyen reports the session's payments the authorised amount and currency must match the order.
  - GoCardless: the billing request's order reference was optional and its amount/currency unchecked (a pending request for a smaller basket authorised the new total). Both are now required to match.
  - Coinbase Commerce: the charge's price was never compared with the order and its order reference was optional; a completed charge for a smaller basket settled the order at its full total. Both now must match.
  - Square: a payment looked up by `paymentId` was accepted for any order. Its `reference_id` and currency must now match.
  - PayPal, Mollie, Braintree, Checkout.com, Stripe: the order reference check was skipped when the provider object had none (PayPal orders can be created in the browser with the public client id; Mollie payment-link payments carry no metadata). The reference is now mandatory (Mollie: metadata or the `Order <code>` description), PayPal orders must have exactly one purchase unit, Braintree and Checkout.com currencies are checked.
- **Webhook confirmations must cover the payment.** A `payment.authorized` / `payment.settled` event whose amount or currency differs from the Authorized Vendure payment no longer settles it; a `failure` ledger row and an ops notification (`payments.amount_mismatch`) are written instead. An Adyen session payment, recorded at the order total before its AUTHORISATION arrives, is only settled by an AUTHORISATION for that amount.
- **Surcharges follow the method actually charged.** The payment handler refuses a payment whose `hulo-surcharge:` line is not exactly the fee configured for the payment method being charged (no fee, another method's fee, or a fee computed on an older basket). `huloCreatePaymentSession` and the hosted checkout page now apply the chosen method's fee before creating the provider session, so the session amount includes it; storefronts that add a payment without a session must call `huloApplyPaymentSurcharge` with the method they pay with. Webhook-recorded pay-by-link payments are not re-checked.

## [0.3.2] — 2026-10-28

### Changed
- Every install now gets a 14-day evaluation with all features on and no card (granted by the HULO licence server). The licence banner's buttons read **Subscribe**: during the evaluation the first charge falls on the day it ends, so there is no second free trial.

## [0.3.1] — 2026-10-11

### Fixed
- Admin UI build error (TS2352) in the payment-method detail panel's handler-args reader under the Angular production compiler.

## [0.3.0] — 2026-10-11

### Added
- **Weekly report.** Monday 08:00 server-local, from the ledger: payments
  settled and value, refunds, disputes opened, active subscriptions and
  MRR, pay-by-link takings and failed renewals recovered, each against the
  previous week, with next steps from the set-up checklist. Settings →
  **Weekly report** card (on/off, recipient with the default shown, last /
  next send, **Send me a test**, **Preview**). Endpoints
  `GET/POST /hulo-payments/digest/settings`, `POST …/digest/send-test`,
  `GET …/digest/preview`. Uses the ops SMTP transport; nothing is sent
  without `SMTP_*`. Worker-only, once per install across replicas, off
  with `disableScheduler`.
- **Set-up checklist** at the top of the Payments overview
  (`GET /hulo-payments/setup`): provider connected, method enabled on a
  channel, `hostedReturnHosts` set, ops email, webhook secret for every
  connected provider, first payment taken. Replaces the "Three steps"
  card. "Hide" is remembered in the browser and the card returns if a
  done item comes undone.
- **Dashboard widget** (Dashboard → Add widget → Payments): 7-day
  takings, settled payments and disputes, the licence notice, and a link
  to the page (`GET /hulo-payments/widget`).
- **Usage stats** (last 30 days, numbers only) sent with the evaluation
  ping and, after purchase, the daily heartbeat: `paymentsSettled`,
  `volumePence`, `refundedPence`, `disputesOpened`, `subscriptionsActive`,
  `mrrPence`, `payLinkPaidPence`, `renewalsRecovered`.
- **Renewals recovered** tile on the overview (renewals that succeeded
  after a failed attempt, from the ledger), also in `GET /dashboard` as
  `renewalsRecovered`.
- Licence banners: lifecycle notice (trial ending, key expiring,
  evaluation ended) in an amber strip, the premium feature list and "So
  far: …" figures on the trial and free banners, and the trial banner's
  **Email me before it ends** reminder (the existing `eval/remind-me`
  route, which now also remembers the address as the weekly report's
  last-resort recipient). `GET /meta` gains `notice`, `premiumFeatures`
  and `recentStats`.

### Changed
- `@huloglobal/vendure-licence-sdk` `^0.15.1`; the heartbeat reports the jti of the key currently in force (env key, admin activation or buy-from-admin claim), not only the boot-time one.
- 402 responses carry `buyUrl: https://elite.charity/licence/buy/vendure-plugin-payments`;
  the admin UI turns any 402 (or `licence-required` body) into "<action>
  needs a licence — start the free trial or activate a key at the top of
  this page."
- Ops e-mail accepts `SMTP_HOST` as an alias of `SMTP_SERVER` and works
  without `SMTP_USER` (unauthenticated relays).

### Fixed
- Ops alerts (disputes, failed renewals) now honour the per-channel
  **Settings → Operations → Ops email**, falling back to the `ops.email`
  plugin option; the channel setting was saved but never used.

## [0.2.10] — 2026-09-30

### Fixed
- Settings → Payment methods: the description line under a HULO method decodes HTML entities (`&amp;`, `&#39;`, …) that Vendure's rich-text editor stores, so "Card & Apple Pay" no longer shows as `Card &amp; Apple Pay`.

## [0.2.9] — 2026-09-28

Follow-up to the 0.2.8 audit — no new features. One column type change on
`hulo_hosted_session` is applied on boot; nothing else to migrate.

### Added
- **Content-Security-Policy on the hosted page.** A per-request nonce on
  the page's inline script and a policy listing every provider client host
  (Stripe, Adyen via jsDelivr, PayPal, Square, Braintree) for `script-src`,
  `frame-src` and `connect-src`, with `img-src * data:`, `style-src 'self'
  'unsafe-inline'`, `frame-ancestors 'none'`, `base-uri 'none'`,
  `form-action 'self'`. New plugin option `hostedCsp: 'enforce' |
  'report-only' | 'off'` (default `'report-only'`: the policy is sent as
  `Content-Security-Policy-Report-Only` and violations posted to the new
  `POST /hulo-payments/csp-report` route are logged, rate-limited, tokens
  masked). The Stripe hosted flow was verified under `'enforce'` in a real
  browser (Payment Element mounted, session created, zero violations).
- **Postgres corpus test** (`src/pg-corpus.test.ts`, runs when
  `HULO_PG_URL` is set): every SQL statement in `src/**` is translated by
  the licence-sdk adapter and prepared against a scratch PostgreSQL 17 with
  quoted-camelCase stand-ins for the Vendure tables the plugin reads.
  66 statements pass.

### Changed
- Unit test files are no longer compiled into `dist` (they were published
  with the package before).

### Fixed
- **Adyen pay-by-link never recorded a payment.** `confirmPayment` insisted
  on a Drop-in `sessionId` + `sessionResult`, which a payment link does not
  have. The AUTHORISATION / CAPTURE notification now confirms the payment
  (Authorized or Settled per the event, `transactionId` = pspReference,
  amount and currency checked against the order). The facts are registered
  by the webhook path and consumed once by the handler, so a storefront
  cannot forge a `pspReference` through `addPaymentToOrder`.
- **Adyen manual capture from the order page** could not re-check the
  session: `sessionResult` is now kept in the payment metadata.
- **Webhook settle mark** (`markSettledByWebhook`) is a map with a 60 s
  TTL and is cleared in a `finally` around `settlePayment`, so a failed
  settle can no longer leave a stale "trust me" entry for that payment.
- **Renewals counted twice in the ledger.** Stripe renewal intents are
  stamped `huloRenewal` and their `payment_intent.*` events ignored; Adyen
  notifications whose merchant reference is a scheduler reference
  (`<order>-R<yyyymmdd>-<variant>-a<n>`) are ignored. The scheduler's
  `renewal` row is the only one.
- **Refund webhooks settled the wrong refund.** `refund.settled` now
  targets the Vendure refund by the provider's refund id (Stripe `re_…` from
  `charge.refunded`'s refund list or the new `refund.updated` /
  `charge.refund.updated` handling, Adyen's REFUND pspReference), then by
  exact amount, then the only pending one — never "the first pending refund"
  when several are open. A refund already settled from the handler is not
  written to the ledger a second time.
- **Adyen sessions** now include a "Shipping & fees" line for
  `amount − Σ lines` (Klarna / Afterpay reject sessions whose lines do not
  sum to the amount).
- **Hosted page GET froze carts.** Opening the link moved the order to
  `ArrangingPayment`, so link previews and crawlers locked baskets. The GET
  is read-only (an `AddingItems` order still lists its providers); the
  transition happens in `POST …/session`, before the provider session is
  created.
- **Mollie `cancelSubscription`** uses the stored customer reference instead
  of listing up to 250 subscriptions to find it; the provider contract
  gained an optional `providerCustomerRef` argument.
- **UUID id strategy.** `hulo_hosted_session.orderId` was `INT`; it is now
  `VARCHAR(36)` (widened on boot with a guarded `ALTER`, MariaDB/MySQL and
  Postgres) and compared as text.

## [0.2.8] — 2026-09-28

Reliability and security pass — no new features. Two columns on
`hulo_hosted_session`, a unique key on `hulo_subscription`, one index on
`hulo_payment_txn` and a best-effort index on Vendure's `payment` table are
added on boot; nothing to migrate.

### Security
- **Hosted checkout page.** Values embedded in the page script are
  serialised so they can never close the script block; `returnUrl` and
  `cancelUrl` must be absolute http(s) URLs (optionally restricted with the
  new `hostedReturnHosts` option); `methodCode` and `locale` are validated;
  client metadata is allow-listed and server-side session ids win; provider
  and Vendure error text no longer reaches the customer; clickjacking and
  referrer headers are set; each link allows at most 30 provider sessions;
  expiry is stored as a date (no UTC/local drift); expired rows are purged.
- **Permissions and scoping.** Self-update and licence activate/deactivate
  need SuperAdmin; admins in a non-default channel only see and act on that
  channel's ledger, settings, methods and connections; settings, pay-link
  return URLs, days and e-mails are validated; short secrets are fully
  redacted; the licence lead request times out after 8 s.

### Fixed
- **Webhook-created payments.** Payments recorded from a webhook (pay-by-link
  completion, a redirect-flow `payment.settled` arriving before the customer
  returns) called `addPaymentToOrder` outside a transaction, which Vendure
  3.7 rejects; the event was then marked processed and lost. Every webhook is
  now applied inside one transaction with the order row locked, in the
  order's own channel with that channel's method code.
- **Duplicate payments.** A webhook racing the customer's own completion (or
  Stripe's `checkout.session.completed` + `payment_intent.succeeded` pair)
  can no longer record two payments: both paths lock the order and skip a
  reference that is already on a live payment. The hosted `/complete` route
  also holds a one-minute lease on the session row so a double submit is
  answered from the order's state.
- **Payment matching** ignores Declined/Cancelled/Error payments, so an
  Adyen decline-then-retry settles the retry instead of the failure.
- **Webhook redelivery.** A processing error now releases the idempotency
  claim and answers 5xx, so the provider redelivers instead of the paid
  event being lost.
- **Subscription double charge.** Due renewals are claimed with a
  conditional `UPDATE` before the provider is called (the hourly cron and
  the admin "run now" run in different processes); the charge reference
  includes the attempt number so a retry never replays a cached refusal.
  Subscription rows are claimed with a pending row + unique key before the
  provider subscription is created (the bus fires for PaymentAuthorized and
  PaymentSettled seconds apart). Monthly and yearly periods are calendar
  arithmetic instead of 30/365 days. The plugin registers `ScheduleModule`
  itself, so renewals run on hosts that never wired it; `disableScheduler`
  is honoured.
- **Postgres.** Raw queries on Vendure tables quote their camelCase columns
  (`channelId`, `paymentMethodId`, `transactionId`, `orderId`); the
  subscription updater no longer quotes the plugin's own columns; the
  channel lookup goes through the dialect adapter. Payment methods were
  silently absent on Postgres before.
- **Handler args.** Numeric strings with leading zeros (UK account numbers,
  sort codes) stay strings instead of being converted to numbers.
- **Stripe pay-by-link** uses one line for the order total so the intent
  equals `order.totalWithTax` and the webhook accepts it; **GoCardless
  refunds** send the required `total_amount_confirmation`; refund
  idempotency keys are per minute, not per second.
- Ops alerts never hold a webhook response (dispute alerts are
  fire-and-forget), use one pooled SMTP transport with timeouts and log
  non-2xx replies. `ALTER TABLE … IF NOT EXISTS` is replaced by an
  information-schema check (MySQL 8 boots again).

### Changed
- Admin UI: OnPush change detection, `trackBy` on every table, daily bars
  computed once per load, tab switches keep loaded data (Refresh reloads),
  every provider named in Transactions/Subscriptions/Routing and available
  in the Surcharges table, the providers cache expires after 60 s and is
  cleared after Connect, the pay-by-link capability chip reads the right
  key, the method panel shows the method being edited, and the action-bar
  button needs only ReadOrder.
- `hulo_payment_event` rows older than 180 days and expired hosted sessions
  older than 7 days are purged.

## [0.2.7] — 2026-09-25

### Fixed
- Payments → Payment methods tab: every channel cell stacks its status chip and buttons left-aligned with the same widths, columns are fixed-width and rows vertically centred, so nothing drifts out of line on multi-channel installs.

## [0.2.6] — 2026-09-25

### Fixed
- Settings → Payment methods: the status chips sit in their own fixed column (mark · status · name), so they line up down the page whatever the method name length; the Payment methods tab's status chips and buttons share fixed widths for the same reason.

## [0.2.5] — 2026-09-25

### Fixed
- **Sharing a Stripe account with Vendure's own Stripe plugin no longer produces webhook errors.** Events for PaymentIntents the plugin did not create (they lack its `vendureOrderId` stamp) are acknowledged and ignored instead of being applied to the order; the plugin never adds a payment to an order that already carries another method's payment.
- A configured but disabled method still answers its webhook endpoint with 200 after verifying the signature, so the provider does not mark the endpoint as failing while the method is switched off.
- Enabling, disabling or editing a payment method in Settings takes effect immediately (the plugin's method cache is cleared on the Vendure event) instead of after up to 30 seconds.

## [0.2.4] — 2026-09-23

### Added
- **Payment methods tab** on the Payments page: every provider for every channel in one table, one status word per cell (Not added / Not set up / Ready, disabled / Test mode / Live). **Add** creates the payment method on that channel — disabled, no keys, with a descriptive name such as "Adyen · cards, wallets & 100+ local methods" — so it is visible under Settings → Payment methods straight away; **Connect** opens the Connect panel for that channel. "Add every missing method" fills the whole table in one click. The button on Settings → Payment methods now opens this tab.
- `POST /hulo-payments/methods { provider, channelId }` behind it (admin, CreatePaymentMethod), idempotent per provider and channel.

## [0.2.3] — 2026-09-23

### Added
- `huloHostedCheckout(methodCode)`: the storefront can preselect one of the enabled methods, so a "Pay with PayPal" button opens the hosted page straight on PayPal. Without it the page opens on the first method in the channel's order, as before.

## [0.2.2] — 2026-09-23

### Changed
- **Settings → Payment methods reads at a glance.** The Name column of the list now shows, for every HULO method, a brand mark, the name, one status word (Live / Test mode / Ready, disabled / Not set up) and the first line of the description — so twenty methods scan in seconds without opening each one. Other plugins' methods are untouched.
- **Providers tab regrouped.** Providers are listed under four plain headings — Cards & wallets; PayPal, bank & local methods; Crypto; Offline & on account — as compact rows (mark, name, what customers can pay with, one status word). A row expands to the details, dashboard links, its payment methods and the Connect panel; nothing else is on screen until you ask for it.

## [0.2.1] — 2026-09-23

### Added
- **Settings → Payment methods explains itself.** Any payment method that uses a HULO handler now shows a panel under the form: what the provider is, what customers can pay with, what the method supports (holds, refunds, subscriptions, saved cards, pay-by-link), where the keys come from with links to the provider dashboard, a **Test these keys** button that checks the unsaved form values, the webhook URL with a copy button and a saved/not-saved status, and the go-live checklist. Offline methods (bank transfer, pay later) get a plain-language "how it works" instead of keys and webhooks.
- **Connect a payment provider** button on the payment-methods list, opening the Payments page on the Providers tab. The Payments page accepts `?tab=` and `?connect=<provider>` deep links.

## [0.2.0] — 2026-09-22

### Added
- **Hosted checkout page.** `huloHostedCheckout(returnUrl)` returns a URL the storefront redirects to; the page shows every enabled method in the channel's preferred order, drives each provider's own client (Stripe Payment Element, Adyen Drop-in, PayPal buttons, Square Web Payments, Braintree Drop-in, hosted redirects, bank-transfer instructions), records the payment and sends the customer back with `?order=&result=`. No provider code in the storefront. Branding (name, colour, logo) per channel in Settings.
- **Seven more payment systems**, all behind the same contract: Square (cards, Apple Pay, Google Pay, Cash App Pay, Afterpay; holds, refunds, payment links, signed webhooks), Braintree (cards, PayPal, Venmo, wallets; holds, refunds), GoCardless (Bacs, SEPA, ACH direct debit, Instant Bank Pay; native subscriptions), Checkout.com (hosted payments page; holds, refunds, disputes, payment links, workflow webhooks), Coinbase Commerce (crypto), bank transfer and pay-later / invoice (offline methods settled from the order page, free tier).
- **Get-started wizard** on the Payments page until the first provider is connected; Connect works for every provider, including automatic webhook setup for Square and Checkout.com.

## [0.1.0] — 2026-09-21

### Added
- **Four providers, one contract.** Stripe (Payment Intents + Payment Element), Adyen (Sessions + Drop-in), PayPal (Orders v2) and Mollie (Payments API) as Vendure payment method handlers with server-side verification of amount, currency and order code.
- **Capture control and refunds.** Automatic or manual capture per method, partial capture, cancel, full and partial refunds through Vendure's refund flow.
- **Signed, idempotent webhooks** per provider at `/hulo-payments/webhook/<provider>`, updating payments, refunds and subscriptions; disputes recorded and alerted.
- **Saved cards** (Stripe Customers, Adyen stored methods) with shop-API listing and removal.
- **Subscriptions** from product-variant custom fields: native billing on Stripe, PayPal and Mollie, scheduler-billed renewals for Adyen, dunning, MRR, customer self-service.
- **Pay by link** for any unpaid order from the admin (Stripe Checkout, Adyen Pay by Link, PayPal approve links, Mollie Payment Links).
- **Routing and rules.** Provider order per channel with fallback, the `hulo-payment-rules` eligibility checker, optional surcharges.
- **One-step Connect** on every provider card: verifies the keys with the provider, creates the webhook through the provider's API (Stripe, PayPal, Adyen Management API) and stores its secret, then creates the Vendure payment method — with links straight into each provider's dashboard, API keys and webhook pages.
- **Ledger and dashboard** under Sales → Payments: volume by provider and day, success rate, refunds, disputes, subscriptions, webhook log, settings, licence card.
