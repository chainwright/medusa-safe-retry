// What the module makes of rows it didn't finish itself: left by an older release, by a server that died, or taken over
// while somebody was asking. Needs a running shop with the module and test products. From the shop's folder:
//   DATABASE_URL=postgres://… BASE=http://127.0.0.1:9000 node path/to/left-behind.mjs
// It changes rows in retry_record and writes src/scripts/forget-old-retries.ts, so run it on a test shop only.
import { createHash, randomUUID } from "node:crypto"
import { execSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"

const { Client } = createRequire(process.cwd() + "/")("pg")
const BASE = process.env.BASE ?? "http://127.0.0.1:9000"
const connect = async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  return client
}
const db = await connect()
const rows = async (sql, values) => (await db.query(sql, values)).rows
const [{ token }] = await rows("select token from api_key where type = 'publishable' and deleted_at is null limit 1")
const [{ region_id }] = await rows("select region_id from region_country where region_id is not null limit 1")
const [{ variant_id }] = await rows("select variant_id from product_variant_price_set limit 1")
const item = { variant_id, quantity: 1 }

const call = async (method, path, body, key) => {
  const headers = { "content-type": "application/json", "x-publishable-api-key": token, ...(key && { "idempotency-key": key }) }
  const res = await fetch(BASE + path, { method, headers, body: body && JSON.stringify(body) })
  return { status: res.status, replayed: res.headers.get("idempotent-replayed") === "true", ...(await res.json().catch(() => ({}))) }
}
const add = (path, key) => call("POST", path, item, key)
const ask = async (path, key) => (await call("GET", `/store/safe-retry?path=${encodeURIComponent(path)}`, undefined, key)).operation
const inCart = async (cart) => Number((await rows("select coalesce(sum(quantity), 0) as n from cart_line_item where cart_id = $1 and deleted_at is null", [cart]))[0].n)

/** A cart with one unit, and one more added through `spell`. */
const added = async (spell = (id) => id) => {
  const { cart } = await call("POST", "/store/carts", { region_id, items: [item] })
  const key = randomUUID()
  const at = (s) => `/store/carts/${s(cart.id)}/line-items`
  const first = await add(at(spell), key)
  if (first.status !== 200) throw new Error(`the first request failed: ${JSON.stringify(first)}`)
  const rowId = (path) => createHash("sha256").update(JSON.stringify([["", token, ""], path, key])).digest("hex")
  return { cart: cart.id, key, at, path: at((id) => id), id: rowId(at((id) => id)), rowId }
}
const plain = (id) => id
const upper = (id) => id.replace(/_/g, "%5F")
const lower = (id) => id.replace(/_/g, "%5f")

/** Turns the row into the one a release before 0.3.2 would have left: filed under the address as it was sent, no "w1:". */
const asOldRelease = async (op, spell) => {
  const id = op.rowId(op.at(spell))
  await db.query("update retry_change set record_id = $2, claim = replace(claim, 'w1:', '') where record_id = $1", [op.id, id])
  await db.query("update retry_record set id = $2, path = $3, claim = replace(claim, 'w1:', '') where id = $1", [op.id, id, op.at(spell)])
  return { ...op, id }
}
/** Turns the row into the one a server leaves when it dies after the change and before the answer, an hour ago. */
const asDead = (id) => db.query("update retry_record set status = null, body = null, content_type = null, outcome = null, claimed_at = now() - interval '1 hour' where id = $1", [id])

let failed = 0
const check = (what, ok, saw) => {
  failed += ok ? 0 : 1
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `  ${JSON.stringify(saw).slice(0, 300)}`}`)
}

for (const [before, now, a, b] of [["cart%5F1", "cart_1", upper, plain], ["cart%5f1", "cart_1", lower, plain], ["cart%5f1", "cart%5F1", lower, upper], ["cart_1", "cart%5F1", plain, upper]]) {
  const answered = await asOldRelease(await added(a), a)
  const repeat = await add(answered.at(b), answered.key)
  check(`older release answered ${before}, the repeat says ${now}: first answer back`, repeat.replayed && (await inCart(answered.cart)) === 2, repeat)

  const dead = await asOldRelease(await added(a), a)
  await asDead(dead.id)
  const status = await ask(dead.at(b), dead.key)
  const again = await add(dead.at(b), dead.key)
  check(`older release died on ${before}, asked and repeated as ${now}: committed, not added again`, status?.status === "committed" && again.code === "idempotency_committed" && (await inCart(dead.cart)) === 2, { status, again })
}

{
  const op = await added()
  await asDead(op.id)
  await db.query("update retry_record set expires_at = now() - interval '1 second' where id = $1", [op.id])
  mkdirSync("src/scripts", { recursive: true })
  writeFileSync("src/scripts/forget-old-retries.ts", 'export default async ({ container }: any) => { await container.resolve("safeRetry").forgetExpired() }\n')
  execSync("npx medusa exec ./src/scripts/forget-old-retries.ts", { stdio: "pipe" })
  rmSync("src/scripts/forget-old-retries.ts")
  const status = await ask(op.path, op.key)
  check("server died, the answer expired, cleanup ran, then the first question: committed, 1 → 2", status?.status === "committed" && status.changes[0]?.from === 1 && status.changes[0]?.to === 2, status)
  const again = await add(op.path, op.key)
  check("and the old key is refused", again.code === "idempotency_key_expired" && (await inCart(op.cart)) === 2, again)
}

{
  // a dead attempt that changed nothing; while the question waits for the row, a repeat takes the key over
  const op = await added()
  await asDead(op.id)
  await db.query("delete from retry_change where record_id = $1", [op.id])
  const other = await connect()
  await other.query("begin")
  await other.query("select 1 from retry_record where id = $1 for update", [op.id])
  const asked = ask(op.path, op.key)
  for (let i = 0; i < 30 && !(await rows("select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%retry_record%for update%'")).length; i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  await other.query("update retry_record set claim = 'w1:the-repeat', claimed_at = now() where id = $1", [op.id])
  await other.query("commit")
  await other.end()
  const status = await asked
  const [row] = await rows("select closed_at from retry_record where id = $1", [op.id])
  check("a repeat took the key over while somebody asked: still in progress, and not stopped", status?.status === "in_progress" && row.closed_at === null, { status, row })
}

await db.end()
console.log(failed ? `${failed} failed` : "all as expected")
process.exit(failed ? 1 : 0)
