import { randomUUID } from "crypto"
import { InjectManager, MedusaContext, MedusaService } from "@medusajs/framework/utils"
import RetryRecord from "./models/retry-record"

type Stored = { status: number; content_type: string | null; body: string }
export type Claim =
  | { state: "mine"; claim: string }
  | { state: "running" }
  | { state: "unknown" }
  | { state: "different_body" }
  | ({ state: "done" } & Stored)

export default class SafeRetryService extends MedusaService({ RetryRecord }) {
  /**
   * One statement decides who runs the request, so two attempts arriving together can't both win.
   * A row is taken over when it has expired. With `rerunWhenUnsure` it is also taken over when its attempt has been
   * silent for `leaseSeconds`; without it, that attempt is reported as "unknown", because it may have made its change.
   */
  @InjectManager()
  async claim(
    input: { id: string; fingerprint: string; leaseSeconds: number; keepSeconds: number; rerunWhenUnsure: boolean },
    @MedusaContext() ctx: any = {}
  ): Promise<Claim> {
    const claim = randomUUID()
    const { id, fingerprint, leaseSeconds, keepSeconds, rerunWhenUnsure } = input
    const won = await ctx.manager.execute(
      `insert into retry_record (id, fingerprint, claim, claimed_at, expires_at)
       values (?, ?, ?, now(), now() + ? * interval '1 second')
       on conflict (id) do update set
         fingerprint = excluded.fingerprint, claim = excluded.claim, claimed_at = excluded.claimed_at,
         expires_at = excluded.expires_at, status = null, content_type = null, body = null, updated_at = now()
       where retry_record.expires_at < now()
          or (?::boolean and retry_record.status is null and retry_record.fingerprint = excluded.fingerprint
              and retry_record.claimed_at < now() - ? * interval '1 second')
       returning id`,
      [id, fingerprint, claim, keepSeconds, rerunWhenUnsure, leaseSeconds]
    )
    if (won.length) {
      return { state: "mine", claim }
    }
    const [row] = await ctx.manager.execute(
      `select fingerprint, status, content_type, body,
              claimed_at < now() - ? * interval '1 second' as silent
       from retry_record where id = ?`,
      [leaseSeconds, id]
    )
    if (!row) {
      return { state: "running" } // released a moment ago; the caller is told to try again
    }
    if (row.fingerprint !== fingerprint) {
      return { state: "different_body" }
    }
    if (row.status === null) {
      return { state: row.silent ? "unknown" : "running" }
    }
    return { state: "done", status: row.status, content_type: row.content_type, body: row.body }
  }

  @InjectManager()
  async finish(id: string, claim: string, answer: Stored, @MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(
      `update retry_record set status = ?, content_type = ?, body = ?, updated_at = now() where id = ? and claim = ?`,
      [answer.status, answer.content_type, answer.body, id, claim]
    )
  }

  @InjectManager()
  async release(id: string, claim: string, @MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(`delete from retry_record where id = ? and claim = ? and status is null`, [id, claim])
  }

  /** The attempt ran but left no answer to keep. Its row counts as silent from now on: "unknown", or run again with `rerunWhenUnsure`. */
  @InjectManager()
  async giveUp(id: string, claim: string, @MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(
      `update retry_record set claimed_at = to_timestamp(0), updated_at = now() where id = ? and claim = ? and status is null`,
      [id, claim]
    )
  }

  @InjectManager()
  async forgetExpired(@MedusaContext() ctx: any = {}) {
    await ctx.manager.execute(`delete from retry_record where expires_at < now()`)
  }
}
