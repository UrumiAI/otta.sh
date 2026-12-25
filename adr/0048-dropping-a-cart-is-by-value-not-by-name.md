# 0048. Dropping a cart is by value, not by name

- Status: accepted
- Date: 2026-12-25

## Context

The storefront stops using a cart when the cart is gone, is spent (it became an order that can no
longer be paid), or the shopper asks for a new one. Every such place deleted the `otta_cart`
cookie. A browser deletes a cookie by name, whatever its value is when the response arrives. So a
slow response to a request that carried a dead cart also deleted the newer cart another tab had
set in the meantime, and that cart could no longer be reached (#626).

The options:

- **Delete only when the request's cookie is the refused cart.** This was the issue's suggestion,
  and it changes nothing. A server sees only the cookie the request was sent with, which is the
  refused cart by construction. What the browser holds when the response lands is not visible to
  it, and `Set-Cookie` has no conditional form.
- **Never drop the cart; let the next add replace it.** The dead cart would stay on `/cart` and
  `/checkout` until then, which #447 and #610 fixed. A spent cart would stay too.
- **Record which cart was dropped, and compare when the cookie is read.**

## Decision

A drop leaves `otta_cart` alone and sets a second cookie, `otta_cart_dropped`, to the id of the
cart that was dropped. The site treats an `otta_cart` equal to it as no cart.

- `sites/store/src/lib/cart-cookie.ts` is the only site module that names the cart cookie.
  `readCartId` reads it and `dropCartCookie` drops a cart. A test fails on any other use.
- A drop names the cart its answer was **about**: the id sent to the route that refused it, was
  read as spent, or was abandoned.
- The marker has the cart cookie's attributes (`HttpOnly`, `Secure`, `SameSite=Lax`, `/`) and its
  lifetime. It is set later than the cookie it cancels, so it outlives it.
- One marker is enough, because `otta_cart` holds one cart. If a late marker replaces a newer
  one, the cart that one named is refused again on its next use and dropped again.
- Setting the cart cookie to the dropped id (a replayed keyed create) removes the marker.
- A tampered value too long to record is still deleted by name.

## Consequences

- A late drop cannot lose a newer cart, at any place that drops one.
- A dropped id stays in the browser, `HttpOnly`, for up to the cart cookie's 30 days, where a
  delete would have removed it. The site ignores it, but it may be the id of a cart that became an
  order.
- A CDN rule that bypasses its cache when `otta_cart` is present (ADR-0024) also bypasses for a
  dropped cart. That costs a cache hit and is never wrong.
- Not covered: two tabs that each start a **new** cart at the same time. Both set `otta_cart`, and
  the last response wins.
