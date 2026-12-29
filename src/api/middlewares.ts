import { authenticate, defineMiddlewares } from "@medusajs/framework/http"
import { safeRetry } from "./middlewares/safe-retry"

export default defineMiddlewares({
  routes: [
    // Every POST on a cart. Not "/store/carts" itself: guests have nothing but the key to tell them apart there,
    // so a key two of them share would hand the second one the first one's cart.
    { matcher: "/store/carts/*", method: ["POST"], middlewares: [safeRetry()] },
    // Starting the payment with the provider.
    { matcher: "/store/payment-collections/*", method: ["POST"], middlewares: [safeRetry()] },
    // Who is asking has to be worked out the same way as on the cart routes, a guest included.
    { matcher: "/store/safe-retry", method: ["GET"], middlewares: [authenticate("customer", ["session", "bearer"], { allowUnauthenticated: true })] },
  ],
})
