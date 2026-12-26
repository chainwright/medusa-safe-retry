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
| Creates an ACP checkout session twice | two sessions | one |
| Pays, loses the answer, pays again | one order, but the answer carries an error, "Cart … is already completed" | one order, same answer as the first time |
| Reuses a key for a different request | runs it | `422 idempotency_conflict` |

Medusa already protects the payment itself. In every run there was one order and one charge, with or without this.

## Add it

Copy `src/modules/safe-retry`, `src/api/middlewares/safe-retry.ts` and `src/jobs/forget-old-retries.ts` into your project. Register the module in `medusa-config.ts`:

```ts
modules: [{ resolve: "./src/modules/safe-retry" }]
```

Then say which routes should use it, in `src/api/middlewares.ts`:

```ts
import { defineMiddlewares } from "@medusajs/framework/http"
import { safeRetry } from "./middlewares/safe-retry"

export default defineMiddlewares({
  routes: [
    { matcher: "/store/carts*", method: ["POST"], middlewares: [safeRetry()] },
  ],
})
```

Run `npx medusa db:migrate`, and send a fresh UUID with every new action:

```ts
const key = crypto.randomUUID() // once per tap, not once per attempt
await sdk.client.fetch(`/store/carts/${id}/line-items`, {
  method: "POST", body: { variant_id, quantity: 1 }, headers: { "Idempotency-Key": key },
})
```

Requests without a key work as before. If you've set `corsOptions.allowedHeaders`, add `Idempotency-Key` to it.

### Agentic checkout

The [Agentic Commerce Protocol](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/blob/main/changelog/2026-04-17.md) made the key mandatory in its 2026-04-17 release. On routes built from Medusa's [tutorial](https://docs.medusajs.com/resources/how-to-tutorials/tutorials/agentic-commerce), put it right after the signature check, so nobody can replay an answer without passing that first:

```ts
{
  matcher: "/checkout_sessions*",
  bodyParser: { preserveRawBody: true },
  middlewares: [validateAgenticRequest, safeRetry({ required: true })],
}
```

A missing key gets `400 idempotency_key_required`, a request that is still running gets `409 idempotency_in_flight` with `Retry-After`, and a repeat carries `Idempotent-Replayed: true`.

## Good to know

Answers are kept for 24 hours in your own Postgres, in one table. A job clears old ones every hour.

`5xx`, `408`, `409`, `425` and `429` aren't kept, so the key can be used again after them. Any other answer is, including a refusal.

If the server dies halfway, nobody can tell whether the item was added. The key answers `409` for five minutes and then runs again, so in that one case you can still get a second item. Change the wait with `leaseSeconds`.

A repeat brings back the status and the body, not the cookies.

## Check it yourself

Run the test from your project's folder, against a shop with seeded products. It creates carts and orders, so use one you can throw away.

```bash
DATABASE_URL=postgres://… BASE=http://127.0.0.1:9000 ONLY=lineItem,crowd,hungUp,failure node path/to/lost-answers.mjs
```

With the tutorial's checkout routes installed, add `session,payment` and set `AGENT_KEY`, `SIGNATURE_KEY` and `PROVIDER`. The last group, `slowBank`, needs a payment provider that takes a couple of seconds to answer.

MIT
