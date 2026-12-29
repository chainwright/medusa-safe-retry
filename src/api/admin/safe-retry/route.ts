import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { SAFE_RETRY_MODULE } from "../../../modules/safe-retry"
import type SafeRetryService from "../../../modules/safe-retry/service"

/** GET /admin/safe-retry: how many requests with a key are in which state. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) =>
  res.json({ requests: await req.scope.resolve<SafeRetryService>(SAFE_RETRY_MODULE).counts() })
