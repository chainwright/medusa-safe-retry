import { defineMiddlewares } from "@medusajs/framework/http"
import { safeRetry } from "./middlewares/safe-retry"

export default defineMiddlewares({
  routes: [{ matcher: "/store/carts*", method: ["POST"], middlewares: [safeRetry()] }],
})
