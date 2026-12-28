# 0049. A sign-in link is spent once its account is resolved

- Status: accepted
- Date: 2026-12-27

## Context

A first sign-in creates the account. When two links to one new address are redeemed at once, one
redeem claims the address and writes the account, and the other waits until that account is
readable ([ADR-0019](./0019-commerce-aggregates-are-one-document-each.md): the address claim is
taken before the account behind it exists).

The redeem consumed the link first and resolved the account second. The wait was 24 attempts with
a short random backoff, about half a second in all. An account write slower than that ran the
attempts out, and the shopper was told the store was busy and to try again. The link was already
consumed, so trying again answered "this link has been used" (#647). Each attempt also repeated
the whole address lookup, about ten queries. A redeem that ran out had made 246 storage calls, and
Workers Free allows 50 queries per invocation.

The options:

- **Wait longer, and keep the order.** Any bound can be outlasted: by a slower write, or by a peer
  that crashed and holds the address for its 60 second lease. The link would still be lost.
- **Consume first, and give the link back on failure.** A crash between the two loses the link, and
  a consumed link that can become live again is a weaker rule than one that cannot.
- **Record a "finishing" state on the link.** It needs a new stored state, which the previous
  version would read as consumed or as live after a rollback.
- **Resolve the account first, and consume the link last.**

## Decision

A redeem checks the link, resolves the account, then consumes the link.

- **Check.** The token must match, and the link must be neither consumed nor expired. A request
  that fails this stops here, as before: it creates no account and waits for nothing.
- **Resolve.** Find the account or create it. If a peer is creating it, wait for that account: six
  waits, from 50 ms up to 1.5 s, three seconds in all. Each is followed by one document read,
  except the last, which starts over from the address in case the peer gave it back.
- **Consume.** The same compare-and-set as before, on the revision the check read, with the expiry
  asked again first. It is still the only way a redeem succeeds.

A redeem that cannot resolve the account has not touched the link, so when it answers `BUSY` with
`retryable: true`, the same link does work on the next click.

What does not change:

- **A link works once.** Any number of redeems of one link can resolve the account; one
  compare-and-set applies, and the others answer `CONSUMED`. Each session still costs one link.
- **Nothing new is revealed.** Only the holder of a valid token gets past the check, and that token
  already proves the inbox (ADR-0004). Every other answer is what it was.
- **One account per address.** The address claim and its lease are untouched.
- **Nothing new is stored.** The previous version can run beside this one, or replace it.

## Consequences

- A slow account write up to about three seconds costs the other redeem a wait. A slower one costs
  it a second click on the same link.
- If the redeem creating an account crashes, its address stays claimed for the 60 second lease.
  Links to that address answer `BUSY` until then, and work after it.
- A redeem can leave an account that nobody has signed in to: it created the account, then the link
  expired or the process died. The account is unverified and holds nothing, and the next sign-in to
  that address uses it. The old order could leave one too.
- A second click on a link whose first click is still creating the account now waits for that
  account before it answers `CONSUMED`. It used to answer at once.
- A redeem that waits the full three seconds and gives up makes 22 storage and settings calls (25 if
  it first lost the address claim to its peer), where the old one made 246. The dearest redeem waits
  the full time for a peer that failed and then creates the account itself: 32 calls, or 35. The
  ordinary sign-ins cost what they did: 20 calls for a first one, 11 for an existing account. Each
  guest order a sign-in claims adds two, as before.
- A redeem whose peer failed outright waits the full three seconds before it creates the account.
- A storage fault after the consume (releasing the throttle slot, marking the email verified,
  claiming guest orders, writing the session) still loses the link. This decision covers the account
  step only.
