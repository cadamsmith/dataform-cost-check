import { describe, expect, it } from "vitest";
import {
  BYTES_PER_TIB,
  DEFAULT_CONFIG,
  FakeDryRunner,
  JIT_REASON,
  PARTITION_JUMP_MIN_BYTES,
  PARTITION_JUMP_RATIO,
  buildReport,
  diffModels,
  estimateChange,
  estimateChanges,
  limitCannotApply,
  mergeSql,
  monthlyCost,
  partitionFilterCause,
  preOpsTempTableIn,
  preOpsVariableIn,
  readsNewTarget,
  withViewReaders,
} from "../src/index.ts";
import type { Config, DryRunner, Estimate, Model, Report } from "../src/index.ts";
import { model } from "./helpers.ts";

const config: Config = { ...DEFAULT_CONFIG, limitMonthly: 100 };

describe("estimateChange", () => {
  it("prices a modified table from both dry runs", async () => {
    const base = model({ name: "t", query: "old" });
    const head = model({ name: "t", query: "new" });
    const runner = new FakeDryRunner([
      ["old", { bytes: 0 }],
      ["new", { bytes: BYTES_PER_TIB }],
    ]);
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      config,
    );
    expect(e).toMatchObject({
      status: "estimated",
      baseBytes: 0,
      headBytes: BYTES_PER_TIB,
      monthlyDelta: 187.5,
    });
  });

  it("does not dry-run the missing side of added and removed models", async () => {
    const m = model({ name: "t", query: "q" });
    const runner = new FakeDryRunner([["q", { bytes: BYTES_PER_TIB }]]);
    const added = await estimateChange(
      { kind: "added", target: m.target, head: m },
      runner,
      config,
    );
    const removed = await estimateChange(
      { kind: "removed", target: m.target, base: m },
      runner,
      config,
    );
    expect(added).toMatchObject({ baseBytes: 0, monthlyDelta: 187.5 });
    expect(removed).toMatchObject({ headBytes: 0, monthlyDelta: -187.5 });
    expect(runner.calls).toHaveLength(2);
  });

  it("uses the incremental query for incremental models", async () => {
    const m = model({ name: "inc", type: "incremental", query: "full", incrementalQuery: "incr" });
    const runner = new FakeDryRunner([
      ["incr", { bytes: 10 }],
      ["full", { bytes: 5000 }],
    ]);
    const e = await estimateChange({ kind: "added", target: m.target, head: m }, runner, config);
    expect(runner.calls).toEqual([
      { sql: "incr", location: "US" },
      { sql: "full", location: "US" },
    ]);
    expect(e).toMatchObject({ status: "estimated", headBytes: 10, fullRefreshBytes: 5000 });
  });

  it("keeps the estimate when only the full-refresh dry run fails", async () => {
    const m = model({ name: "inc", type: "incremental", query: "full", incrementalQuery: "incr" });
    const runner = new FakeDryRunner([["incr", { bytes: 10 }]]);
    const e = await estimateChange({ kind: "added", target: m.target, head: m }, runner, config);
    expect(e).toMatchObject({ status: "estimated", headBytes: 10 });
    expect(e).not.toHaveProperty("fullRefreshBytes");
  });

  it("passes no location to the runner when the model has none", async () => {
    const { location: _location, ...m } = model({ name: "anywhere" });
    const runner = new FakeDryRunner([[m.query, { bytes: 10 }]]);
    await estimateChange({ kind: "added", target: m.target, head: m }, runner, config);
    expect(runner.calls).toEqual([{ sql: m.query, location: undefined }]);
  });

  it("skips views without calling BigQuery", async () => {
    const m = model({ name: "v", type: "view" });
    const runner = new FakeDryRunner();
    const e = await estimateChange({ kind: "added", target: m.target, head: m }, runner, config);
    expect(e.status).toBe("skipped");
    expect(runner.calls).toEqual([]);
  });

  it("counts a table turned into a view as a saving", async () => {
    const base = model({ name: "t", query: "q" });
    const head = model({ name: "t", type: "view", query: "q" });
    const runner = new FakeDryRunner([["q", { bytes: BYTES_PER_TIB }]]);
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      config,
    );
    expect(e).toMatchObject({ status: "estimated", headBytes: 0, monthlyDelta: -187.5 });
    expect(runner.calls).toHaveLength(1);
  });

  it("counts a view turned into a table from zero", async () => {
    const base = model({ name: "t", type: "view", query: "q" });
    const head = model({ name: "t", query: "q" });
    const runner = new FakeDryRunner([["q", { bytes: BYTES_PER_TIB }]]);
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      config,
    );
    expect(e).toMatchObject({ status: "estimated", baseBytes: 0, monthlyDelta: 187.5 });
  });

  it("reports a failed dry run plainly instead of guessing", async () => {
    const m = model({ name: "t" });
    const runner = new FakeDryRunner([], {
      error: "Not found: Table proj:analytics.upstream",
      errorKind: "not-found",
    });
    const e = await estimateChange({ kind: "added", target: m.target, head: m }, runner, config);
    expect(e).toMatchObject({
      status: "unestimable",
      reason:
        "Dry run at head failed: a table or dataset it reads was not found. BigQuery's message is in the job log.",
      errorKind: "not-found",
      detail: "Not found: Table proj:analytics.upstream",
    });
  });
});

describe("buildReport", () => {
  const est = (monthlyDelta: number): Estimate => ({
    status: "estimated",
    target: "t",
    name: "t",
    kind: "modified",
    type: "table",
    baseBytes: 0,
    headBytes: 0,
    runsPerDay: 1,
    pricePerTib: 6.25,
    monthlyDelta,
  });
  const skipped: Estimate = {
    status: "skipped",
    target: "v",
    name: "v",
    kind: "added",
    type: "view",
    reason: "r",
  };

  it("sums only estimated models", () => {
    expect(buildReport([est(60), est(-10), skipped], config).totalMonthlyDelta).toBe(50);
  });

  it("flags totals over the limit", () => {
    expect(buildReport([est(60), est(50)], config).overLimit).toBe(true);
    expect(buildReport([est(60)], config).overLimit).toBe(false);
  });
});

describe("estimateChanges", () => {
  it("returns an empty, passing report when nothing changed", async () => {
    const report = await estimateChanges([], new FakeDryRunner(), config);
    expect(report).toMatchObject({ estimates: [], totalMonthlyDelta: 0, overLimit: false });
  });
});

describe("partitionFilterCause", () => {
  const GiB = 2 ** 30;
  const T = "proj.raw.events";
  const side = (bytes: number, tables: string[] = [T]) => ({ bytes, partitionedTables: tables });

  it("flags a large jump on a partitioned table both sides read", () => {
    expect(partitionFilterCause(side(0.1 * GiB), side(5 * GiB))).toEqual({
      kind: "partition-filter-removed",
      table: T,
    });
  });

  it("needs at least PARTITION_JUMP_RATIO times the bytes", () => {
    const base = 0.5 * GiB;
    expect(partitionFilterCause(side(base), side(base * PARTITION_JUMP_RATIO))).toBeDefined();
    expect(partitionFilterCause(side(base), side(base * PARTITION_JUMP_RATIO - 1))).toBeUndefined();
  });

  it("needs at least PARTITION_JUMP_MIN_BYTES more per run", () => {
    const base = 1024;
    expect(partitionFilterCause(side(base), side(base + PARTITION_JUMP_MIN_BYTES))).toBeDefined();
    expect(
      partitionFilterCause(side(base), side(base + PARTITION_JUMP_MIN_BYTES - 1)),
    ).toBeUndefined();
  });

  it("needs the same partitioned table on both sides", () => {
    expect(partitionFilterCause(side(0.1 * GiB, []), side(5 * GiB))).toBeUndefined();
    expect(
      partitionFilterCause(side(0.1 * GiB), side(5 * GiB, ["proj.raw.other"])),
    ).toBeUndefined();
    expect(partitionFilterCause({ bytes: 0.1 * GiB }, { bytes: 5 * GiB })).toBeUndefined();
  });

  it("flags a filter that pruned every partition (a base of 0 bytes)", () => {
    expect(partitionFilterCause(side(0), side(PARTITION_JUMP_MIN_BYTES))).toEqual({
      kind: "partition-filter-removed",
      table: T,
    });
    expect(partitionFilterCause(side(0), side(PARTITION_JUMP_MIN_BYTES - 1))).toBeUndefined();
    expect(partitionFilterCause(side(0, []), side(5 * GiB))).toBeUndefined();
  });

  it("never flags a side that does not exist", () => {
    expect(partitionFilterCause({ bytes: 0 }, side(5 * GiB))).toBeUndefined();
  });

  it("is set on the estimate by estimateChange", async () => {
    const base = model({ name: "t", query: "old" });
    const head = model({ name: "t", query: "new" });
    const runner = new FakeDryRunner([
      ["old", side(0.1 * GiB)],
      ["new", side(5 * GiB)],
    ]);
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      config,
    );
    expect(e).toMatchObject({ likelyCause: { kind: "partition-filter-removed", table: T } });
  });
});

describe("new upstream tables", () => {
  const upstream = model({ name: "new_source", target: "proj.analytics.new_source" });
  const reader = model({
    name: "reader",
    query: "SELECT * FROM `proj.analytics.new_source`",
  });
  const runner = new FakeDryRunner([[upstream.query, { bytes: 1024 }]], {
    error: "Not found: Table proj:analytics.new_source was not found in location US",
    errorKind: "not-found",
  });

  it("reports a model reading a table the same PR adds plainly", async () => {
    const report = await estimateChanges(
      [
        { kind: "added", target: upstream.target, head: upstream },
        { kind: "added", target: reader.target, head: reader },
      ],
      runner,
      config,
    );
    expect(report.estimates.find((e) => e.name === "reader")).toMatchObject({
      status: "unestimable",
      newUpstream: "proj.analytics.new_source",
      reason:
        "Reads `proj.analytics.new_source`, which this pull request creates, so it can only be estimated once that table exists.",
    });
    expect(report.estimates.find((e) => e.name === "new_source")).toMatchObject({
      status: "estimated",
    });
  });

  it("reports the failure kind when the query reads no new table", async () => {
    const e = await estimateChange(
      { kind: "added", target: reader.target, head: reader },
      runner,
      config,
      new Set(["proj.analytics.other"]),
    );
    expect(e).toMatchObject({
      status: "unestimable",
      reason:
        "Dry run at head failed: a table or dataset it reads was not found. BigQuery's message is in the job log.",
      detail: "Not found: Table proj:analytics.new_source was not found in location US",
    });
    expect(e).not.toHaveProperty("newUpstream");
  });

  it("matches only quoted, whole targets and never the model's own", () => {
    const targets = new Set(["p.d.t", "p.d.self"]);
    expect(readsNewTarget("SELECT * FROM `p.d.t`", "p.d.x", targets)).toBe("p.d.t");
    expect(readsNewTarget("SELECT * FROM `p.d.t_old`", "p.d.x", targets)).toBeUndefined();
    expect(readsNewTarget("SELECT * FROM `p.d.self`", "p.d.self", targets)).toBeUndefined();
  });
});

describe("region pricing", () => {
  it("prices a model at its location's price", async () => {
    const base = model({ name: "t", query: "old", location: "asia-northeast1" });
    const head = model({ name: "t", query: "new", location: "asia-northeast1" });
    const runner = new FakeDryRunner([
      ["old", { bytes: 0 }],
      ["new", { bytes: BYTES_PER_TIB }],
    ]);
    const e = await estimateChange({ kind: "modified", target: base.target, base, head }, runner, {
      ...config,
      pricePerTibByLocation: { "asia-northeast1": 10 },
    });
    expect(e).toMatchObject({ monthlyDelta: 300 });
  });
});

describe("limitCannotApply", () => {
  const priced = (pricePerTib: number): Estimate => ({
    status: "estimated",
    target: "t",
    name: "t",
    kind: "modified",
    type: "table",
    baseBytes: 0,
    headBytes: 1024,
    runsPerDay: 1,
    pricePerTib,
    monthlyDelta: 0,
  });
  const at = (estimates: Estimate[], limitMonthly: number | null) =>
    buildReport(estimates, { ...config, limitMonthly });

  it("is true only when a limit is set and every estimated model is priced at 0", () => {
    expect(limitCannotApply(at([priced(0)], 100))).toBe(true);
    expect(limitCannotApply(at([priced(0), priced(6.25)], 100))).toBe(false);
    expect(limitCannotApply(at([priced(0)], null))).toBe(false);
    expect(limitCannotApply(at([], 100))).toBe(false);
  });

  it("carries the model's price on the estimate", async () => {
    const m = model({ name: "t", query: "q", location: "EU" });
    const e = await estimateChange(
      { kind: "added", target: m.target, head: m },
      new FakeDryRunner([["q", { bytes: BYTES_PER_TIB }]]),
      { ...config, pricePerTibByLocation: { eu: 0 } },
    );
    expect(e).toMatchObject({ status: "estimated", pricePerTib: 0, monthlyDelta: 0 });
  });
});

describe("assertions", () => {
  it("estimates an assertion like a table: it scans its inputs on every run", async () => {
    const a = model({ name: "orders_unique", type: "assertion", query: "aq" });
    const e = await estimateChange(
      { kind: "added", target: a.target, head: a },
      new FakeDryRunner([["aq", { bytes: BYTES_PER_TIB }]]),
      config,
    );
    expect(e).toMatchObject({ status: "estimated", type: "assertion", headBytes: BYTES_PER_TIB });
  });
});

describe("pre_operations variables", () => {
  const preOps = ["DECLARE checkpoint DATE DEFAULT (SELECT MAX(day) FROM `p.d.t`);"];

  it("finds a declared variable the query uses, as a whole word", () => {
    expect(preOpsVariableIn("SELECT * FROM t WHERE day > checkpoint", preOps)).toBe("checkpoint");
    expect(preOpsVariableIn("SELECT checkpoints FROM t", preOps)).toBeUndefined();
    expect(preOpsVariableIn("SELECT a FROM t WHERE b > y", ["declare x, y INT64;"])).toBe("y");
    expect(preOpsVariableIn("SELECT 1", [])).toBeUndefined();
  });

  it("reports the model as not estimated without dry-running it", async () => {
    const m = model({
      name: "inc",
      type: "incremental",
      query: "SELECT * FROM src WHERE day > checkpoint",
      incrementalQuery: "SELECT * FROM src WHERE day > checkpoint",
      preOps,
      incrementalPreOps: preOps,
    });
    const runner = new FakeDryRunner([]);
    const e = await estimateChange({ kind: "added", target: m.target, head: m }, runner, config);
    expect(e).toMatchObject({
      status: "unestimable",
      preOpsVariable: "checkpoint",
      reason:
        "Filters on `checkpoint`, a variable set in pre_operations, which a dry run cannot size.",
    });
    expect(runner.calls).toEqual([]);
  });

  it("still estimates a model whose pre-operations the query does not use", async () => {
    const m = model({ name: "t", query: "q", preOps: ["DECLARE unused INT64;"] });
    const e = await estimateChange(
      { kind: "added", target: m.target, head: m },
      new FakeDryRunner([["q", { bytes: 10 }]]),
      config,
    );
    expect(e).toMatchObject({ status: "estimated", headBytes: 10 });
  });
});

describe("new incremental models", () => {
  const target = "proj.analytics.events_daily";
  const inc = model({
    name: "events_daily",
    target,
    type: "incremental",
    query: "SELECT * FROM src",
    incrementalQuery: `SELECT * FROM src WHERE ts > (SELECT MAX(ts) FROM \`${target}\`)`,
  });
  const runner = new FakeDryRunner([["SELECT * FROM src", { bytes: 3 * 1024 ** 3 }]], {
    error: `Not found: Table ${target}`,
    errorKind: "not-found",
  });

  it("reports the first full refresh instead of a dry-run error", async () => {
    const e = await estimateChange({ kind: "added", target, head: inc }, runner, config);
    expect(e).toMatchObject({
      status: "unestimable",
      newUpstream: target,
      reason:
        "New incremental model: its incremental query reads its own table, which this pull request creates, so the monthly estimate waits until it exists. Its first run, a full refresh, would scan up to 3.00 GiB.",
    });
  });
});

describe("unique-key incremental models", () => {
  const key = { uniqueKey: ["id"] };
  const table = { columns: ["id", "v"], bytes: 1000 };
  const merging = (iq: string, merge: Model["merge"] = key) =>
    model({ name: "m", type: "incremental", query: "q", incrementalQuery: iq, merge });
  const mergeOf = (m: Model) =>
    mergeSql(m.target, table.columns, m.incrementalQuery ?? "", ["id"], {
      updatePartitionFilter: m.merge?.updatePartitionFilter,
      incrementalPredicates: m.merge?.incrementalPredicates,
    });

  it("sizes from the query alone when the table cannot be looked up", async () => {
    const m = merging("iq");
    const e = await estimateChange(
      { kind: "added", target: m.target, head: m },
      new FakeDryRunner([
        ["iq", { bytes: 1 }],
        ["q", { bytes: 2 }],
      ]),
      config,
    );
    expect(e).toMatchObject({
      status: "estimated",
      headBytes: 1,
      merge: { partitionFiltered: false, readsOwnTable: false, sizing: { by: "query" } },
    });
  });

  it("notes when the incremental query reads the model's own table", async () => {
    const base = merging("x", { ...key, updatePartitionFilter: "d > '2026-01-01'" });
    const iq = `SELECT * FROM src WHERE d > (SELECT MAX(d) FROM \`${base.target}\`)`;
    const withSelf = { ...base, incrementalQuery: iq };
    const e = await estimateChange(
      { kind: "modified", target: base.target, base: withSelf, head: withSelf },
      new FakeDryRunner([
        [iq, { bytes: 1 }],
        ["q", { bytes: 2 }],
      ]),
      config,
    );
    expect(e).toMatchObject({ merge: { partitionFiltered: true, readsOwnTable: true } });
  });

  it("uses a dry run of the MERGE on both sides when it succeeds", async () => {
    const base = merging("old");
    const head = merging("new");
    const e = await estimateChange(
      { kind: "modified", target: head.target, base, head },
      new FakeDryRunner(
        [
          ["old", { bytes: 10 }],
          ["new", { bytes: 20 }],
          [mergeOf(base), { bytes: 1010 }],
          [mergeOf(head), { bytes: BYTES_PER_TIB }],
          ["q", { bytes: 2 }],
        ],
        undefined,
        [[head.target, table]],
      ),
      config,
    );
    expect(e).toMatchObject({
      status: "estimated",
      baseBytes: 1010,
      headBytes: BYTES_PER_TIB,
      merge: { sizing: { by: "merge" } },
    });
    if (e.status !== "estimated") throw new Error("not estimated");
    expect(e.monthlyDelta).toBeCloseTo(
      monthlyCost(BYTES_PER_TIB, e.pricePerTib, 1) - monthlyCost(1010, e.pricePerTib, 1),
    );
  });

  it("passes the update filter and incremental predicates into the MERGE", async () => {
    const head = merging("new", {
      ...key,
      updatePartitionFilter: "d > '2026-01-01'",
      incrementalPredicates: ["DATAFORM_DEST.v > 0"],
    });
    const runner = new FakeDryRunner(
      [
        ["new", { bytes: 20 }],
        [mergeOf(head), { bytes: 30 }],
        ["q", { bytes: 2 }],
      ],
      undefined,
      [[head.target, table]],
    );
    const e = await estimateChange({ kind: "added", target: head.target, head }, runner, config);
    expect(e).toMatchObject({ headBytes: 30, merge: { sizing: { by: "merge" } } });
    expect(runner.calls.map((c) => c.sql)).toContain(mergeOf(head));
    expect(mergeOf(head)).toContain("and DATAFORM_DEST.d > '2026-01-01'");
    expect(mergeOf(head)).toContain("and (DATAFORM_DEST.v > 0)");
  });

  it("gives a range up to the whole table when the MERGE dry run is denied", async () => {
    const base = merging("old");
    const head = merging("new");
    const e = await estimateChange(
      { kind: "modified", target: head.target, base, head },
      new FakeDryRunner(
        [
          ["old", { bytes: 10 }],
          ["new", { bytes: 20 }],
          ["q", { bytes: 2 }],
        ],
        { error: "Permission bigquery.tables.updateData denied", errorKind: "permission-denied" },
        [[head.target, table]],
      ),
      config,
    );
    expect(e).toMatchObject({
      status: "estimated",
      baseBytes: 10,
      headBytes: 20,
      merge: {
        sizing: {
          by: "range",
          fromBytes: 20,
          toBytes: 1020,
          errorKind: "permission-denied",
          detail: "Permission bigquery.tables.updateData denied",
        },
      },
    });
  });

  it("flags an insert-overwrite incremental as a lower bound", async () => {
    const m = model({
      name: "m",
      type: "incremental",
      query: "q",
      incrementalQuery: "iq",
      insertOverwrite: true,
    });
    const e = await estimateChange(
      { kind: "added", target: m.target, head: m },
      new FakeDryRunner([
        ["iq", { bytes: 1 }],
        ["q", { bytes: 2 }],
      ]),
      config,
    );
    expect(e).toMatchObject({ status: "estimated", headBytes: 1, insertOverwrite: true });
    expect(e).not.toHaveProperty("merge");
  });

  it("sizes the base MERGE when the pull request drops the unique key", async () => {
    const base = merging("iq");
    const head = model({ name: "m", type: "incremental", query: "q", incrementalQuery: "iq" });
    const e = await estimateChange(
      { kind: "modified", target: head.target, base, head },
      new FakeDryRunner(
        [
          ["iq", { bytes: 20 }],
          [mergeOf(base), { bytes: 1020 }],
          ["q", { bytes: 2 }],
        ],
        undefined,
        [[head.target, table]],
      ),
      config,
    );
    expect(e).toMatchObject({
      baseBytes: 1020,
      headBytes: 20,
      merge: { baseOnly: true, sizing: { by: "merge" } },
    });
  });
});

describe("built-in list prices in the report", () => {
  it("records the list prices used, by location, with their date", async () => {
    const m = model({ name: "eu", query: "q", location: "europe-west2" });
    const report = await estimateChanges(
      [{ kind: "added", target: m.target, head: m }],
      new FakeDryRunner([["q", { bytes: BYTES_PER_TIB }]]),
      { ...config, builtInRegionPrices: true },
    );
    expect(report.listPrices).toEqual({
      asOf: "2026-11-20",
      byLocation: { "europe-west2": 7.8125 },
    });
    expect(report.estimates[0]).toMatchObject({ pricePerTib: 7.8125, location: "europe-west2" });
  });
});

describe("runs per day that change", () => {
  const cfg: Config = { ...DEFAULT_CONFIG, runsPerDay: { hourly: 24 } };
  const runner = new FakeDryRunner([
    ["old", { bytes: BYTES_PER_TIB }],
    ["new", { bytes: BYTES_PER_TIB }],
  ]);

  it("prices each side at its own runs per day", async () => {
    const base = model({ name: "t", query: "old", tags: ["daily"] });
    const head = model({ name: "t", query: "new", tags: ["hourly"] });
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      cfg,
    );
    expect(e).toMatchObject({
      status: "estimated",
      runsPerDay: 24,
      baseRunsPerDay: 1,
      monthlyDelta: 6.25 * 23 * 30,
    });
  });

  it("estimates a retagged model whose SQL is unchanged", async () => {
    const base = model({ name: "t", query: "old", tags: ["daily"] });
    const head = { ...base, tags: ["hourly"] };
    const report = await estimateChanges(diffModels([base], [head], cfg), runner, cfg);
    expect(report.totalMonthlyDelta).toBe(6.25 * 23 * 30);
  });

  it("leaves baseRunsPerDay out when it did not change", async () => {
    const base = model({ name: "t", query: "old" });
    const head = model({ name: "t", query: "new" });
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      cfg,
    );
    expect(e).not.toHaveProperty("baseRunsPerDay");
  });
});

describe("buildReport totals", () => {
  const priced = (monthlyDelta: number): Estimate => ({
    status: "estimated",
    target: "p.d.t",
    name: "t",
    kind: "modified",
    type: "table",
    baseBytes: 0,
    headBytes: 0,
    runsPerDay: 1,
    pricePerTib: 6.25,
    monthlyDelta,
  });

  it("treats float noise from changes that cancel out as no change, so a 0 limit passes", () => {
    const r = buildReport([priced(0.1), priced(0.2), priced(-0.3)], { ...config, limitMonthly: 0 });
    expect(r.totalMonthlyDelta).toBe(0);
    expect(r.overLimit).toBe(false);
  });
});

describe("a table the same PR adds, read through a view", () => {
  const T = "proj.analytics.new_source";
  // Like BigQuery: a query fails when it names a table or view that does not exist yet.
  const missing = ["new_source", "v1", "v2"].map((n) => `\`proj.analytics.${n}\``);
  const runner: DryRunner = {
    estimate: (sql) =>
      Promise.resolve(
        missing.some((m) => sql.includes(m))
          ? { error: "Not found: Table proj:analytics.new_source", errorKind: "not-found" }
          : { bytes: 1024 },
      ),
  };
  const run = (base: Model[], head: Model[]) =>
    estimateChanges(withViewReaders(diffModels(base, head), base, head), runner, config);
  const reader = (report: Report) => report.estimates.find((e) => e.name === "reader");

  const source = model({ name: "new_source" });
  const oldReader = model({ name: "reader", query: "SELECT * FROM `proj.raw.orders`" });

  it("names the table when a changed model reads it through a new view", async () => {
    const view = model({ name: "v", type: "view", query: `SELECT * FROM \`${T}\`` });
    const newReader = model({ name: "reader", query: "SELECT * FROM `proj.analytics.v`" });
    const report = await run([oldReader], [source, view, newReader]);
    expect(reader(report)).toMatchObject({ status: "unestimable", newUpstream: T });
  });

  it("names the table when an unchanged model reads it through a changed view", async () => {
    const oldView = model({ name: "v", type: "view", query: "SELECT * FROM `proj.raw.orders`" });
    const newView = model({ name: "v", type: "view", query: `SELECT * FROM \`${T}\`` });
    const r = model({ name: "reader", query: "SELECT * FROM `proj.analytics.v`" });
    const report = await run([oldView, r], [source, newView, r]);
    expect(reader(report)).toMatchObject({ status: "unestimable", newUpstream: T });
  });

  it("names the table when the path runs through two new views, in either order", async () => {
    const v1 = model({ name: "v1", type: "view", query: `SELECT * FROM \`${T}\`` });
    const v2 = model({ name: "v2", type: "view", query: "SELECT * FROM `proj.analytics.v1`" });
    const newReader = model({ name: "reader", query: "SELECT * FROM `proj.analytics.v2`" });
    for (const head of [
      [source, v1, v2, newReader],
      [source, v2, v1, newReader],
    ]) {
      const report = await run([oldReader], head);
      expect(reader(report)).toMatchObject({ status: "unestimable" });
      expect(reader(report)).toMatchObject({ newUpstream: T });
    }
  });
});

describe("preOpsTempTableIn", () => {
  it("finds a temp table that pre_operations create and the query reads", () => {
    const preOps = ["CREATE TEMP TABLE active_scope AS SELECT 1 AS customer_id"];
    expect(preOpsTempTableIn("SELECT * FROM o JOIN active_scope USING (customer_id)", preOps)).toBe(
      "active_scope",
    );
    expect(preOpsTempTableIn("SELECT * FROM `active_scope`", preOps)).toBe("active_scope");
  });

  it("knows the other spellings of CREATE TEMP TABLE", () => {
    for (const create of [
      "create temporary table active_scope as select 1",
      "CREATE OR REPLACE TEMP TABLE `active_scope` AS SELECT 1",
      "CREATE TEMP TABLE IF NOT EXISTS active_scope (id INT64)",
    ]) {
      expect(preOpsTempTableIn("SELECT * FROM active_scope", [create])).toBe("active_scope");
    }
  });

  it("ignores real tables, longer names, and queries that do not read it", () => {
    const preOps = ["CREATE TEMP TABLE active_scope AS SELECT 1"];
    expect(preOpsTempTableIn("SELECT * FROM `p.d.active_scope`", preOps)).toBeUndefined();
    expect(preOpsTempTableIn("SELECT active_scope_id FROM t", preOps)).toBeUndefined();
    expect(preOpsTempTableIn("SELECT 1", preOps)).toBeUndefined();
    expect(
      preOpsTempTableIn("SELECT * FROM t", ["CREATE TABLE `p.d.x` AS SELECT 1"]),
    ).toBeUndefined();
  });

  it("reports the model as not estimated, naming the table, without a dry run", async () => {
    const preOps = ["CREATE TEMP TABLE active_scope AS SELECT 1 AS customer_id"];
    const base = model({ name: "t", query: "SELECT 1 FROM active_scope", preOps });
    const head = model({ name: "t", query: "SELECT 2 FROM active_scope", preOps });
    const runner = new FakeDryRunner();
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      config,
    );
    expect(e).toMatchObject({
      status: "unestimable",
      preOpsTempTable: "active_scope",
      reason:
        "Reads `active_scope`, a temp table created in pre_operations, which a dry run of the query alone cannot see.",
    });
    expect(runner.calls).toEqual([]);
  });
});

describe("full refresh estimate", () => {
  const TIB = BYTES_PER_TIB;
  const inc = (name: string, full: string, incr: string) =>
    model({ name, type: "incremental", query: full, incrementalQuery: incr });
  const runner = new FakeDryRunner([
    ["full-old", { bytes: 2 * TIB }],
    ["full-new", { bytes: 3 * TIB }],
    ["incr-old", { bytes: 1 }],
    ["incr-new", { bytes: 2 }],
    ["table-old", { bytes: TIB }],
    ["table-new", { bytes: 4 * TIB }],
  ]);

  it("dry-runs both sides' full-refresh queries and prices one rebuild", async () => {
    const base = inc("i", "full-old", "incr-old");
    const head = inc("i", "full-new", "incr-new");
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      config,
    );
    expect(e).toMatchObject({
      status: "estimated",
      involvesIncremental: true,
      fullRefresh: { baseBytes: 2 * TIB, headBytes: 3 * TIB, baseUsd: 12.5, headUsd: 18.75 },
    });
  });

  it("totals tables and incrementals together, outside the monthly figure and the limit", async () => {
    const i = { base: inc("i", "full-old", "incr-old"), head: inc("i", "full-new", "incr-new") };
    const t = {
      base: model({ name: "t", query: "table-old" }),
      head: model({ name: "t", query: "table-new" }),
    };
    const report = await estimateChanges(
      [
        { kind: "modified", target: i.base.target, ...i },
        { kind: "modified", target: t.base.target, ...t },
      ],
      runner,
      { ...config, limitMonthly: 1000 },
    );
    expect(report.fullRefresh).toEqual({ baseUsd: 12.5 + 6.25, headUsd: 18.75 + 25, leftOut: 0 });
    expect(report.totalMonthlyDelta).toBeCloseTo(3 * 6.25 * 30);
    expect(report.overLimit).toBe(false);
  });

  it("leaves it out for tables alone, where it would repeat the per-run figures", async () => {
    const base = model({ name: "t", query: "table-old" });
    const head = model({ name: "t", query: "table-new" });
    const report = await estimateChanges(
      [{ kind: "modified", target: base.target, base, head }],
      runner,
      config,
    );
    expect(report).not.toHaveProperty("fullRefresh");
  });

  it("counts an incremental whose full refresh could not be sized", async () => {
    const base = inc("i", "full-missing", "incr-old");
    const head = inc("i", "full-new", "incr-new");
    const other = {
      base: inc("j", "full-old", "incr-old"),
      head: inc("j", "full-new", "incr-new"),
    };
    const report = await estimateChanges(
      [
        { kind: "modified", target: base.target, base, head },
        { kind: "modified", target: other.base.target, ...other },
      ],
      runner,
      config,
    );
    expect(report.estimates[0]).toMatchObject({ status: "estimated" });
    expect(report.estimates[0]).not.toHaveProperty("fullRefresh");
    expect(report.fullRefresh).toEqual({ baseUsd: 12.5, headUsd: 18.75, leftOut: 1 });
  });

  it("counts a new incremental's first run", async () => {
    const head = model({
      name: "fresh",
      type: "incremental",
      query: "full-new",
      incrementalQuery: "SELECT * FROM `proj.analytics.fresh`",
    });
    const report = await estimateChanges(
      [{ kind: "added", target: head.target, head }],
      runner,
      config,
    );
    expect(report.estimates[0]).toMatchObject({
      status: "unestimable",
      fullRefresh: { baseBytes: 0, headBytes: 3 * TIB, headUsd: 18.75 },
    });
    expect(report.fullRefresh).toEqual({ baseUsd: 0, headUsd: 18.75, leftOut: 0 });
  });
});

describe("full refresh estimate, nothing sized", () => {
  it("still reports the incremental it could not size", async () => {
    const base = model({ name: "i", type: "incremental", query: "gone", incrementalQuery: "a" });
    const head = { ...base, incrementalQuery: "b" };
    const runner = new FakeDryRunner([
      ["a", { bytes: 1 }],
      ["b", { bytes: 2 }],
    ]);
    const report = await estimateChanges(
      [{ kind: "modified", target: base.target, base, head }],
      runner,
      config,
    );
    expect(report.fullRefresh).toEqual({ baseUsd: 0, headUsd: 0, leftOut: 1 });
  });
});

describe("full refresh estimate, pre_operations", () => {
  const TIB = BYTES_PER_TIB;
  it("sizes a checkpoint incremental's full refresh, though its steady state is not estimated", async () => {
    const preOps = ["DECLARE checkpoint DATE DEFAULT (SELECT MAX(d) FROM t)"];
    const side = (full: string) =>
      model({
        name: "i",
        type: "incremental",
        query: full,
        incrementalQuery: "SELECT * FROM s WHERE d > checkpoint",
        incrementalPreOps: preOps,
      });
    const base = side("full-old");
    const head = side("full-new");
    const runner = new FakeDryRunner([
      ["full-old", { bytes: TIB }],
      ["full-new", { bytes: 2 * TIB }],
    ]);
    const report = await estimateChanges(
      [{ kind: "modified", target: base.target, base, head }],
      runner,
      config,
    );
    expect(report.estimates[0]).toMatchObject({
      status: "unestimable",
      preOpsVariable: "checkpoint",
    });
    expect(report.fullRefresh).toEqual({ baseUsd: 6.25, headUsd: 12.5, leftOut: 0 });
  });

  it("counts a model that reads a temp table as left out of the rebuild", async () => {
    const temp = model({
      name: "scoped",
      query: "SELECT * FROM o JOIN scope USING (id)",
      preOps: ["CREATE TEMP TABLE scope AS SELECT 1 AS id"],
    });
    const inc = {
      base: model({ name: "i", type: "incremental", query: "full-old", incrementalQuery: "a" }),
      head: model({ name: "i", type: "incremental", query: "full-new", incrementalQuery: "b" }),
    };
    const runner = new FakeDryRunner([
      ["full-old", { bytes: TIB }],
      ["full-new", { bytes: TIB }],
      ["a", { bytes: 1 }],
      ["b", { bytes: 1 }],
    ]);
    const report = await estimateChanges(
      [
        { kind: "modified", target: inc.base.target, ...inc },
        {
          kind: "modified",
          target: temp.target,
          base: temp,
          head: { ...temp, query: `${temp.query} -- x` },
        },
      ],
      runner,
      config,
    );
    expect(report.fullRefresh).toEqual({ baseUsd: 6.25, headUsd: 6.25, leftOut: 1 });
  });
});

describe("just-in-time actions", () => {
  const TIB = BYTES_PER_TIB;
  const jit = (name: string, type: Model["type"] = "table") =>
    model({ name, type, query: "", jitCode: "async (c) => ({ query: 'x' })" });

  it("reports a JIT table as not estimated, without a dry run", async () => {
    const head = jit("j");
    const runner = new FakeDryRunner();
    const e = await estimateChange({ kind: "added", target: head.target, head }, runner, config);
    expect(e).toMatchObject({ status: "unestimable", jit: true, reason: JIT_REASON });
    expect(e).not.toHaveProperty("errorKind");
    expect(runner.calls).toEqual([]);
  });

  it("does not show a table becoming JIT as a saving", async () => {
    const base = model({ name: "j", query: "table-old" });
    const head = { ...jit("j"), target: base.target };
    const runner = new FakeDryRunner([["table-old", { bytes: TIB }]]);
    const e = await estimateChange(
      { kind: "modified", target: base.target, base, head },
      runner,
      config,
    );
    expect(e).toMatchObject({ status: "unestimable", jit: true });
    expect(runner.calls).toEqual([]);
  });

  it("skips a JIT view like any view", async () => {
    const head = jit("v", "view");
    const e = await estimateChange(
      { kind: "added", target: head.target, head },
      new FakeDryRunner(),
      config,
    );
    expect(e).toMatchObject({ status: "skipped" });
  });

  it("counts a JIT incremental's rebuild as left out of the full refresh line", async () => {
    const base = model({
      name: "i",
      type: "incremental",
      query: "full-old",
      incrementalQuery: "incr-old",
    });
    const head = { ...base, query: "full-new", incrementalQuery: "incr-new" };
    const runner = new FakeDryRunner([
      ["full-old", { bytes: 2 * TIB }],
      ["full-new", { bytes: 3 * TIB }],
      ["incr-old", { bytes: 1 }],
      ["incr-new", { bytes: 2 }],
    ]);
    const j = jit("ji", "incremental");
    const report = await estimateChanges(
      [
        { kind: "modified", target: base.target, base, head },
        { kind: "added", target: j.target, head: j },
      ],
      runner,
      config,
    );
    expect(report.estimates.find((e) => e.name === "ji")).toMatchObject({
      status: "unestimable",
      involvesIncremental: true,
    });
    expect(report.fullRefresh).toMatchObject({ baseUsd: 12.5, headUsd: 18.75, leftOut: 1 });
  });
});
