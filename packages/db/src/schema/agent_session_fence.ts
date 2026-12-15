import {
  boolean,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

export const agentSessionFenceCutovers = pgTable(
  "agent_session_fence_cutovers",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    state: text("state").$type<"draining" | "enforced">().notNull().default("draining"),
    cutoverMarker: timestamp("cutover_marker", { withTimezone: true }),
    enforcedAt: timestamp("enforced_at", { withTimezone: true }),
    drainSample1At: timestamp("drain_sample_1_at", { withTimezone: true }),
    drainSample2At: timestamp("drain_sample_2_at", { withTimezone: true }),
    schemaVersion: text("schema_version"),
    policyVersion: text("policy_version"),
    writerInventoryDigest: text("writer_inventory_digest"),
    queuePolicyDigest: text("queue_policy_digest"),
    lastNegativeCheckAt: timestamp("last_negative_check_at", { withTimezone: true }),
    lastNegativeCheckResult: text("last_negative_check_result"),
    enforcedBy: text("enforced_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.companyId, table.agentId],
      name: "agent_session_fence_cutovers_pk",
    }),
    stateIdx: index("agent_session_fence_cutovers_state_idx").on(table.state, table.updatedAt),
  }),
);

export const applicationInstances = pgTable(
  "application_instances",
  {
    instanceId: text("instance_id").primaryKey(),
    buildCommit: text("build_commit").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    fenceSupport: boolean("fence_support").notNull().default(false),
  },
  (table) => ({
    lastSeenIdx: index("application_instances_last_seen_idx").on(table.lastSeenAt),
  }),
);

export const agentSessionResetRequests = pgTable(
  "agent_session_reset_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    requestId: text("request_id").notNull(),
    requestHash: text("request_hash").notNull(),
    state: text("state").$type<"committed">().notNull().default("committed"),
    resultJson: jsonb("result_json").$type<Record<string, unknown>>().notNull(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    committedAt: timestamp("committed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyAgentRequestUq: uniqueIndex("agent_session_reset_requests_key_uq").on(
      table.companyId,
      table.agentId,
      table.requestId,
    ),
    committedAtIdx: index("agent_session_reset_requests_committed_at_idx").on(table.committedAt),
  }),
);

export const agentSessionResetRequestTombstones = pgTable(
  "agent_session_reset_request_tombstones",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    requestId: text("request_id").notNull(),
    requestHash: text("request_hash").notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true }).notNull(),
    tombstonedAt: timestamp("tombstoned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.companyId, table.agentId, table.requestId],
      name: "agent_session_reset_request_tombstones_pk",
    }),
    committedAtIdx: index("agent_session_reset_request_tombstones_committed_at_idx").on(table.committedAt),
  }),
);
