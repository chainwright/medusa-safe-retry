import { EventEmitter } from "events"
import { createHash } from "crypto"
import { cartIn, plain, safeRetry } from "../safe-retry"
import covered from "../../middlewares"

type Row = { fingerprint: string; claim: string; status: number | null; content_type: string | null; body: string | null; outcome?: string | null; silent?: boolean }

/** The service without its database: same answers, kept in a Map. */
const fakeRecords = () => {
  const rows = new Map<string, Row>()
  let n = 0
  return {
    rows,
    settings: { keepSeconds: 86_400, leaseSeconds: 300, rememberSeconds: 2_592_000 },
    knows: undefined as string | undefined, // what the database says about an attempt that answered with an error
    expired: false,
    silent: false, // the first attempt has been quiet for longer than the lease
    async known(ids: string[]) {
      return new Set(ids.filter((id) => rows.has(id)))
    },
    async claim({ id, fingerprint }: { id: string; fingerprint: string }): Promise<any> {
      const row = rows.get(id)
      if (row && this.expired) {
        return { state: "expired" }
      }
      if (row?.outcome === "failed" && row.fingerprint === fingerprint && (row.status ?? 500) >= 500) {
        rows.delete(id)
        return { ...(await this.claim({ id, fingerprint })), again: true }
      }
      if (row?.outcome === "committed" && row.status === null) {
        return { state: "committed" }
      }
      if (!row) {
        const claim = `claim_${++n}`
        rows.set(id, { fingerprint, claim, status: null, content_type: null, body: null })
        return { state: "mine", claim }
      }
      if (row.fingerprint !== fingerprint) {
        return { state: "different_body" }
      }
      return row.status === null ? { state: this.silent || row.silent ? "unknown" : "running" } : { state: "done", ...row }
    },
    failing: undefined as Error | undefined, // the database refuses to save
    async outcomeOf(_: unknown, { status }: { status: number }) {
      return status < 300 ? "committed" : this.knows ?? null
    },
    async giveUp(id: string, _claim: string, outcome: string | null) {
      Object.assign(rows.get(id)!, { silent: true, outcome })
    },
    async finish(id: string, _claim: string, answer: Partial<Row>) {
      if (this.failing) {
        throw this.failing
      }
      Object.assign(rows.get(id)!, answer)
    },
    async release(id: string) {
      rows.delete(id)
    },
  }
}

const setup = (options?: Parameters<typeof safeRetry>[0]) => {
  const records = fakeRecords()
  const middleware = safeRetry(options)
  const logged: string[] = []
  const noted: string[] = []
  let runs = 0

  /** Sends one request; `handler` answers it unless the middleware does. */
  const call = async (
    body: unknown,
    headers: Record<string, string> = {},
    handler: (res: any, req: any) => void = (res) => res.json({ run: runs }),
    { method = "POST", url = "/checkout_sessions", actor = undefined as string | undefined } = {}
  ) => {
    const sent: { status?: number; body?: any; raw?: string; headers: Record<string, string> } = { headers: {} }
    const res: any = new EventEmitter()
    res.statusCode = 200
    res.set = (k: string, v: string) => ((sent.headers[k.toLowerCase()] = v), res)
    res.get = (k: string) => sent.headers[k.toLowerCase()]
    res.status = (s: number) => ((res.statusCode = s), res)
    res.send = (b: string) => {
      sent.status = res.statusCode
      sent.body = b ? JSON.parse(b) : undefined
      res.emit("finish")
      return res
    }
    res.json = (o: unknown) => res.send(JSON.stringify(o))
    // what Node itself offers: a route can answer through these and never touch res.send
    res.write = () => true
    res.end = (b?: string) => {
      sent.status = res.statusCode
      sent.raw = b
      res.emit("finish")
      return res
    }
    const req: any = {
      method, body, originalUrl: url,
      auth_context: actor ? { actor_id: actor } : undefined,
      get: (k: string) => headers[k.toLowerCase()],
      scope: { resolve: (name: string) => (name === "safeRetry" ? records : { error: (line: string) => logged.push(line), warn: (line: string) => noted.push(line), info: (line: string) => noted.push(line) }) },
    }
    await middleware(req, res, () => {
      runs++
      handler(res, req)
    })
    await new Promise(setImmediate)
    return sent
  }
  return { call, records, logged, noted, runs: () => runs }
}

describe("safeRetry", () => {
  const key = { "idempotency-key": "idp_123" }

  it("runs a repeated request once and returns the first answer", async () => {
    const { call, runs } = setup()
    const first = await call({ a: 1, b: [1, 2] }, key)
    const second = await call({ b: [1, 2], a: 1 }, key)

    expect(runs()).toBe(1)
    expect(second.body).toEqual(first.body)
    expect(first.headers["idempotent-replayed"]).toBeUndefined()
    expect(second.headers["idempotent-replayed"]).toBe("true")
  })

  it.each([
    ["another value", { a: 2 }],
    ["null instead of a missing field", { a: 1, b: null }],
  ])("refuses the same key with %s", async (_, other) => {
    const { call, runs } = setup()
    await call({ a: 1 }, key)
    const second = await call(other, key)

    expect(second.status).toBe(422)
    expect(second.body).toMatchObject({ type: "invalid_request", code: "idempotency_conflict" })
    expect(runs()).toBe(1)
  })

  it("asks the caller to wait while the first request is running", async () => {
    const { call, runs } = setup()
    await call({ a: 1 }, key, () => undefined)
    const second = await call({ a: 1 }, key)

    expect(second.status).toBe(409)
    expect(second.body.code).toBe("idempotency_in_flight")
    expect(second.headers["retry-after"]).toBe("1")
    expect(runs()).toBe(1)
  })

  it.each([500, 503, 408])("doesn't run again after a %i, because the change may be saved", async (status) => {
    const { call, runs } = setup()
    await call({ a: 1 }, key, (res) => res.status(status).json({ message: "could not read the cart" }))
    const second = await call({ a: 1 }, key)

    expect(second).toMatchObject({ status, body: { message: "could not read the cart" } })
    expect(second.headers["idempotent-replayed"]).toBe("true")
    expect(runs()).toBe(1)
  })

  it("says so when the first request never answered", async () => {
    const { call, records, runs } = setup()
    await call({ a: 1 }, key, () => undefined)
    records.silent = true
    const second = await call({ a: 1 }, key)

    expect(second.status).toBe(409)
    expect(second.body.code).toBe("idempotency_outcome_unknown")
    expect(second.headers["retry-after"]).toBeUndefined()
    expect(runs()).toBe(1)
  })

  it("keeps an empty answer too", async () => {
    const { call, runs } = setup()
    await call({ a: 1 }, key, (res) => res.status(204).emit("finish"))
    const second = await call({ a: 1 }, key)

    expect(second.status).toBe(204)
    expect(runs()).toBe(1)
  })

  it.each([409, 425, 429])("lets the key run again after a %i", async (status) => {
    const { call, runs } = setup()
    await call({ a: 1 }, key, (res) => res.status(status).json({}))
    const second = await call({ a: 1 }, key)

    expect(second.status).toBe(200)
    expect(runs()).toBe(2)
  })

  it.each([500, 503, 408])("runs again after a %i when told to, as ACP asks", async (status) => {
    const { call, runs } = setup({ rerunWhenUnsure: true })
    await call({ a: 1 }, key, (res) => res.status(status).json({}))
    const second = await call({ a: 1 }, key)

    expect(second.status).toBe(200)
    expect(runs()).toBe(2)
  })

  it("runs the same key again when the first attempt is known to have changed nothing", async () => {
    const { call, records, runs } = setup()
    records.knows = "failed"
    const first = await call({ a: 1 }, key, (res) => res.status(500).json({}))
    const second = await call({ a: 1 }, key)

    expect(first.headers["idempotency-outcome"]).toBe("failed")
    expect(second.status).toBe(200)
    expect(second.headers["idempotent-replayed"]).toBeUndefined()
    expect(runs()).toBe(2)
  })

  it("says that the change was made when only the answer failed", async () => {
    const { call, records, runs } = setup()
    records.knows = "committed"
    await call({ a: 1 }, key, (res) => res.status(500).json({}))
    const second = await call({ a: 1 }, key)

    expect(second.status).toBe(500)
    expect(second.headers["idempotency-outcome"]).toBe("committed")
    expect(runs()).toBe(1)
  })

  it("refuses a key whose answer is no longer kept instead of running it as a new request", async () => {
    const { call, records, runs } = setup()
    await call({ a: 1 }, key)
    records.expired = true
    const second = await call({ a: 1 }, key)

    expect(second.status).toBe(409)
    expect(second.body.code).toBe("idempotency_key_expired")
    expect(runs()).toBe(1)
  })

  it("logs what happened to a repeat without the key itself", async () => {
    const { call, noted } = setup()
    await call({ a: 1 }, key)
    await call({ a: 1 }, key)
    await call({ a: 2 }, key)

    expect(noted.map((line) => line.split(" ")[1])).toEqual(["replayed", "conflict"])
    expect(noted.join()).not.toContain("idp_123")
  })

  it("repeats a refusal with its status", async () => {
    const { call, runs } = setup()
    await call({ a: 1 }, key, (res) => res.status(400).json({ message: "no such variant" }))
    const second = await call({ a: 1 }, key)

    expect(second).toMatchObject({ status: 400, body: { message: "no such variant" } })
    expect(runs()).toBe(1)
  })

  it("requires a key only when told to", async () => {
    const strict = setup({ required: true })
    const loose = setup()

    expect((await strict.call({ a: 1 })).body.code).toBe("idempotency_key_required")
    expect(strict.runs()).toBe(0)
    await loose.call({ a: 1 })
    await loose.call({ a: 1 })
    expect(loose.runs()).toBe(2)
  })

  it("keeps callers and endpoints apart", async () => {
    const { call, runs } = setup()
    await call({ a: 1 }, { ...key, authorization: "Bearer one" })
    await call({ a: 1 }, { ...key, authorization: "Bearer two" })
    await call({ a: 1 }, { ...key, authorization: "Bearer one" }, undefined, { url: "/checkout_sessions/cart_1" })

    expect(runs()).toBe(3)
  })

  it("knows a customer by who they are, not by the token they carry", async () => {
    const { call, runs } = setup()
    const first = await call({ a: 1 }, { ...key, authorization: "Bearer token-before-refresh" }, undefined, { actor: "cus_1" })
    const refreshed = await call({ a: 1 }, { ...key, authorization: "Bearer token-after-refresh" }, undefined, { actor: "cus_1" })
    const cookie = await call({ a: 1 }, key, undefined, { actor: "cus_1" })
    const someoneElse = await call({ a: 1 }, { ...key, authorization: "Bearer token-before-refresh" }, undefined, { actor: "cus_2" })

    expect(refreshed.headers["idempotent-replayed"]).toBe("true")
    expect(cookie.body).toEqual(first.body)
    expect(someoneElse.headers["idempotent-replayed"]).toBeUndefined()
    expect(runs()).toBe(2)
  })

  it.each(["", "   "])("refuses an empty key (%j) instead of running unprotected", async (empty) => {
    const { call, runs } = setup()
    const first = await call({ a: 1 }, { "idempotency-key": empty })

    expect(first.status).toBe(400)
    expect(first.body.code).toBe("invalid_idempotency_key")
    expect(runs()).toBe(0)
  })

  it.each([
    ["res.end(text)", (res: any) => res.status(201).end('{"order":1}')],
    ["a stream", (res: any) => (res.write("data: 1\n\n"), res.end())],
  ])("doesn't replay an empty answer when the first one went out through %s", async (_, handler) => {
    const { call, runs } = setup()
    const first = await call({ a: 1 }, key, handler)
    const second = await call({ a: 1 }, key, handler)

    expect(first.status).toBe(first.raw ? 201 : 200)
    expect(second.status).toBe(409)
    expect(second.body.code).toBe("idempotency_committed") // a 2xx: the change was made, only the answer is missing
    expect(runs()).toBe(1)
  })

  it("runs such a route again when told to", async () => {
    const { call, records, runs } = setup({ rerunWhenUnsure: true })
    await call({ a: 1 }, key, (res) => res.end("text"))

    expect([...records.rows.values()][0].silent).toBe(true) // the real claim() takes a silent row over
    expect(runs()).toBe(1)
  })

  it("keeps the answer out of the log when it can't be saved", async () => {
    const { call, records, logged } = setup()
    records.failing = new Error(`update retry_record set body = '{"email":"ann@example.com"}' where id = 'x' - connection refused`)
    const first = await call({ a: 1 }, key, (res) => res.json({ email: "ann@example.com" }))

    expect(first.status).toBe(200)
    expect(logged).toEqual(["safe-retry could not save the answer: connection refused"])
  })

  it("covers what happens to a cart and the start of a payment, not the making of a cart", () => {
    const matchers = (covered.routes ?? []).map((route) => route.matcher)

    expect(matchers).toEqual(["/store/carts/*", "/store/payment-collections/*", "/store/safe-retry"])
  })

  it("runs once when the same route is covered twice", async () => {
    const { call, runs } = setup()
    const inner = safeRetry()
    const covered = (res: any, req: any) => inner(req, res, () => res.json({ ok: true }))
    const first = await call({ a: 1 }, key, covered)
    const second = await call({ a: 1 }, key, covered)

    expect([first.status, second.status]).toEqual([200, 200])
    expect(second.headers["idempotent-replayed"]).toBe("true")
    expect(runs()).toBe(1)
  })

  it("reads the cart id the way the route does", () => {
    expect(cartIn("/store/carts/cart_1/line-items")).toBe("cart_1")
    expect(cartIn("/store/carts/cart%5F1/line-items")).toBe("cart_1")
    expect(cartIn("/store/carts/%E0%A4%A/line-items")).toBeUndefined()
    expect(cartIn("/store/payment-collections/pay_1/payment-sessions")).toBeUndefined()
  })

  it("writes an address one way, and keeps a slash inside an id apart from one between parts", () => {
    expect(plain("/store/carts/cart%5F1/line-items/")).toBe("/store/carts/cart_1/line-items")
    expect(plain("/store/carts/cart%5f1/line-items")).toBe("/store/carts/cart_1/line-items")
    expect(plain("/store/carts/a%2Fb")).toBe("/store/carts/a%2Fb")
    expect(plain("/store/carts/%E0%A4%A/line-items")).toBe("/store/carts/%E0%A4%A/line-items")
  })

  it("takes cart%5F1 and cart_1 for the same request", async () => {
    const { call, runs } = setup()
    await call({ a: 1 }, key, undefined, { url: "/store/x/cart%5F1" })
    const repeat = await call({ a: 1 }, key, undefined, { url: "/store/x/cart_1" })

    expect(runs()).toBe(1)
    expect(repeat.headers["idempotent-replayed"]).toBe("true")
  })

  it.each([
    ["cart%5F1", "cart%5F1"],
    ["cart%5F1", "cart_1"],
    ["cart%5f1", "cart_1"],
    ["cart%5f1", "cart%5F1"],
    ["cart_1", "cart%5F1"],
  ])("finds the row an older release left under %s when the repeat says %s", async (before, now) => {
    const { call, records, runs } = setup()
    const old = createHash("sha256").update(JSON.stringify([["", "", ""], `/store/x/${before}`, "idp_123"])).digest("hex")
    records.rows.set(old, { fingerprint: "someone else's", claim: "c", status: null, content_type: null, body: null })
    const repeat = await call({ a: 1 }, key, undefined, { url: `/store/x/${now}` })

    expect(runs()).toBe(0)
    expect(repeat.status).toBe(422)
  })

  it("leaves other methods alone", async () => {
    const { call, records, runs } = setup({ required: true })
    await call({}, {}, undefined, { method: "GET" })

    expect(runs()).toBe(1)
    expect(records.rows.size).toBe(0)
  })
})
