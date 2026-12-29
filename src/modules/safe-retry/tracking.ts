import { AsyncLocalStorage } from "async_hooks"
import { MikroOrmBase, Modules } from "@medusajs/framework/utils"

/** One attempt at a request that carries a key. */
export type Operation = {
  id: string
  claim: string
  /** Set when changes to this cart's items can be written down in the transaction that makes them. */
  cartId?: string
  /** How the route's workflow ended. */
  flow?: "done" | "reverted" | "failed"
  /** A change was written down. */
  touched?: boolean
  /** The answer is out. Whatever still runs because of this request is no longer part of it. */
  over?: boolean
}
export type Change = { line_item_id: string; from: number; to: number }

const running: AsyncLocalStorage<Operation> = ((globalThis as any)[Symbol.for("medusa-safe-retry.running")] ??=
  new AsyncLocalStorage<Operation>())
const PATCHED = Symbol.for("medusa-safe-retry.patched")

export const during = <T>(operation: Operation, run: () => T): T => running.run(operation, run)

/** The attempt was already declared over (its lease ran out and somebody asked), so it may not change the cart any more. */
export class TooLate extends Error {
  constructor() {
    super("This request took longer than its lease, and its outcome has already been given out")
  }
}

/**
 * Every write in Medusa goes through this one method. When the write belongs to a request with a key and touches its cart,
 * what it did to the items is saved in the same transaction. Either both are in the database or neither is.
 */
function watchTransactions() {
  const base = MikroOrmBase.prototype as any
  if (base[PATCHED]) {
    return
  }
  base[PATCHED] = true
  const transaction = base.transaction
  base.transaction = function (task: (manager: any) => Promise<unknown>, options: any = {}) {
    const operation = running.getStore()
    if (!operation?.cartId || operation.over || options?.transaction || !this.manager_?.getMetadata?.().find?.("Cart")) {
      return transaction.call(this, task, options)
    }
    return transaction.call(
      this,
      async (manager: any) => {
        // The weakest lock there is: only close() waits for it. Repeats that arrive meanwhile are told to wait at once.
        const alive = await manager.execute(
          `select 1 from retry_record where id = ? and claim = ? and closed_at is null for key share`,
          [operation.id, operation.claim]
        )
        if (!alive.length) {
          throw new TooLate()
        }
        const before = new Map((await items(manager, operation.cartId!)).map((i) => [i.id, i.quantity]))
        const result = await task(manager)
        await manager.flush()
        const after = await items(manager, operation.cartId!)
        const changes: Change[] = [
          // only rows this very transaction wrote: another tab may have changed the cart in between
          ...after.filter((i) => i.mine && before.get(i.id) !== i.quantity).map((i) => ({ line_item_id: i.id, from: before.get(i.id) ?? 0, to: i.quantity })),
          ...[...before].filter(([id]) => !after.some((i) => i.id === id)).map(([id, from]) => ({ line_item_id: id, from, to: 0 })),
        ]
        if (changes.length) {
          await manager.execute(`insert into retry_change (record_id, claim, changes) values (?, ?, ?::jsonb)`, [
            operation.id,
            operation.claim,
            JSON.stringify(changes),
          ])
          operation.touched = true
        }
        return result
      },
      options
    )
  }
}

const items = async (manager: any, cartId: string): Promise<{ id: string; quantity: number; mine: boolean }[]> =>
  (
    await manager.execute(
      `select id, quantity, xmin::text::bigint = txid_current() % 4294967296 as mine
       from cart_line_item where cart_id = ? and deleted_at is null`,
      [cartId]
    )
  ).map((i: any) => ({ ...i, quantity: Number(i.quantity) }))

let possible: Promise<boolean> | undefined

/** False when the cart lives in another database or behind another copy of Medusa's code. Then outcomes are not guessed. */
export const canTrack = (scope: { resolve: (name: string) => any }, warn: (message: string) => void) =>
  (possible ??= (async () => {
    const repository = scope.resolve(Modules.CART).baseRepository_
    if (repository instanceof MikroOrmBase) {
      const [row] = await (repository as any)
        .getFreshManager()
        .execute(`select to_regclass('retry_change') is not null and to_regclass('cart_line_item') is not null as here`)
      if (row.here) {
        watchTransactions()
        return true
      }
    }
    warn("safe-retry can't see carts from its own database, outcomes after a crash will be reported as unknown")
    return false
  })().catch((error) => {
    possible = undefined // the database didn't answer this time; the next request asks again
    warn(`safe-retry could not check whether it sees carts, will try again: ${String(error?.message).slice(0, 200)}`)
    return false
  }))

export const stopTracking = () => {
  possible = Promise.resolve(false)
}

/** The workflow engine as the route sees it: works the same, and notes how the workflow ended. */
export const watchEngine = (engine: any, operation: Operation) =>
  new Proxy(engine, {
    get(target, name) {
      const value = Reflect.get(target, name, target)
      if (name !== "run") {
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (workflow: unknown, options: any = {}, context?: unknown) => {
        const earlier = operation.flow
        operation.flow = "failed" // until it says otherwise
        const ret = await target.run(workflow, { ...options, throwOnError: false }, context)
        const state = ret?.transaction?.getFlow?.().state
        if (state === "done") {
          operation.flow = earlier ?? "done"
        } else if (state === "reverted") {
          // an earlier workflow of the same request may have changed something
          operation.flow = earlier ? "failed" : "reverted"
        }
        if ((options?.throwOnError ?? true) && (ret?.thrownError || ret?.errors?.length)) {
          throw ret.thrownError ?? ret.errors[0].error
        }
        return ret
      }
    },
  })
