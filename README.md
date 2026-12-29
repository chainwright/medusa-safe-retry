# medusa-safe-retry

A shopper's phone loses signal just as they tap "Add to cart". The app never hears back, so it sends the request again, and now there are two in the cart. An AI agent does the same when a tool call times out.

Medusa's Store API doesn't read the `Idempotency-Key` header, so both requests count. This adds a middleware that does: the same `POST` with the same key runs once, and every repeat gets the first answer back.

## What changes

Medusa 2.25.5 and Postgres on one machine, the same calls with and without the middleware:

| The caller | Without | With |
|---|---|---|
| Adds one item, loses the answer, sends it again | 2 extra items | 1 |
| Sends 20 copies at once | 8 extra items, 12 errors | 1, the others are told to wait |
| Hangs up while the shop is still working, then retries | 2 extra items | 1 |
| Gets a `500` after the item was already added, then retries | 2 extra items | 1, and the same `500` again |
| Creates an ACP checkout session twice | two sessions | one |
| Pays, loses the answer, pays again | one order, but the answer carries an error, "Cart … is already completed" | one order, same answer as the first time |
| Reuses a key for a different request | runs it | `422 idempotency_conflict` |

Medusa already protects the payment itself. In every run there was one order and one charge, with or without this.

## Add it

```bash
npm install https://github.com/chainwright/medusa-safe-retry/releases/download/v0.2.0/medusa-safe-retry-0.2.0.tgz
```

Register the plugin in `medusa-config.ts`:

```ts
plugins: [{ resolve: "medusa-safe-retry", options: {} }]
```

Run `npx medusa db:migrate`. Every `POST` on a cart (`/store/carts/:id/…`) now understands the header, and so does the one that starts the payment (`/store/payment-collections/:id/payment-sessions`). Send a fresh UUID with every new action:

```ts
const key = crypto.randomUUID() // once per tap, not once per attempt
await sdk.client.fetch(`/store/carts/${id}/line-items`, {
  method: "POST", body: { variant_id, quantity: 1 }, headers: { "Idempotency-Key": key },
})
```

Requests without a key work as before. An empty key gets `400 invalid_idempotency_key`.

If you've set `corsOptions.allowedHeaders`, add `Idempotency-Key` to it. A storefront on another origin can't see `Idempotent-Replayed` or `Retry-After` until they are in `corsOptions.exposedHeaders`.

Creating a cart (`POST /store/carts`) isn't covered, see [who is asking](#who-is-asking).

Tested in clean shops on Medusa 2.18.0 and 2.25.6.

### Other routes

Import the middleware and put it on any `POST` route in your own `src/api/middlewares.ts`:

```ts
import { safeRetry } from "medusa-safe-retry/api/middlewares/safe-retry"
```

Three things to check on a route of your own:

- The answer is kept when it goes out through `res.json` or `res.send` as text. One sent with `res.end`, as a stream or as a Buffer isn't, and a repeat gets `409 idempotency_outcome_unknown` instead of a made-up answer.
- A different body under the same key is only noticed for bodies Medusa parses: JSON, text and forms.
- A `409`, `425` or `429` lets the key run again, so the route has to send them before it changes anything. Medusa's cart routes do.

### Agentic checkout

The [Agentic Commerce Protocol](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/blob/main/changelog/2026-04-17.md) made the key mandatory in its 2026-04-17 release. On routes built from Medusa's [tutorial](https://docs.medusajs.com/resources/how-to-tutorials/tutorials/agentic-commerce), put it right after the signature check, so nobody can replay an answer without passing that first:

```ts
{
  matcher: "/checkout_sessions*",
  bodyParser: { preserveRawBody: true },
  middlewares: [validateAgenticRequest, safeRetry({ required: true, rerunWhenUnsure: true })],
}
```

`rerunWhenUnsure` is there because ACP says a `5xx` must not be kept and a retry after one must run as a new request. It fits these routes: creating a session twice leaves a spare session, and Medusa won't complete the same cart twice. Leave it off for `/store/carts`.

A missing key gets `400 idempotency_key_required`, a request that is still running gets `409 idempotency_in_flight` with `Retry-After`, and a repeat carries `Idempotent-Replayed: true`.

## Good to know

Answers are kept for 24 hours in your own Postgres, in one table. A job clears old ones every hour. Refusals are kept too.

### What it costs

Medusa 2.25.6 and Postgres 17 on a two-core machine, 120 additions to the cart each way, taken in turns:

| | Without a key | With a key |
|---|---|---|
| Middle time, cart with 1 item | 98.6 ms | 100.1 ms |
| Middle time, cart with 5 items | 102.2 ms | 103.8 ms |
| Ten shoppers at once, additions per second | 12.4 to 12.7 | 12.2 to 12.8 |

An answer takes about 2.3 KB in Postgres until it's cleared.

### Several servers and Redis

The lock is a row in Postgres, so the servers don't have to know about each other. Tested on Medusa 2.25.6 set up like its [deployment guide](https://docs.medusajs.com/learn/deployment/general): two servers, a worker, and the Redis modules for events, workflows, caching and locking.

| What happened | Result |
|---|---|
| The repeat went to the other server | 1 extra item, the same answer |
| 40 copies split between both servers | 1 extra item |
| 20 payments at once with one key, split between both servers | 1 order |
| Redis froze for four seconds while an item was being added | requests waited, 1 extra item |
| Redis was restarted in the middle of a payment | 1 order, the repeat got the same order back |

### When nobody can tell

A `500` doesn't mean the item wasn't added. Medusa changes the cart first and reads it back afterwards, so if that second step fails, the caller gets an error and the item is in the cart anyway. The same goes for a server that dies halfway.

So a key never runs twice. After a `5xx` or a `408`, a repeat gets the same error back with `Idempotent-Replayed: true`. If the first request never answered at all, a repeat gets `409 idempotency_in_flight` for five minutes (`leaseSeconds`) and `409 idempotency_outcome_unknown` after that. In both cases read the cart. If the item isn't there, send it again with a new key.

`409`, `425` and `429` mean the request was turned away before it ran, so the same key can try again.

### A repeated answer is an old answer

It shows the cart as it was after that request. If something else was added since, it won't be in there, so read the cart again after a retry instead of showing the replayed one.

A repeat brings back the status and the body, not the cookies or other headers such as `Location`.

### Who is asking

A key belongs to one caller on one address. The caller is the customer or user Medusa has signed in, whichever token or cookie they came with. If Medusa names nobody, it's the `Authorization` header. The publishable key counts too.

A guest has none of that. When the address contains a cart id, the id tells guests apart. `POST /store/carts` has no id, so two guests who happened to send the same key would end up in the same cart, and a client that uses a fixed key like `create-cart` would do that to every guest for a day. So it isn't covered. If an answer gets lost there, you have a spare empty cart. The same goes for any route of your own that all guests share.

## Check it yourself

Run the test from your project's folder, against a shop with seeded products. It creates carts and orders, so use one you can throw away.

```bash
DATABASE_URL=postgres://… BASE=http://127.0.0.1:9000 ONLY=lineItem,crowd,hungUp,failure node path/to/lost-answers.mjs
```

With the tutorial's checkout routes installed, add `session,payment` and set `AGENT_KEY`, `SIGNATURE_KEY` and `PROVIDER`. The last group, `slowBank`, needs a payment provider that takes a couple of seconds to answer.

Thanks to [SinnerAir](https://github.com/medusajs/medusa/discussions/17796), who tested this on a separate Medusa instance and found that a `500` could still add the item twice.

MIT
