import { createHash } from "crypto"
import { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { SAFE_RETRY_MODULE } from "../../modules/safe-retry"
import type SafeRetryService from "../../modules/safe-retry/service"

type Options = {
  /** Refuse a POST that has no key, as ACP asks. Off: a request without a key runs as before. */
  required?: boolean
  /** How long an answer can be asked for again. ACP asks for at least 24 hours. */
  keepSeconds?: number
  /** After this long without an answer the first attempt counts as dead. */
  leaseSeconds?: number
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

/** The same POST with the same Idempotency-Key runs once. Every repeat gets the first answer back. */
export function safeRetry({
  required = false,
  keepSeconds = 86_400,
  leaseSeconds = 300,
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
    if (!key) {
      return required
        ? refuse(400, "idempotency_key_required", "Idempotency-Key header is required on all POST requests")
        : next()
    }
    ;(req as any)[COVERED] = true
    res.set("Idempotency-Key", key)
    if (key.length > 255) {
      return refuse(400, "invalid_idempotency_key", "Idempotency-Key can have at most 255 characters")
    }

    const [path, query = ""] = req.originalUrl.split("?")
    const who = [
      req.get("authorization") ?? "",
      req.get("x-publishable-api-key") ?? "",
      (req as any).auth_context?.actor_id ?? "",
    ]
    const id = hash(JSON.stringify([who, path.replace(/\/+$/, ""), key]))
    const fingerprint = hash(`${query}\n${canonical(req.body ?? {})}`)
    const records = req.scope.resolve<SafeRetryService>(SAFE_RETRY_MODULE)
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)

    let result: Awaited<ReturnType<SafeRetryService["claim"]>>
    try {
      result = await records.claim({ id, fingerprint, leaseSeconds, keepSeconds, rerunWhenUnsure })
    } catch (error) {
      return next(error)
    }

    if (result.state === "different_body") {
      return refuse(422, "idempotency_conflict", "Idempotency-Key has already been used with a different request body")
    }
    if (result.state === "running") {
      res.set("Retry-After", "1")
      return refuse(409, "idempotency_in_flight", "A request with this Idempotency-Key is currently being processed")
    }
    if (result.state === "unknown") {
      return refuse(
        409,
        "idempotency_outcome_unknown",
        "The first request with this Idempotency-Key never answered, so its change may or may not have been made. Check before sending it again with a new key"
      )
    }
    if (result.state === "done") {
      res.set("Idempotent-Replayed", "true")
      res.set("Content-Type", result.content_type ?? "application/json; charset=utf-8")
      return res.status(result.status).send(result.body)
    }

    // This attempt runs the request. Its answer is saved before it is sent, so it survives a caller that hung up.
    const { claim } = result
    let settled = false
    const send = res.send.bind(res)
    res.send = ((body: unknown) => {
      if (settled || typeof body !== "string") {
        return send(body) // res.send(object) comes back here as a string
      }
      settled = true
      const status = res.statusCode
      const saved = runsAgain(status)
        ? records.release(id, claim)
        : records.finish(id, claim, { status, content_type: res.get("Content-Type") ?? null, body })
      saved
        .catch((error) => logger.error(`safe-retry could not save the answer: ${(error as Error).message}`))
        .finally(() => send(body))
      return res
    }) as typeof res.send
    res.on("finish", () => {
      if (!settled) {
        settled = true // an empty answer: a repeat gets the same status and no body
        const status = res.statusCode
        const saved = runsAgain(status)
          ? records.release(id, claim)
          : records.finish(id, claim, { status, content_type: res.get("Content-Type") ?? null, body: "" })
        saved.catch((error) => logger.error(`safe-retry could not save the answer: ${(error as Error).message}`))
      }
    })
    next()
  }
}
