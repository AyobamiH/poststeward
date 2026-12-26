import test from "node:test";
import assert from "node:assert/strict";
import { runtime } from "./runtime-fixture.ts";
import {
  currentSponsor,
  sponsorMeter,
  checkSponsoredSchedule,
} from "../src/sponsored.ts";
import { environment, owner } from "./helpers.ts";

test("sponsored capacity is atomic, isolated, revocable and cannot fund a paid period", async (t) => {
  const { mf, db } = await runtime();
  t.after(() => mf.dispose());
  const env = { ...environment, ADVANCED_ENABLED: "true", IDENTITY: db };
  const start = Date.now() - 2000;
  await db
    .prepare("INSERT INTO grants VALUES(?,?,?,?,?,NULL)")
    .bind("agent", owner.workspace, "producer", "[]", start + 700000000)
    .run();
  await db
    .prepare(
      "INSERT INTO sponsored_autonomy(workspace,project,producer,account,identity,binding,repository,starts,ends) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      owner.workspace,
      "project",
      "agent",
      "account",
      "123",
      1,
      "example/product",
      start,
      start + 604800000,
    )
    .run();
  const s = await currentSponsor(env, owner.workspace);
  assert.ok(s);
  assert.equal(await currentSponsor(env, "other"), null);
  await checkSponsoredSchedule(env, s, Date.now(), ["account"]);
  await assert.rejects(checkSponsoredSchedule(env, s, s.ends, ["account"]));
  await assert.rejects(checkSponsoredSchedule(env, s, Date.now(), ["other"]));
  await assert.rejects(sponsorMeter(env, { ...s, binding: 2 }, "provider"));
  const race = () =>
    Promise.allSettled(
      Array.from({ length: 5 }, () => sponsorMeter(env, s, "deliveries")),
    );
  assert.equal(
    (await race()).filter((r) => r.status === "fulfilled").length,
    2,
  );
  // Move the previous day's marker only. Never seed the cumulative count.
  for (let day = 2; day <= 7; day++) {
    await db.prepare("UPDATE sponsored_autonomy SET last_day=last_day-1").run();
    await checkSponsoredSchedule(env, s, Date.now(), ["account"]);
    assert.equal((await race()).filter((r) => r.status === "fulfilled").length, 2);
    assert.deepEqual(
      await db.prepare("SELECT deliveries,day_used FROM sponsored_autonomy").first(),
      { deliveries: day * 2, day_used: 2 },
    );
  }
  await db.prepare("UPDATE sponsored_autonomy SET last_day=last_day-1").run();
  assert.equal((await race()).filter((r) => r.status === "fulfilled").length, 0);
  await assert.rejects(checkSponsoredSchedule(env, s, Date.now(), ["account"]));
  await db.prepare("UPDATE grants SET revoked_at=?").bind(Date.now()).run();
  assert.equal(await currentSponsor(env, owner.workspace), null);
  await assert.rejects(sponsorMeter(env, s, "source"));
  assert.equal(
    await db.prepare("SELECT count(*) AS n FROM service_periods").first("n"),
    0,
  );
});
