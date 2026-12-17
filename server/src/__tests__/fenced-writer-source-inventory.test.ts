import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const serverSrc = resolve(import.meta.dirname, "..");
const inventoryPath = resolve(import.meta.dirname, "fenced-writer-inventory.json");

const symbolToTable: Record<string, string> = {
  heartbeatRuns: "heartbeat_runs",
  agentWakeupRequests: "agent_wakeup_requests",
  agentTaskSessions: "agent_task_sessions",
  agentRuntimeState: "agent_runtime_state",
};
const protectedTableSql = "heartbeat_runs|agent_wakeup_requests|agent_task_sessions|agent_runtime_state";
const drizzleWriteRe = new RegExp(
  `\\.(insert|update|delete)\\(\\s*(${Object.keys(symbolToTable).join("|")})\\s*\\)`,
  "g",
);
const rawWriteRe = new RegExp(
  `\\b(insert\\s+into|update|delete\\s+from)\\s+(?:public\\.)?(${protectedTableSql})\\b`,
  "gi",
);

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...productionFiles(full));
      continue;
    }
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
    out.push(full);
  }
  return out;
}

function scanInventory() {
  const found: Record<string, { class: string; ops: string[] }> = {};
  for (const file of productionFiles(serverSrc)) {
    const source = readFileSync(file, "utf8");
    const ops = new Set<string>();
    for (const match of source.matchAll(drizzleWriteRe)) {
      ops.add(`${match[1]}:${symbolToTable[match[2]!]}`);
    }
    for (const match of source.matchAll(rawWriteRe)) {
      ops.add(`${match[1]!.split(/\s+/)[0]!.toLowerCase()}:${match[2]!.toLowerCase()}`);
    }
    if (ops.size === 0) continue;
    const key = relative(resolve(serverSrc, ".."), file);
    let cls = "wrapper_or_benign";
    if (source.includes("fenced-participant-pool") || key.endsWith("guarded-session-reset.ts")) {
      cls = "fenced";
    } else if (
      key.endsWith("services/agent-deletion.ts")
      || key.endsWith("services/agent-configuration.ts")
      || key.endsWith("services/execution-wait.ts")
      || key.endsWith("services/native-runtime/native-provider-capacity-retry.ts")
    ) {
      cls = "fenced_by_caller";
    } else if (key.endsWith("services/company-deletion.ts")) {
      cls = "guarded_refusal";
    }
    found[key] = { class: cls, ops: [...ops].sort() };
  }
  return found;
}

describe("fenced participant writer source inventory", () => {
  it("matches the reviewed per-file protected-table write inventory", () => {
    const expected = JSON.parse(readFileSync(inventoryPath, "utf8")) as Record<
      string,
      { class: string; ops: string[] }
    >;
    const actual = scanInventory();
    expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
    for (const [file, entry] of Object.entries(expected)) {
      expect(actual[file], file).toEqual(entry);
    }
  });

  it("classifies fenced files as importing the shared fenced participant pool or guarded reset", () => {
    const expected = JSON.parse(readFileSync(inventoryPath, "utf8")) as Record<
      string,
      { class: string; ops: string[] }
    >;
    for (const [file, entry] of Object.entries(expected)) {
      if (entry.class !== "fenced") continue;
      const source = readFileSync(resolve(serverSrc, "..", file), "utf8");
      expect(
        source.includes("fenced-participant-pool") || file.endsWith("guarded-session-reset.ts"),
        file,
      ).toBe(true);
    }
  });

  it("covers every named MAR-1208 inventory path with a fenced or explicitly guarded module", () => {
    const planInventory: Record<string, string[]> = {
      A1: ["src/services/heartbeat/queue.ts"],
      A2: ["src/services/heartbeat/queue.ts"],
      A3: ["src/services/heartbeat/queue.ts"],
      A4: ["src/services/heartbeat/queue.ts"],
      A5: ["src/services/heartbeat/queue.ts"],
      A6: ["src/modules/wake-queue/adapters/postgres.ts", "src/services/heartbeat/queue.ts"],
      A7: ["src/modules/wake-queue/adapters/postgres.ts"],
      A8: ["src/services/heartbeat/run-lifecycle.ts"],
      A9: ["src/services/heartbeat/retries.ts"],
      A10: ["src/services/recovery/service.ts"],
      A11: ["src/services/recovery/service.ts"],
      A12: ["src/services/native-runtime/native-safe-replacement.ts"],
      A13: ["src/services/native-runtime/native-provider-capacity-retry.ts", "src/services/native-runtime/status-decision-committer.ts"],
      A14: ["src/services/native-runtime/status-decision-committer.ts"],
      A15: ["src/services/task-retry.ts"],
      A16: ["src/services/human-directed-work.ts"],
      A17: ["src/services/execution-wait.ts"],
      S1: ["src/services/heartbeat/run-state.ts"],
      S2: ["src/services/heartbeat/run-state.ts"],
      S3: ["src/services/runner-goals.ts"],
      S4: ["src/services/runner-goals.ts"],
      S5: ["src/services/agent-configuration.ts"],
      S6: ["src/services/agent-deletion.ts"],
      S7: ["src/services/company-deletion.ts"],
      S8: ["src/services/agent-conversations.ts"],
      S9: ["src/services/native-runtime/native-harness-backup-expiration.ts"],
      Q1: ["src/services/heartbeat/queue.ts"],
      Q2: ["src/services/heartbeat/queue.ts"],
      Q3: ["src/modules/run-dispatch/adapters/postgres.ts"],
      Q4: ["src/services/recovery/service.ts", "src/modules/wake-queue/adapters/postgres.ts"],
      Q5: ["src/modules/wake-queue/adapters/postgres.ts", "src/modules/wake-queue/adapters/queued-comment-postgres.ts"],
      Q6: ["src/services/heartbeat/run-lifecycle.ts"],
      Q7: ["src/services/heartbeat/run-lifecycle.ts"],
    };
    const expected = JSON.parse(readFileSync(inventoryPath, "utf8")) as Record<
      string,
      { class: string; ops: string[] }
    >;
    for (const [id, files] of Object.entries(planInventory)) {
      for (const file of files) {
        const source = readFileSync(resolve(serverSrc, "..", file), "utf8");
        const entry = expected[file];
        expect(entry, `${id} ${file} missing from inventory`).toBeDefined();
        expect(
          entry!.class === "fenced"
            || entry!.class === "fenced_by_caller"
            || entry!.class === "guarded_refusal"
            || source.includes("fencedTransaction")
            || source.includes("runDispatcher")
            || file.endsWith("native-provider-capacity-retry.ts")
            || file.endsWith("execution-wait.ts"),
          `${id} ${file} is not covered by the fenced participant helper (${entry!.class})`,
        ).toBe(true);
      }
    }
  });

  it("keeps migration 0376 least-privilege and inventory-complete for heartbeat and fenced writes", () => {
    const migration = readFileSync(
      resolve(serverSrc, "..", "..", "packages/db/src/migrations/0376_fenced_participant_grants.sql"),
      "utf8",
    );
    expect(migration).toContain("GRANT SELECT, INSERT, UPDATE ON public.application_instances TO paperclip_app");
    expect(migration).not.toMatch(/GRANT[^;]*(SELECT|INSERT|UPDATE|DELETE)[^;]*ON ALL TABLES IN SCHEMA public TO paperclip_app/i);
    expect(migration).toContain("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM paperclip_app");
    expect(migration).toContain("'company_secrets'");
    expect(migration).toContain("'agent_api_keys'");
    expect(migration).toContain("'account'");
    expect(migration).toContain("'session'");
    expect(migration).toContain("REVOKE ALL ON public.agent_session_fence_cutovers");
    expect(migration).toContain("REVOKE UPDATE ON public.agents FROM paperclip_app");
    expect(migration).not.toMatch(/GRANT\s+ALL/i);
    expect(migration).not.toMatch(/GRANT[^;]*(INSERT|UPDATE|DELETE)[^;]*ON ALL TABLES IN SCHEMA public TO paperclip_fenced/i);
    expect(migration).not.toMatch(/GRANT\s+TRUNCATE/i);
    expect(migration).toContain("public.heartbeat_run_events");
    expect(migration).toContain("public.agent_session_goal_actions");
    expect(migration).toContain("public.native_run_finalizations");
    expect(migration).not.toContain("ALTER TABLE public.application_instances");
    expect(migration).not.toContain("CREATE TABLE");
    expect(migration).not.toContain("DROP ");
  });
});
