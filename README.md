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
| Gets a `500` after the item was already added, then retries | 2 extra items | 1, and `Idempotency-Outcome: committed` |
| Gets a `500` before anything was added, then retries | 1 | 1, the same key runs again |
| Retries after the server was killed once the item was saved | 2 extra items | 1, and `Idempotency-Outcome: committed` |
| Creates an ACP checkout session twice | two sessions | one |
| Pays, loses the answer, pays again | one order, but the answer carries an error, "Cart … is already completed" | one order, same answer as the first time |
| Reuses a key for a different request | runs it | `422 idempotency_conflict` |

Medusa already protects the payment itself. In every run there was one order and one charge, with or without this.

## Add it

```bash
npm install https://github.com/chainwright/medusa-safe-retry/releases/download/v0.3.3/medusa-safe-retry-0.3.3.tgz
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

If you've set `corsOptions.allowedHeaders`, add `Idempotency-Key` to it. A storefront on another origin can't see `Idempotency-Outcome`, `Idempotent-Replayed` or `Retry-After` until they are in `corsOptions.exposedHeaders`.

Creating a cart (`POST /store/carts`) isn't covered, see [who is asking](#who-is-asking).

Tested in clean shops on Medusa 2.18.0, 2.25.4 with Redis, and 2.25.6, two servers each.

Three settings, with their defaults:

```ts
plugins: [{ resolve: "medusa-safe-retry", options: {
  keepSeconds: 86400,       // an answer can be asked for again for this long
  leaseSeconds: 300,        // silent for this long, the first attempt counts as dead
  rememberSeconds: 2592000, // after its answer is gone a key is still refused for this long, never run as new
} }]
```

## What the storefront does

Make one key per tap and keep it until you know how it ended. After an error, a timeout or a lost connection, send the same request with the same key:

| The answer | What it means | What to do |
|---|---|---|
| `2xx` | done | show it, or read the cart if `Idempotent-Replayed` is there |
| `Idempotency-Outcome: committed` | the change was made, only its answer failed or got lost | read the cart, don't send it again |
| `Idempotency-Outcome: failed` with a `5xx` | nothing was changed | send it again with the same key, it will run |
| `409 idempotency_in_flight` | still running | wait for `Retry-After`, ask again |
| `409 idempotency_outcome_unknown` | nobody can tell | read the cart, let the shopper decide |
| `409 idempotency_key_expired` | the key was used long ago | read the cart, then use a new key |

To ask without sending the request again, for instance after the page was closed and opened:

```ts
await sdk.client.fetch(`/store/safe-retry?path=/store/carts/${id}/line-items`, { headers: { "Idempotency-Key": key } })
// { operation: { status: "committed", changes: [{ line_item_id: "cali_…", from: 1, to: 2 }], … } }
```

`status` is `in_progress`, `committed`, `failed` or `outcome_unknown`. For items it says `failed` only when this attempt was writing its changes down and there are none. If that proof is missing, it says `outcome_unknown`. `changes` is what this request did to the items, so it stays right when another tab has changed the cart since.

### Updating from 0.3.0 or 0.3.1

There is no migration. Requests the older version left unfinished may say `outcome_unknown` where they said `failed` before, because 0.3.0 could miss a change it had made. They end when their answers expire, after a day by default.

If your storefront sends cart ids encoded (`cart%5F1`), stop the old servers before starting the new ones. The two versions file such a request under different names, so while both run, a repeat that reaches the old one would run again. Requests the old version filed as `cart%5F1` or `cart%5f1` are found again however the repeat spells the id. Any other encoding, say of the letters, is only found under the spelling it was first sent with.

### Other routes

Import the middleware and put it on any `POST` route in your own `src/api/middlewares.ts`:

```ts
import { safeRetry } from "medusa-safe-retry/api/middlewares/safe-retry"
```

Three things to check on a route of your own:

- The answer is kept when it goes out through `res.json` or `res.send` as text. One sent with `res.end`, as a stream or as a Buffer isn't, and a repeat gets `409 idempotency_outcome_unknown` instead of a made-up answer.
- A different body under the same key is only noticed for bodies Medusa parses: JSON, text and forms.
- A `409`, `425` or `429` lets the key run again, so the route has to send them before it changes anything.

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

Answers are kept for 24 hours in your own Postgres. Refusals are kept too.

### What it costs

Medusa 2.25.6 and Postgres 17 on a two-core machine, 120 additions to the cart each way, taken in turns:

| | Without a key | With a key |
|---|---|---|
| Middle time, cart with 1 item | 105.8 ms | 109.6 ms |
| Middle time, cart with 5 items | 114.0 ms | 116.7 ms |
| Ten shoppers at once, additions per second | 11.7 to 11.8 | 10.8 to 11.3 |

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

### How it knows

A `500` doesn't mean the item wasn't added. Medusa changes the cart first and reads it back afterwards, so if that second step fails, the caller gets an error and the item is in the cart anyway. A server that dies halfway leaves even less to go by.

So the plugin writes down what happened to the cart's items in the same database transaction that changes them. Either both are saved or neither is, and after a crash the answer is in the database. When the lease runs out, the first attempt is closed before its outcome is given out. If that server was only frozen and wakes up later, its transaction is refused.

Only item changes are closed like that. An order or a payment that is still waiting for a slow bank says `outcome_unknown` after the lease, keeps going, and once it's done a repeat gets its answer.

| | After a `5xx` | After a crash |
|---|---|---|
| Adding, changing, removing items | known | known |
| Address, promotions, shipping methods and the rest of the cart | known, unless Medusa failed to undo it | `outcome_unknown` |
| Starting a payment | `committed` if the workflow finished, otherwise `outcome_unknown` | `outcome_unknown` |
| Completing the cart, routes of your own | `outcome_unknown` | `outcome_unknown` |

A payment also happens at the provider, and no row in your database can prove what the provider did. That part needs Medusa itself, or the provider's own idempotency key.

After a crash the item can be in the cart while its taxes and promotions are not worked out yet. The next change to the cart does that.

This relies on the cart being in the same database as the plugin, which is how Medusa runs unless you've moved it. If the plugin can't see the cart's transactions, it says so in the log and answers `outcome_unknown` after a crash instead of guessing.

Any other `409`, `425` and `429` mean the request was turned away before it ran, so the same key can try again. If the change was already made when that error came, the answer is kept like any other and says `committed`. You'll see one after a crash when Medusa's locks are in Redis: the dead server holds the cart for up to ten seconds.

### Watching it

Every repeat, conflict and lost answer is one line in Medusa's log, with a short id in place of the key:

```
safe-retry answer_lost {"op":"3f9c1a7be210","path":"/store/carts/cart_…/line-items","outcome":"committed"}
```

`GET /admin/safe-retry` counts the last 24 hours: `in_progress`, `committed`, `failed`, `outcome_unknown`, and `oldest_unknown_at`. An alert on `outcome_unknown` going up is a good start. To settle one by hand, find its line in the log, open that cart and compare.

What's stored: the answer's status and body for `keepSeconds`, then only hashes, the cart's address and the outcome for `rememberSeconds`. If nobody has asked how a lost request ended, its item changes (line item id, quantity before and after) stay until then too, so the answer is still right a month later. A job clears old rows every hour. Answers hold what the cart holds, so an email or an address can be in there.

### A repeated answer is an old answer

It shows the cart as it was after that request. If something else was added since, it won't be in there, so read the cart again after a retry instead of showing the replayed one.

A repeat brings back the status and the body, not the cookies or other headers such as `Location`.

### Who is asking

A key belongs to one caller on one address. `cart_1` and `cart%5F1` are the same address, as they are for Medusa. The caller is the customer or user Medusa has signed in, whichever token or cookie they came with. If Medusa names nobody, it's the `Authorization` header. The publishable key counts too.

A guest has none of that. When the address contains a cart id, the id tells guests apart. `POST /store/carts` has no id, so two guests who happened to send the same key would end up in the same cart, and a client that uses a fixed key like `create-cart` would do that to every guest for a day. So it isn't covered. If an answer gets lost there, you have a spare empty cart. The same goes for any route of your own that all guests share.

## Check it yourself

Run the test from your project's folder, against a shop with seeded products. It creates carts and orders, so use one you can throw away.

```bash
DATABASE_URL=postgres://… BASE=http://127.0.0.1:9000 ONLY=lineItem,crowd,hungUp,failure node path/to/lost-answers.mjs
```

`left-behind.mjs` checks what happens to requests that an older release or a dead server left unfinished. It needs only `DATABASE_URL` and `BASE`, and it edits rows in `retry_record`.

With the tutorial's checkout routes installed, add `session,payment` and set `AGENT_KEY`, `SIGNATURE_KEY` and `PROVIDER`. The last group, `slowBank`, needs a payment provider that takes a couple of seconds to answer.

Thanks to [SinnerAir](https://github.com/medusajs/medusa/discussions/17796), who tested every release on a separate Medusa instance and found that a `500` could still add the item twice, that an update could bring an old mistake along, that cleaning up could turn `committed` into `failed`, and that asking about a request could stop its repeat.

MIT
