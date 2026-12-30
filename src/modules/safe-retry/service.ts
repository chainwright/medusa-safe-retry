import { randomUUID } from "crypto"
import { InjectManager, InjectTransactionManager, MedusaContext, MedusaService } from "@medusajs/framework/utils"
import RetryRecord from "./models/retry-record"
import type { Change, Operation } from "./tracking"

export type Outcome = "committed" | "failed"
export type Settings = {
  /** How long an answer can be asked for again. ACP asks for at least 24 hours. */
  keepSeconds: number
  /** After this long without an answer the first attempt counts as dead. */
  leaseSeconds: number
  /** How long a used key is remembered after its answer is gone. Until then it is refused, not run as a new request. */
  rememberSeconds: number
}
type Stored = { status: number; content_type: string | null; body: string; outcome: Outcome | null }
export type Claim =
  | { state: "mine"; claim: string; again: boolean }
  | { state: "running" }
  | { state: "unknown" }
  | { state: "committed" }
  | { state: "expired" }
  | { state: "different_body" }
  | ({ state: "done" } & Stored)

/** Adding, changing and removing items. Here the outcome is read from what was done to the items, so it is certain. */
const LINE_ITEMS = /^\/store\/carts\/[^/]+\/line-items(\/[^/]+)?$/
/** Other changes to the cart. Here it is known when the workflow finished or was undone, but not after a crash. */
const CART = /^\/store\/carts\/[^/]+(?!.*\/complete$)(\/.*)?$/

/** Completing a cart answers 200 without an order when the payment didn't go through. */
const COMPLETE = /^\/store\/carts\/[^/]+\/complete$/

/**
 * No change on record only means "nothing was changed" when the attempt surely wrote its changes down. Releases before
 * 0.3.2 didn't always (a cart id sent as cart%5F1), and one of their servers may still be running next to this one.
 * So an attempt of this release says so in its claim, and nobody else's "failed" is believed.
 */
const WITNESSED = "w1:"
const believed = (claim: string, outcome: Outcome | null) => (outcome === "failed" && !claim.startsWith(WITNESSED) ? null : outcome)
const FAILED = `(outcome = 'failed' and claim like '${WITNESSED}%')`

const UNKNOWN = `((outcome = 'failed' and claim not like '${WITNESSED}%') or (outcome is null
  and (status is not null or closed_at is not null or claimed_at < now() - ? * interval '1 second')))`

const net = (rows: { changes: Change[] | string }[]): Change[] => {
  const all = new Map<string, Change>()
  for (const { changes } of rows) {
    for (const c of typeof changes === "string" ? (JSON.parse(changes) as Change[]) : changes) {
      all.set(c.line_item_id, { ...c, from: all.get(c.line_item_id)?.from ?? c.from })
    }
  }
  return [...all.values()].filter((c) => c.from !== c.to)
}

export default class SafeRetryService extends MedusaService({ RetryRecord }) {
  readonly settings: Settings

  constructor(container: any, options: Partial<Settings> = {}) {
    // @ts-ignore
    super(...arguments)
    this.settings = {
      keepSeconds: options?.keepSeconds ?? 86_400,
      leaseSeconds: options?.leaseSeconds ?? 300,
      rememberSeconds: options?.rememberSeconds ?? 30 * 86_400,
    }
  }

  /**
   * One statement decides who runs the request, so two attempts arriving together can't both win. A row is taken over
   * when it is known that the attempt before changed nothing, and when the key is so old that it was forgotten.
   * With `rerunWhenUnsure` it is also taken over when its attempt has been silent for `leaseSeconds` or has expired.
   */
  @InjectManager()
  async claim(
    input: { id: string; fingerprint: string; path: string; tracked: boolean; rerunWhenUnsure: boolean } & Settings,
    @MedusaContext() ctx: any = {}
  ): Promise<Claim> {
    const claim = WITNESSED + randomUUID()
    const { id, fingerprint, path, tracked, leaseSeconds, keepSeconds, rememberSeconds, rerunWhenUnsure } = input
    for (const settled of [false, true]) {
      const won = await ctx.manager.execute(
        `insert into retry_record (id, fingerprint, claim, claimed_at, expires_at, path, tracked)
         values (?, ?, ?, now(), now() + ? * interval '1 second', ?, ?)
         on conflict (id) do update set
           fingerprint = excluded.fingerprint, claim = excluded.claim, claimed_at = excluded.claimed_at,
           expires_at = excluded.expires_at, path = excluded.path, tracked = excluded.tracked,
           status = null, content_type = null, body = null, outcome = null, closed_at = null, updated_at = now()
         where retry_record.expires_at < now() - ? * interval '1 second'
            or (retry_record.fingerprint = excluded.fingerprint and retry_record.expires_at >= now() and (
                 (retry_record.outcome = 'failed' and retry_record.claim like '${WITNESSED}%' and coalesce(retry_record.status, 500) in (408, 500, 501, 502, 503, 504))
                 or (?::boolean and retry_record.status is null and retry_record.claimed_at < now() - ? * interval '1 second')))
         returning created_at < now() as again`,
        [id, fingerprint, claim, keepSeconds, path, tracked, rerunWhenUnsure ? 0 : rememberSeconds, rerunWhenUnsure, leaseSeconds]
      )
      if (won.length) {
        return { state: "mine", claim, again: won[0].again }
      }
      const [row] = await ctx.manager.execute(
        `select claim, fingerprint, status, content_type, body, outcome, expires_at < now() as expired,
                claimed_at < now() - ? * interval '1 second' as silent
         from retry_record where id = ?`,
        [leaseSeconds, id]
      )
      if (!row) {
        return { state: "running" } // released a moment ago; the caller is told to try again
      }
      if (row.expired) {
        return { state: "expired" }
      }
      if (row.fingerprint !== fingerprint) {
        return { state: "different_body" }
      }
      if (row.status !== null) {
        return { state: "done", status: row.status, content_type: row.content_type, body: row.body, outcome: believed(row.claim, row.outcome) }
      }
      if (!row.silent) {
        return { state: "running" }
      }
      const outcome = believed(row.claim, row.outcome) ?? (settled ? null : await this.close(id, row.claim))
      if (outcome !== "failed" || settled) {
        return { state: outcome === "committed" ? "committed" : outcome === "running" ? "running" : "unknown" }
      }
      // nothing was changed and the first attempt can't change anything any more: go round once and take it over
    }
    return { state: "running" }
  }

  /**
   * The attempt went silent. From here on it can't touch the cart, so what it did is final and can be told.
   * Waits for a transaction of that attempt that is still open; if it stays open, the attempt is not dead.
   * `claim` is the attempt that was seen silent. A silent attempt stays silent, so its claim is all there is to check again.
   */
  async close(id: string, claim: string): Promise<Outcome | "running" | null> {
    try {
      return await this.close_(id, claim)
    } catch (error) {
      if (/lock timeout/i.test(String((error as Error)?.message))) {
        return "running"
      }
      throw error
    }
  }

  @InjectTransactionManager()
  protected async close_(id: string, claim: string, @MedusaContext() ctx: any = {}): Promise<Outcome | "running" | null> {
    const db = ctx.transactionManager
    await db.execute(`set local lock_timeout = '2s'`)
    // the only lock that waits for a transaction of that attempt, see tracking.ts
    const [open] = await db.execute(`select path, tracked, claim, status from retry_record where id = ? for update`, [id])
    if (!open || open.claim !== claim || open.status !== null) {
      return "running" // while this waited, a repeat took the key over or the answer came after all. Neither is for us to end
    }
    if (!open.tracked || !LINE_ITEMS.test(open.path)) {
      return null // stopping it would tell nobody anything, and it may be an order waiting for a slow bank. If it answers after all, that is kept
    }
    const changed = (await this.changesOf(db, id, open.claim)).length > 0
    if (!changed && !open.claim.startsWith(WITNESSED)) {
      return null // nothing on record, and no promise that there would be
    }
    const [row] = await db.execute(
      `update retry_record set closed_at = coalesce(closed_at, now()), updated_at = now()
       where id = ? and status is null returning outcome`,
      [id]
    )
    if (!row) {
      return null
    }
    const outcome = changed ? "committed" : row.outcome ?? "failed"
    await db.execute(`update retry_record set outcome = ? where id = ?`, [outcome, id])
    return outcome
  }

  private async changesOf(db: any, id: string, claim: string) {
    return net(await db.execute(`select changes from retry_change where record_id = ? and claim = ? order by id`, [id, claim]))
  }

  /** The attempt answered. Did it make its change? Null when that can't be told. */
  @InjectManager()
  async outcomeOf(
    { id, claim, flow, cartId }: Operation,
    { status, path, body }: { status: number; path: string; body: string },
    @MedusaContext() ctx: any = {}
  ): Promise<Outcome | null> {
    if (COMPLETE.test(path)) {
      return status < 300 && /"type":\s*"order"/.test(body) ? "committed" : null
    }
    if (flow === "done" || (status >= 200 && status < 300)) {
      return "committed"
    }
    if (cartId && LINE_ITEMS.test(path)) {
      return (await this.changesOf(ctx.manager, id, claim)).length ? "committed" : "failed"
    }
    return CART.test(path) && (flow === "reverted" || (!flow && status < 500)) ? "failed" : null
  }

  @InjectManager()
  async finish(id: string, claim: string, answer: Stored, @MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(
      `update retry_record set status = ?, content_type = ?, body = ?, outcome = ?, updated_at = now()
       where id = ? and claim = ? and closed_at is null`,
      [answer.status, answer.content_type, answer.body, answer.outcome, id, claim]
    )
  }

  @InjectManager()
  async known(ids: string[], @MedusaContext() ctx: any = {}): Promise<Set<string>> {
    const rows = await ctx.manager.execute(`select id from retry_record where id in (${ids.map(() => "?").join(", ")})`, ids)
    return new Set(rows.map((row: { id: string }) => row.id))
  }

  @InjectManager()
  async release(id: string, claim: string, @MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(`delete from retry_record where id = ? and claim = ? and status is null and closed_at is null`, [id, claim])
  }

  /** The attempt ran but left no answer to keep. Its row counts as silent from now on. */
  @InjectManager()
  async giveUp(id: string, claim: string, outcome: Outcome | null, @MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(
      `update retry_record set claimed_at = to_timestamp(0), outcome = ?, updated_at = now() where id = ? and claim = ? and status is null`,
      [outcome, id, claim]
    )
  }

  /** What became of the request with this key, for a storefront that has to decide what to do next. */
  @InjectManager()
  async look(id: string, leaseSeconds: number, @MedusaContext() ctx: any = {}) {
    const read = async () =>
      (
        await ctx.manager.execute(
          `select claim, status, outcome, created_at, claimed_at, expires_at, claimed_at < now() - ? * interval '1 second' as silent
           from retry_record where id = ?`,
          [leaseSeconds, id]
        )
      )[0]
    let row = await read()
    if (!row) {
      return null
    }
    let open = false
    if (row.status === null && !believed(row.claim, row.outcome)) {
      open = !row.silent || (await this.close(id, row.claim)) === "running"
      row = (await read()) ?? row
    }
    return {
      status: believed(row.claim, row.outcome) ?? (open && row.status === null ? "in_progress" : "outcome_unknown"),
      answer_status: row.status,
      changes: await this.changesOf(ctx.manager, id, row.claim),
      started_at: row.claimed_at,
      answer_expires_at: row.expires_at,
    }
  }

  /** Counts for a dashboard or an alert. */
  @InjectManager()
  async counts(@MedusaContext() ctx: any = {}) {
    const [row] = await ctx.manager.execute(
      `select count(*) filter (where status is null and outcome is null and closed_at is null and claimed_at >= now() - ? * interval '1 second') as in_progress,
              count(*) filter (where outcome = 'committed') as committed,
              count(*) filter (where ${FAILED}) as failed,
              count(*) filter (where ${UNKNOWN}) as outcome_unknown,
              min(created_at) filter (where ${UNKNOWN}) as oldest_unknown_at
       from retry_record where expires_at >= now()`,
      Array(3).fill(this.settings.leaseSeconds)
    )
    const { oldest_unknown_at, ...counts } = row
    return { ...Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, Number(n)])), oldest_unknown_at }
  }

  /**
   * Answers go when they expire. The key itself stays for `rememberSeconds`, without the answer. What an attempt did
   * to the cart stays with it for as long as nobody has settled the outcome: it is the only proof there is.
   */
  @InjectManager()
  async forgetExpired(@MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(`update retry_record set body = null, content_type = null where expires_at < now() and body is not null`)
    await ctx.manager.execute(`delete from retry_record where expires_at < now() - ? * interval '1 second'`, [this.settings.rememberSeconds])
    await ctx.manager.execute(
      `delete from retry_change c where not exists (
         select 1 from retry_record r where r.id = c.record_id and r.claim = c.claim and (r.expires_at >= now() or r.outcome is null))`
    )
  }
}
