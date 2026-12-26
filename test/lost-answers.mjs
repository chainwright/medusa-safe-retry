// Asks a running shop the same thing twice, the way an agent does after a lost answer.
//   BASE=http://127.0.0.1:9000 AGENT_KEY=sk_… SIGNATURE_KEY=… PROVIDER=pp_system_default DATABASE_URL=… node test/lost-answers.mjs
import crypto from "node:crypto"
import http from "node:http"
import { createRequire } from "node:module"
const pg = createRequire(process.cwd() + "/")("pg")

const { BASE = "http://127.0.0.1:9000", AGENT_KEY, SIGNATURE_KEY = "supersecret", PROVIDER = "pp_system_default", DATABASE_URL, ONLY } = process.env
const db = new pg.Client({ connectionString: DATABASE_URL }); await db.connect()
const rows = async (q, a) => (await db.query(q, a)).rows
const [{ id: variant }] = await rows("select v.id from product_variant v join product_variant_price_set p on p.variant_id = v.id where v.deleted_at is null order by v.id limit 1")
const [{ id: region }] = await rows("select region_id id from region_country where region_id is not null limit 1")
const [{ token: shopKey }] = await rows("select token from api_key where type = 'publishable' and deleted_at is null limit 1")
const uuid = () => crypto.randomUUID()
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

async function post(path, body, key, { acp = path.startsWith("/checkout_sessions"), headers = {} } = {}) {
  const raw = JSON.stringify(body)
  const h = { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) }
  if (acp) Object.assign(h, { authorization: `Bearer ${AGENT_KEY}`, signature: crypto.createHmac("sha256", SIGNATURE_KEY).update(raw).digest("base64") })
  else h["x-publishable-api-key"] = shopKey
  const r = await fetch(BASE + path, { method: "POST", headers: { ...h, ...headers }, body: raw })
  const text = await r.text(); let json = {}; try { json = JSON.parse(text) } catch {}
  return { status: r.status, text, json, replayed: r.headers.get("idempotent-replayed") === "true", wait: r.headers.get("retry-after"), errors: (json.messages ?? []).filter((m) => m.type === "error").map((m) => m.content) }
}
/** Sends the request and hangs up after `ms`, before any answer. */
const hangUp = (path, body, key, ms) => new Promise((done) => {
  const raw = JSON.stringify(body), u = new URL(BASE + path)
  const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw), "x-publishable-api-key": shopKey, "idempotency-key": key } })
  r.on("error", () => done()); r.on("response", (x) => { x.resume(); done("answered") }); r.end(raw); setTimeout(() => { r.destroy(); done("hung up") }, ms)
})

let bad = 0
const check = (what, ok, saw) => { if (!ok) bad++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${saw !== undefined ? `  (${saw})` : ""}`) }
const address = { name: "Ann Lee", line_one: "1 Main St", city: "Columbus", state: "OH", postal_code: "43215", country: "us" }
const basket = () => ({ items: [{ id: variant, quantity: 1 }], buyer: { first_name: "Ann", email: `ann-${uuid().slice(0, 8)}@example.com` }, fulfillment_address: address })
const payment = () => ({ payment_data: { token: `spt_${uuid().slice(0, 8)}`, provider: PROVIDER } })
const cart = async () => (await post("/store/carts", { region_id: region, items: [{ variant_id: variant, quantity: 1 }] })).json.cart.id
const quantity = async (id) => +(await rows("select coalesce(sum(quantity), 0) n from cart_line_item where cart_id = $1 and deleted_at is null", [id]))[0].n
const orders = async (id) => +(await rows("select count(*) n from order_cart where cart_id = $1", [id]))[0].n

const groups = {
  async session() {
    const b = basket(), k = uuid(), one = await post("/checkout_sessions", b, k), two = await post("/checkout_sessions", b, k)
    check("creating a session twice gives one session", !!one.json.id && one.json.id === two.json.id)
    const shuffled = Object.fromEntries(Object.entries(b).reverse()), three = await post("/checkout_sessions", shuffled, k)
    check("the same body with its fields in another order counts as the same", three.json.id === one.json.id)
    const other = await post("/checkout_sessions", { ...b, items: [{ id: variant, quantity: 2 }] }, k)
    check("the same key with another body is refused", other.status === 422 && other.json.code === "idempotency_conflict", other.status)
    const none = await post("/checkout_sessions", b)
    check("no key is refused", none.status === 400 && none.json.code === "idempotency_key_required", none.status)
    const stranger = await post("/checkout_sessions", b, k, { headers: { authorization: "Bearer sk_wrong" } })
    check("a stranger with the right key gets 401, not the answer", stranger.status === 401, stranger.status)
  },
  async payment() {
    const s = (await post("/checkout_sessions", basket(), uuid())).json.id, b = payment(), k = uuid(), path = `/checkout_sessions/${s}/complete`
    const one = await post(path, b, k), two = await post(path, b, k)
    check("paying twice gives the same answer", one.text === two.text && two.json.status === "completed" && !two.errors.length, two.errors[0] ?? "no error")
    check("and one order", (await orders(s)) === 1)
  },
  async slowBank() {
    const s = (await post("/checkout_sessions", basket(), uuid())).json.id, b = payment(), k = uuid(), path = `/checkout_sessions/${s}/complete`
    const first = post(path, b, k); await pause(500); const early = await post(path, b, k)
    check("asking again while the bank is thinking gets 409 and a wait", early.status === 409 && !!early.wait, `${early.status}${early.errors[0] ? ", " + early.errors[0].slice(0, 34) : ""}`)
    const done = await first; let later = await post(path, b, k)
    check("asking after that gets the first answer", done.text === later.text, later.errors[0] ?? "no error")
    check("one order", (await orders(s)) === 1)
  },
  async lineItem() {
    const c = await cart(), path = `/store/carts/${c}/line-items`, b = { variant_id: variant, quantity: 1 }, k = uuid()
    const one = await post(path, b, k), two = await post(path, b, k)
    check("adding an item, answer lost, same call again: 1 + 1 = 2", (await quantity(c)) === 2, `quantity ${await quantity(c)}`)
    check("both calls got the same answer", one.text === two.text)
    const d = await cart(); await post(`/store/carts/${d}/line-items`, b, k); check("the same key on another cart is another request", (await quantity(d)) === 2)
    await post(path, b, uuid()); check("a new key is a new item", (await quantity(c)) >= 3)
    const before = await quantity(c); await post(path, b); await post(path, b); check("without a key nothing changes", (await quantity(c)) === before + 2)
  },
  async crowd() {
    const c = await cart(), path = `/store/carts/${c}/line-items`, b = { variant_id: variant, quantity: 1 }, k = uuid()
    const all = await Promise.all([...Array(20)].map(() => post(path, b, k))), codes = all.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {})
    check("twenty copies at once add one item", (await quantity(c)) === 2, `quantity ${await quantity(c)}, answers ${JSON.stringify(codes)}`)
  },
  async hungUp() {
    const c = await cart(), path = `/store/carts/${c}/line-items`, b = { variant_id: variant, quantity: 1 }, k = uuid()
    // hold the cart's row so the shop is still working when the caller gives up
    const held = await quantity(c); await db.query("begin"); await db.query("select id from cart_line_item where cart_id = $1 for update", [c])
    const how = await hangUp(path, b, k, 700); await db.query("commit"); await pause(1200)
    const again = await post(path, b, k)
    check("the caller hangs up, the item lands anyway, the retry adds nothing", held === 1 && (await quantity(c)) === 2, `${how}, quantity ${await quantity(c)}, ${again.status}`)
  },
  async failure() {
    const c = await cart(), path = `/store/carts/${c}/line-items`, k = uuid(), wrong = { variant_id: "variant_missing", quantity: 1 }
    const one = await post(path, wrong, k), two = await post(path, wrong, k)
    check("a refusal is repeated as it was", one.status === two.status && one.text === two.text && one.status >= 400, one.status)
  },
}
for (const [name, run] of Object.entries(groups)) if (!ONLY || ONLY.split(",").includes(name)) await run()
await db.end(); console.log(bad ? `\n${bad} failed` : "\nall passed"); process.exitCode = bad ? 1 : 0
