import { MikroOrmBase } from "@medusajs/framework/utils"
import { canTrack, during, TooLate, type Operation } from "../tracking"

/** A cart module whose database answers with whatever `execute` returns. */
const scope = (execute: (sql: string) => unknown) => {
  const repository = Object.create(MikroOrmBase.prototype)
  repository.getFreshManager = () => ({ execute: async (sql: string) => execute(sql) })
  return { resolve: () => ({ baseRepository_: repository }) }
}

describe("watching what a request does to its cart", () => {
  it("asks again when the database didn't answer the first time, and says so", async () => {
    const said: string[] = []
    const down = scope(() => {
      throw new Error("Connection terminated")
    })
    expect(await canTrack(down, (m) => said.push(m))).toBe(false)
    expect(said).toEqual([expect.stringContaining("will try again: Connection terminated")])

    ;(MikroOrmBase.prototype as any).transaction = async function (task: any) {
      return task(this.manager)
    }
    expect(await canTrack(scope(() => [{ here: true }]), (m) => said.push(m))).toBe(true)
    expect(said).toHaveLength(1)
  })

  it("writes changes down while the request runs, refuses them once it was given up, and leaves later work alone", async () => {
    let quantity = 1
    let alive = [{}]
    const sql: string[] = []
    const manager = {
      flush: async () => {},
      execute: async (q: string, args: unknown[]) => {
        sql.push(q.trim().split(" ")[0] + (args.length === 3 ? ` ${args[2]}` : ""))
        return q.includes("retry_record") && q.includes("for key share") ? alive : [{ id: "cali_1", quantity, mine: true }]
      },
    }
    const base = Object.assign(Object.create(MikroOrmBase.prototype), { manager, manager_: { getMetadata: () => ({ find: () => ({}) }) } })
    const add = () => base.transaction(async () => ++quantity)
    const operation: Operation = { id: "op", claim: "c", cartId: "cart_1" }

    await during(operation, add)
    expect(sql).toContain(`insert [{"line_item_id":"cali_1","from":1,"to":2}]`)

    alive = [] // somebody asked, and the attempt was declared over
    await expect(during(operation, add)).rejects.toBeInstanceOf(TooLate)
    expect(quantity).toBe(2)

    operation.over = true // answered: a subscriber it started still works on the cart
    sql.length = 0
    await during(operation, add)
    expect(quantity).toBe(3)
    expect(sql).toEqual([])
  })
})
