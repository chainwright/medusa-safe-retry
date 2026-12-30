import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { SAFE_RETRY_MODULE } from "../../../modules/safe-retry"
import type SafeRetryService from "../../../modules/safe-retry/service"
import { recordId } from "../../middlewares/safe-retry"

/** GET /store/safe-retry?path=/store/carts/cart_123/line-items with the same Idempotency-Key: what became of that request. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const { path } = req.query
  const key = req.get("idempotency-key")
  if (typeof path !== "string" || !key?.trim()) {
    return res.status(400).json({ type: "invalid_request", code: "invalid_lookup", message: "Send the Idempotency-Key header and ?path= with the address of the request" })
  }
  const records = req.scope.resolve<SafeRetryService>(SAFE_RETRY_MODULE)
  const operation = await records.look(await recordId(req, path.split("?")[0], key, (ids) => records.known(ids)), records.settings.leaseSeconds)
  res.set("Cache-Control", "no-store")
  if (!operation) {
    return res.status(404).json({ type: "not_found", code: "idempotency_key_unknown", message: "No request with this Idempotency-Key is on record. It never got here, or it was turned away before it ran" })
  }
  return res.json({ operation })
}
