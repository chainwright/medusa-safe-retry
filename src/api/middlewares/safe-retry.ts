import { createHash } from "crypto"
import { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { asValue } from "@medusajs/framework/awilix"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SAFE_RETRY_MODULE } from "../../modules/safe-retry"
import type SafeRetryService from "../../modules/safe-retry/service"
import type { Outcome } from "../../modules/safe-retry/service"
import { canTrack, during, stopTracking, watchEngine, type Operation } from "../../modules/safe-retry/tracking"

type Options = {
  /** Refuse a POST that has no key, as ACP asks. Off: a request without a key runs as before. */
  required?: boolean
  /**
   * What a repeat does when nobody can tell whether the first attempt made its change: it answered 5xx or 408,
   * or never answered. Off: it never runs again, the caller gets that answer back and should look at the cart.
   * On: it runs again, as ACP asks (section 6: a 5xx must not be kept). Only for routes that are safe to run twice.
   */
  rerunWhenUnsure?: boolean
}

// Set on a request that is already covered. A second safeRetry on the same route would take the first one for a repeat.
const COVERED = Symbol.for("medusa-safe-retry")

const hash = (value: string) => createHash("sha256").update(value).digest("hex")

// Key order doesn't matter, array order does, and null is not the same as a missing field.
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

// Refused before anything ran: the same key may try again.
const refused = (status: number) => [409, 425, 429].includes(status)

// The change may already be saved: Medusa's cart routes change the cart first and read it back afterwards.
const unsure = (status: number) => status >= 500 || status === 408

/** The id as the route sees it: Express decodes the address, so cart%5F1 is cart_1. */
export const cartIn = (address: string) => {
  const id = /^\/store\/carts\/([^/]+)/.exec(address)?.[1]
  try {
    return id && decodeURIComponent(id)
  } catch {
    return undefined
  }
}

// Medusa's own routes: one workflow makes the change, so how it ended says whether the change was made.
const ONE_WORKFLOW = /^\/store\/(carts|payment-collections)\/[^/]+/

/** One way to write an address. The route sees cart%5F1 and cart_1 as the same cart, so a repeat may use either. */
export const plain = (address: string) =>
  address
    .replace(/\/+$/, "")
    .split("/")
    .map((part) => {
      try {
        return encodeURIComponent(decodeURIComponent(part))
      } catch {
        return part
      }
    })
    .join("/")

/**
 * One row per caller, address and key. The status route finds the same row with this. Releases before 0.3.2 kept
 * cart%5F1 and cart_1 apart, so a row they left is looked for under the spelling that was sent and under the two ways
 * to encode the underscore, the only character in Medusa's ids that anyone encodes. The key is hashed into the id,
 * which is why a migration can't rename those rows.
 */
export async function recordId(req: MedusaRequest, path: string, key: string, known: (ids: string[]) => Promise<Set<string>>) {
  // The caller is who Medusa says it is. A token changes with every login and refresh, and the same customer can
  // come with a session cookie instead, so the Authorization header only counts when Medusa names nobody.
  const actor: string = (req as any).auth_context?.actor_id ?? ""
  const who = [actor ? "" : req.get("authorization") ?? "", req.get("x-publishable-api-key") ?? "", actor]
  const address = plain(path)
  const ids = [path.replace(/\/+$/, ""), address, address.replace(/_/g, "%5F"), address.replace(/_/g, "%5f")].map((spelling) =>
    hash(JSON.stringify([who, spelling, key]))
  )
  const found = await known([...new Set(ids)])
  return ids.find((id) => found.has(id)) ?? ids[1]
}

/** The same POST with the same Idempotency-Key runs once. Every repeat gets the first answer back. */
export function safeRetry({
  required = false,
  rerunWhenUnsure = false,
}: Options = {}) {
  const runsAgain = (status: number) => refused(status) || (rerunWhenUnsure && unsure(status))

  return async (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
    if (req.method !== "POST" || (req as any)[COVERED]) {
      return next()
    }
    const refuse = (status: number, code: string, message: string) =>
      res.status(status).json({ type: "invalid_request", code, message })

    const key = req.get("idempotency-key")
    if (key === undefined) {
      return required
        ? refuse(400, "idempotency_key_required", "Idempotency-Key header is required on all POST requests")
        : next()
    }
    ;(req as any)[COVERED] = true
    // An empty key is a client whose key generator failed. Running it unprotected would hide that.
    if (!key.trim() || key.length > 255) {
      return refuse(400, "invalid_idempotency_key", "Idempotency-Key must have between 1 and 255 characters")
    }
    res.set("Idempotency-Key", key)

    const [path, query = ""] = req.originalUrl.split("?")
    const address = plain(path)
    const fingerprint = hash(`${query}\n${canonical(req.body ?? {})}`)
    const records = req.scope.resolve<SafeRetryService>(SAFE_RETRY_MODULE)
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
    let id: string
    try {
      id = await recordId(req, path, key, (ids) => records.known(ids))
    } catch (error) {
      return next(error)
    }

    /** One line per event, with the same short id every time, so one request can be followed through the log. */
    const note = (level: "info" | "warn", event: string, more: Record<string, unknown> = {}) =>
      logger[level](`safe-retry ${event} ${JSON.stringify({ op: id.slice(0, 12), path: address, ...more })}`)
    const tell = (outcome: Outcome | null) => outcome && res.set("Idempotency-Outcome", outcome)

    const cartId = cartIn(address)
    let tracked = false
    let result: Awaited<ReturnType<SafeRetryService["claim"]>>
    try {
      tracked = !!cartId && (await canTrack(req.scope, (message) => logger.warn(message)))
      result = await records.claim({ ...records.settings, id, fingerprint, path: address, tracked, rerunWhenUnsure })
    } catch (error) {
      return next(error)
    }

    if (result.state === "different_body") {
      note("warn", "conflict")
      return refuse(422, "idempotency_conflict", "Idempotency-Key has already been used with a different request body")
    }
    if (result.state === "expired") {
      note("warn", "expired_key")
      return refuse(409, "idempotency_key_expired", "This Idempotency-Key was used before and its answer is no longer kept. Nothing was run. Read the cart, then use a new key")
    }
    if (result.state === "running") {
      res.set("Retry-After", "1")
      note("info", "in_flight")
      return refuse(409, "idempotency_in_flight", "A request with this Idempotency-Key is currently being processed")
    }
    if (result.state === "committed") {
      tell("committed")
      note("warn", "answer_lost", { outcome: "committed" })
      return refuse(409, "idempotency_committed", "The first request with this Idempotency-Key made its change, but its answer was lost. Read the cart, don't send it again")
    }
    if (result.state === "unknown") {
      note("warn", "outcome_unknown")
      return refuse(
        409,
        "idempotency_outcome_unknown",
        "The first request with this Idempotency-Key left no answer to give back, so its change may or may not have been made. Check before sending it again with a new key"
      )
    }
    if (result.state === "done") {
      res.set("Idempotent-Replayed", "true")
      tell(result.outcome)
      note("info", "replayed", { status: result.status, outcome: result.outcome ?? "outcome_unknown" })
      res.set("Content-Type", result.content_type ?? "application/json; charset=utf-8")
      return res.status(result.status).send(result.body)
    }

    // This attempt runs the request. Its answer is saved before it is sent, so it survives a caller that hung up.
    const { claim } = result
    if (result.again) {
      note("info", "run_again") // the attempt before is known to have changed nothing
    }
    const operation: Operation = { id, claim, cartId: tracked ? cartId : undefined }
    if (ONE_WORKFLOW.test(address) && req.scope.hasRegistration?.(Modules.WORKFLOW_ENGINE)) {
      req.scope.register({ [Modules.WORKFLOW_ENGINE]: asValue(watchEngine(req.scope.resolve(Modules.WORKFLOW_ENGINE), operation)) })
    }
    const settle = async (status: number, body: string): Promise<Outcome | null> => {
      const outcome = await records.outcomeOf(operation, { status, path: address, body })
      if (operation.cartId && !operation.touched && status < 300 && /\/line-items$/.test(address) && Number((req.body as any)?.quantity) > 0) {
        // An item went in and nothing was written down about it: this Medusa saves carts some other way. Stop claiming to know.
        stopTracking()
        logger.error("safe-retry can't see changes to carts in this version of Medusa, outcomes after a crash will be reported as unknown")
      }
      if (status >= 500 || status === 408) {
        note("warn", "failed_answer", { status, outcome: outcome ?? "outcome_unknown" })
      }
      return outcome
    }
    /** Saves the answer, or lets the key go when the request was turned away before it ran. */
    const keep = async (body: string, seen = true) => {
      const status = res.statusCode
      const ran = operation.flow === "done" || operation.touched
      try {
        if (runsAgain(status) && !(ran && refused(status))) {
          return await records.release(id, claim)
        }
        const outcome = await settle(status, body)
        if (refused(status) && outcome === "failed") {
          return await records.release(id, claim) // it was undone
        }
        if (seen) {
          tell(outcome)
          await records.finish(id, claim, { status, content_type: res.get("Content-Type") ?? null, body, outcome })
        } else {
          await records.giveUp(id, claim, outcome) // it ran, but its answer was never seen here: a repeat is told so, not sent an empty one
        }
      } catch (error) {
        // the reason only: the full message carries the statement, and with it the whole answer
        logger.error(`safe-retry could not save the answer: ${String((error as Error)?.message).split(" - ").pop()!.slice(0, 300)}`)
      } finally {
        operation.over = true
      }
    }
    let settled = false
    // A body that went out some other way than res.json or res.send(text): res.end, res.write, a Buffer, a redirect.
    let unseen = false
    for (const name of ["write", "end"] as const) {
      const original = (res[name] as (...args: unknown[]) => unknown).bind(res)
      ;(res as any)[name] = (chunk: unknown, ...rest: unknown[]) => {
        unseen ||= !settled && !!chunk && typeof chunk !== "function"
        return original(chunk, ...rest)
      }
    }
    const send = res.send.bind(res)
    res.send = ((body: unknown) => {
      if (settled || typeof body !== "string") {
        return send(body) // res.send(object) comes back here as a string
      }
      settled = true
      void keep(body).then(() => send(body))
      return res
    }) as typeof res.send
    res.on("finish", () => {
      if (!settled) {
        settled = true
        void keep("", !unseen)
      }
    })
    during(operation, next)
  }
}
