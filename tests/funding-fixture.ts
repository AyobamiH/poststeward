import { digest } from "../src/common.ts";
import { tariff } from "../src/provider-funding.ts";

// Test-only funding source. Real Worker code cannot issue allowances.
export async function fund(
  db: Pick<D1Database, "prepare">,
  workspace: string,
  principals: string[][],
) {
  for (const subject of principals) {
    for (const operation of [
      "x.identity",
      "x.create",
      "x.verify",
      "x.metrics",
    ]) {
      await db
        .prepare(
          "INSERT INTO provider_allocations VALUES(?,?,?,?,?,?,?,10000000,?,?,NULL)",
        )
        .bind(
          crypto.randomUUID(),
          "fixture",
          crypto.randomUUID(),
          workspace,
          await digest(subject),
          operation,
          tariff,
          Date.now() - 60000,
          Date.now() + 3600000,
        )
        .run();
    }
  }
}
