import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueInboxArchives,
  issueReadStates,
  issues,
  principalPermissionGrants,
  userInboxAgentPolicies,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { issueService } from "../services/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("inbox archive read route", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousAgentJwtSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;

  beforeAll(async () => {
    if (!process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim()) {
      process.env.PAPERCLIP_AGENT_JWT_SECRET = randomUUID();
    }
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-inbox-archive-read-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueReadStates);
    await db.delete(issueComments);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(userInboxAgentPolicies);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousAgentJwtSecret === undefined) {
      delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    } else {
      process.env.PAPERCLIP_AGENT_JWT_SECRET = previousAgentJwtSecret;
    }
  });

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seed(input: { lowTrust?: boolean; agentStatus?: string } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const responsibleUserId = `user-${randomUUID()}`;
    const targetUserId = `user-${randomUUID()}`;
    const otherUserId = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: `Inbox read ${companyId}`,
      issuePrefix: `IR${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(authUsers).values([
      {
        id: responsibleUserId,
        name: "Responsible",
        email: `${responsibleUserId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: targetUserId,
        name: "Target",
        email: `${targetUserId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherUserId,
        name: "Other",
        email: `${otherUserId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: responsibleUserId,
        status: "active",
        membershipRole: "operator",
      },
      {
        companyId,
        principalType: "user",
        principalId: targetUserId,
        status: "active",
        membershipRole: "operator",
      },
      {
        companyId,
        principalType: "user",
        principalId: otherUserId,
        status: "active",
        membershipRole: "operator",
      },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "InboxReader",
      role: "engineer",
      status: input.agentStatus ?? "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: input.lowTrust
        ? {
            trustPreset: LOW_TRUST_REVIEW_PRESET,
            authorizationPolicy: {
              trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId },
            },
          }
        : {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      responsibleUserId,
      contextSnapshot: {},
    });
    return {
      companyId,
      agentId,
      runId,
      responsibleUserId,
      targetUserId,
      otherUserId,
    };
  }

  function agentActor(
    seeded: Awaited<ReturnType<typeof seed>>,
    overrides: Partial<Extract<Express.Request["actor"], { type: "agent" }>> = {},
  ): Express.Request["actor"] {
    return {
      type: "agent",
      source: "agent_jwt",
      agentId: seeded.agentId,
      companyId: seeded.companyId,
      runId: seeded.runId,
      onBehalfOfUserId: seeded.responsibleUserId,
      onBehalfOfMemberships: [{
        companyId: seeded.companyId,
        membershipRole: "operator",
        status: "active",
      }],
      ...overrides,
    };
  }

  async function seedIssue(input: {
    companyId: string;
    status?: string;
    identifier?: string;
    overrides?: Partial<typeof issues.$inferInsert>;
  }) {
    const id = input.overrides?.id ?? randomUUID();
    const now = new Date("2025-01-01T00:00:00.000Z");
    await db.insert(issues).values({
      id,
      companyId: input.companyId,
      title: `Issue ${input.identifier ?? id}`,
      identifier: input.identifier ?? `IR-${id.slice(0, 8).toUpperCase()}`,
      status: input.status ?? "done",
      priority: "medium",
      completedAt: (input.status ?? "done") === "done" ? now : null,
      cancelledAt: input.status === "cancelled" ? now : null,
      createdAt: now,
      updatedAt: now,
      ...input.overrides,
    });
    return id;
  }

  async function archive(
    seeded: Awaited<ReturnType<typeof seed>>,
    issueId: string,
    archivedAt: Date,
    userId = seeded.responsibleUserId,
  ) {
    await issueService(db).archiveInbox(
      seeded.companyId,
      issueId,
      userId,
      archivedAt,
    );
  }

  it("projects only the target user's archived done/cancelled visible rows with exact fields", async () => {
    const seeded = await seed();
    const archivedAt = new Date("2025-02-03T04:05:06.789Z");
    const doneId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-1001",
      overrides: {
        id: "00000000-0000-4000-8000-000000000001",
        completedAt: new Date("2025-01-10T10:00:00.000Z"),
        updatedAt: new Date("2025-01-11T11:00:00.000Z"),
      },
    });
    const cancelledId = await seedIssue({
      companyId: seeded.companyId,
      status: "cancelled",
      identifier: "IR-1002",
      overrides: {
        id: "00000000-0000-4000-8000-000000000002",
        cancelledAt: new Date("2025-01-12T12:00:00.000Z"),
        updatedAt: new Date("2025-01-13T13:00:00.000Z"),
      },
    });
    const todoArchivedId = await seedIssue({
      companyId: seeded.companyId,
      status: "todo",
      identifier: "IR-1003",
    });
    const unarchivedId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-1004",
    });
    const hiddenArchivedId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-1005",
      overrides: { hiddenAt: new Date("2025-01-05T00:00:00.000Z") },
    });
    const harnessArchivedId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-1006",
      overrides: { harnessKind: "skill_test" },
    });
    const otherUserArchivedId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-1007",
    });
    await archive(seeded, doneId, archivedAt);
    await archive(seeded, cancelledId, archivedAt);
    await archive(seeded, todoArchivedId, archivedAt);
    await archive(seeded, hiddenArchivedId, archivedAt);
    await archive(seeded, harnessArchivedId, archivedAt);
    await archive(seeded, otherUserArchivedId, archivedAt, seeded.targetUserId);

    const response = await request(appFor(agentActor(seeded)))
      .get("/api/agents/me/inbox/archived")
      .expect(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body.nextCursor).toBeNull();
    expect(response.body.items).toEqual([
      {
        id: doneId,
        identifier: "IR-1001",
        status: "done",
        completedAt: "2025-01-10T10:00:00.000Z",
        cancelledAt: null,
        updatedAt: "2025-01-11T11:00:00.000Z",
        archivedAt: "2025-02-03T04:05:06.789Z",
        inboxVisible: false,
      },
      {
        id: cancelledId,
        identifier: "IR-1002",
        status: "cancelled",
        completedAt: null,
        cancelledAt: "2025-01-12T12:00:00.000Z",
        updatedAt: "2025-01-13T13:00:00.000Z",
        archivedAt: "2025-02-03T04:05:06.789Z",
        inboxVisible: false,
      },
    ]);
    expect(response.body.items.map((item: { id: string }) => item.id)).not.toContain(unarchivedId);
    expect(response.body.items.map((item: { id: string }) => item.id)).not.toContain(otherUserArchivedId);
  });

  it("returns resurfaced rows with their exact stored archivedAt and marks inboxVisible", async () => {
    const seeded = await seed();
    const originalArchivedAt = new Date("2025-03-04T05:06:07.008Z");
    const resurfacedId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-2001",
      overrides: {
        id: "00000000-0000-4000-8000-000000000011",
        completedAt: new Date("2025-02-01T00:00:00.000Z"),
        updatedAt: new Date("2025-02-01T00:00:00.000Z"),
      },
    });
    const hiddenId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-2002",
      overrides: {
        id: "00000000-0000-4000-8000-000000000012",
        completedAt: new Date("2025-02-01T00:00:00.000Z"),
        updatedAt: new Date("2025-02-01T00:00:00.000Z"),
      },
    });
    await archive(seeded, resurfacedId, originalArchivedAt);
    await archive(seeded, hiddenId, originalArchivedAt);
    await db.insert(issueComments).values({
      companyId: seeded.companyId,
      issueId: resurfacedId,
      authorUserId: seeded.otherUserId,
      body: "New human follow-up after archive",
      createdAt: new Date("2025-03-05T00:00:00.000Z"),
      updatedAt: new Date("2025-03-05T00:00:00.000Z"),
    });

    const response = await request(appFor(agentActor(seeded)))
      .get("/api/agents/me/inbox/archived")
      .expect(200);
    expect(response.body.items).toEqual([
      expect.objectContaining({
        id: resurfacedId,
        archivedAt: "2025-03-04T05:06:07.008Z",
        inboxVisible: true,
      }),
      expect.objectContaining({
        id: hiddenId,
        archivedAt: "2025-03-04T05:06:07.008Z",
        inboxVisible: false,
      }),
    ]);

    const stored = await db
      .select()
      .from(issueInboxArchives)
      .where(eq(issueInboxArchives.issueId, resurfacedId));
    expect(stored[0]!.archivedAt.toISOString()).toBe("2025-03-04T05:06:07.008Z");
  });

  it("enforces target authorization parity with archive mutations and actor-scoped company boundaries", async () => {
    const seeded = await seed();
    const targetIssueId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-3001",
    });
    const responsibleIssueId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-3002",
    });
    const archivedAt = new Date("2025-04-01T00:00:00.000Z");
    await archive(seeded, targetIssueId, archivedAt, seeded.targetUserId);
    await archive(seeded, responsibleIssueId, archivedAt, seeded.responsibleUserId);

    const actor = agentActor(seeded);
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.responsibleUserId })
      .expect(200)
      .expect(({ body }) => expect(body.items.map((item: { id: string }) => item.id)).toEqual([responsibleIssueId]));
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.targetUserId })
      .expect(403)
      .expect(({ body }) => {
        expect(body.code).toBe("inbox_cross_user_grant_required");
        expect(body.items).toBeUndefined();
      });

    await db.insert(userInboxAgentPolicies).values({
      companyId: seeded.companyId,
      userId: seeded.targetUserId,
      mode: "disabled",
    });
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.targetUserId })
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_management_disabled"));

    await db.insert(principalPermissionGrants).values({
      companyId: seeded.companyId,
      principalType: "agent",
      principalId: seeded.agentId,
      permissionKey: "inbox:manage",
      scope: { userIds: [seeded.targetUserId] },
    });
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.targetUserId })
      .expect(200)
      .expect(({ body }) => expect(body.items.map((item: { id: string }) => item.id)).toEqual([targetIssueId]));

    await db.delete(principalPermissionGrants);
    await db
      .update(userInboxAgentPolicies)
      .set({ mode: "allowlist", allowedAgentIds: [] })
      .where(eq(userInboxAgentPolicies.companyId, seeded.companyId));
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.targetUserId })
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_agent_not_allowed"));
    await db
      .update(userInboxAgentPolicies)
      .set({ allowedAgentIds: [seeded.agentId] })
      .where(eq(userInboxAgentPolicies.companyId, seeded.companyId));
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.targetUserId })
      .expect(200);

    await db
      .update(userInboxAgentPolicies)
      .set({ mode: "open", allowedAgentIds: [] })
      .where(eq(userInboxAgentPolicies.companyId, seeded.companyId));
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.targetUserId })
      .expect(200);

    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: `Other ${otherCompanyId}`,
      issuePrefix: `OT${otherCompanyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId: otherCompanyId,
      principalType: "user",
      principalId: seeded.targetUserId,
      status: "active",
      membershipRole: "operator",
    });
    await db.update(issueInboxArchives).set({ companyId: otherCompanyId }).where(eq(issueInboxArchives.issueId, targetIssueId));
    await db.update(issues).set({ companyId: otherCompanyId }).where(eq(issues.id, targetIssueId));
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: seeded.targetUserId })
      .expect(200)
      .expect(({ body }) => expect(body.items).toEqual([]));

    const unresolvedActor = agentActor(seeded, {
      onBehalfOfUserId: null,
      onBehalfOfMemberships: [],
    });
    await request(appFor(unresolvedActor))
      .get("/api/agents/me/inbox/archived")
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_target_user_unresolved"));

    const missingMemberUser = `user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: missingMemberUser,
      name: "No membership",
      email: `${missingMemberUser}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await request(appFor(actor))
      .get("/api/agents/me/inbox/archived")
      .query({ userId: missingMemberUser })
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_cross_user_grant_required"));

    const lowTrust = await seed({ lowTrust: true });
    await request(appFor(agentActor(lowTrust)))
      .get("/api/agents/me/inbox/archived")
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_agent_not_allowed"));
  });

  it("filters private issues with issueReadSqlCondition while retaining readable rows", async () => {
    const seeded = await seed();
    const privateId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-4001",
      overrides: {
        visibility: "private",
        responsibleUserId: seeded.otherUserId,
        createdByUserId: seeded.otherUserId,
      },
    });
    const readableId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-4002",
      overrides: {
        visibility: "open",
        responsibleUserId: seeded.responsibleUserId,
        createdByUserId: seeded.responsibleUserId,
      },
    });
    const archivedAt = new Date("2025-05-01T00:00:00.000Z");
    await archive(seeded, privateId, archivedAt);
    await archive(seeded, readableId, archivedAt);

    const response = await request(appFor(agentActor(seeded)))
      .get("/api/agents/me/inbox/archived")
      .expect(200);
    expect(response.body.items.map((item: { id: string }) => item.id)).toEqual([readableId]);
  });

  it("validates status, limit, cursor, and rejects companyId and extra query parameters", async () => {
    const seeded = await seed();
    const doneId = await seedIssue({ companyId: seeded.companyId, status: "done", identifier: "IR-5001" });
    const cancelledId = await seedIssue({ companyId: seeded.companyId, status: "cancelled", identifier: "IR-5002" });
    const archivedAt = new Date("2025-06-01T00:00:00.000Z");
    await archive(seeded, doneId, archivedAt);
    await archive(seeded, cancelledId, archivedAt);
    const app = appFor(agentActor(seeded));

    await request(app)
      .get("/api/agents/me/inbox/archived")
      .query({ status: "done" })
      .expect(200)
      .expect(({ body }) => expect(body.items.map((item: { id: string }) => item.id)).toEqual([doneId]));
    await request(app)
      .get("/api/agents/me/inbox/archived")
      .query({ status: "cancelled" })
      .expect(200)
      .expect(({ body }) => expect(body.items.map((item: { id: string }) => item.id)).toEqual([cancelledId]));
    await request(app)
      .get("/api/agents/me/inbox/archived")
      .query({ status: "done,cancelled" })
      .expect(200)
      .expect(({ body }) => expect(body.items.map((item: { id: string }) => item.id)).toEqual([doneId, cancelledId].sort()));

    for (const query of [
      { status: "" },
      { status: "todo" },
      { status: "done," },
      { status: "done,finished" },
      { status: "done,done" },
      { limit: "0" },
      { limit: "1001" },
      { limit: "abc" },
      { limit: "1.5" },
      { limit: "" },
      { userId: "" },
      { cursor: "not-a-cursor" },
      { cursor: Buffer.from(JSON.stringify({ v: 2, afterId: doneId })).toString("base64url") },
      { companyId: seeded.companyId },
      { unexpected: "1" },
    ]) {
      await request(app)
        .get("/api/agents/me/inbox/archived")
        .query(query)
        .expect(400);
    }
  });

  it("paginates deterministically by issue id with stable opaque cursors", async () => {
    const seeded = await seed();
    const archivedAt = new Date("2025-07-01T00:00:00.000Z");
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await seedIssue({
        companyId: seeded.companyId,
        status: i % 2 === 0 ? "done" : "cancelled",
        identifier: `IR-60${i}`,
      }));
    }
    for (const id of ids) await archive(seeded, id, archivedAt);
    const expectedIds = [...ids].sort();
    const app = appFor(agentActor(seeded));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const response = await request(app)
        .get("/api/agents/me/inbox/archived")
        .query({ limit: "2", ...(cursor ? { cursor } : {}) })
        .expect(200);
      pages += 1;
      seen.push(...response.body.items.map((item: { id: string }) => item.id));
      cursor = response.body.nextCursor;
      if (cursor) expect(typeof cursor).toBe("string");
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toEqual(expectedIds);
    expect(new Set(seen).size).toBe(ids.length);
    expect(cursor).toBeNull();
  });

  it("rejects tampered cursors and cursor reuse across company, target user, or status scope", async () => {
    const seeded = await seed();
    const archivedAt = new Date("2025-07-15T00:00:00.000Z");
    for (let i = 0; i < 4; i += 1) {
      const id = await seedIssue({
        companyId: seeded.companyId,
        status: i % 2 === 0 ? "done" : "cancelled",
        identifier: `IR-65${i}`,
      });
      await archive(seeded, id, archivedAt);
    }
    const app = appFor(agentActor(seeded));
    const first = await request(app)
      .get("/api/agents/me/inbox/archived")
      .query({ limit: "2" })
      .expect(200);
    const cursor = first.body.nextCursor as string;
    expect(typeof cursor).toBe("string");
    const [payloadSegment, signature] = cursor.split(".") as [string, string];
    const payload = JSON.parse(
      Buffer.from(payloadSegment, "base64url").toString("utf8"),
    ) as { v: number; afterId: string };
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...payload, afterId: randomUUID() }),
      "utf8",
    ).toString("base64url");
    const tamperedSignature = `${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`;

    for (const badCursor of [
      `${tamperedPayload}.${signature}`,
      `${payloadSegment}.${tamperedSignature}`,
      `${payloadSegment}.${signature}.extra`,
    ]) {
      await request(app)
        .get("/api/agents/me/inbox/archived")
        .query({ limit: "2", cursor: badCursor })
        .expect(400)
        .expect(({ body }) => expect(body.message ?? body.error).toBeTruthy());
    }

    await request(app)
      .get("/api/agents/me/inbox/archived")
      .query({ limit: "2", cursor, status: "done" })
      .expect(400);

    await db.insert(userInboxAgentPolicies).values({
      companyId: seeded.companyId,
      userId: seeded.targetUserId,
      mode: "open",
      allowedAgentIds: [],
    });
    const targetArchivedId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-6599",
    });
    await archive(seeded, targetArchivedId, archivedAt, seeded.targetUserId);
    await request(app)
      .get("/api/agents/me/inbox/archived")
      .query({ limit: "2", cursor, userId: seeded.targetUserId })
      .expect(400);

    const otherSeeded = await seed();
    const otherArchivedId = await seedIssue({
      companyId: otherSeeded.companyId,
      status: "done",
      identifier: "IR-6598",
    });
    await archive(otherSeeded, otherArchivedId, archivedAt);
    await request(appFor(agentActor(otherSeeded)))
      .get("/api/agents/me/inbox/archived")
      .query({ limit: "2", cursor })
      .expect(400);
  });

  it("authenticates agent-only requests and has no read side effects", async () => {
    const seeded = await seed();
    const issueId = await seedIssue({
      companyId: seeded.companyId,
      status: "done",
      identifier: "IR-7001",
    });
    const archivedAt = new Date("2025-08-01T00:00:00.000Z");
    await archive(seeded, issueId, archivedAt);
    await db.insert(issueReadStates).values({
      companyId: seeded.companyId,
      issueId,
      userId: seeded.responsibleUserId,
      lastReadAt: new Date("2025-07-01T00:00:00.000Z"),
    });

    for (const actor of [
      { type: "none", source: "none" },
      {
        type: "board",
        source: "session",
        userId: seeded.responsibleUserId,
        companyIds: [seeded.companyId],
        memberships: [{ companyId: seeded.companyId, membershipRole: "operator", status: "active" }],
        isInstanceAdmin: false,
      },
      agentActor(seeded, { companyId: undefined }),
      agentActor(seeded, { agentId: undefined }),
    ] as Express.Request["actor"][]) {
      await request(appFor(actor))
        .get("/api/agents/me/inbox/archived")
        .expect(401);
    }

    const before = {
      archives: await db.select().from(issueInboxArchives),
      activity: await db.select().from(activityLog),
      comments: await db.select().from(issueComments),
      readStates: await db.select().from(issueReadStates),
      issue: (await db.select().from(issues).where(eq(issues.id, issueId)))[0],
    };
    const app = appFor(agentActor(seeded));
    await request(app).get("/api/agents/me/inbox/archived").expect(200);
    await request(app)
      .get("/api/agents/me/inbox/archived")
      .query({ status: "done", limit: "1" })
      .expect(200);
    const after = {
      archives: await db.select().from(issueInboxArchives),
      activity: await db.select().from(activityLog),
      comments: await db.select().from(issueComments),
      readStates: await db.select().from(issueReadStates),
      issue: (await db.select().from(issues).where(eq(issues.id, issueId)))[0],
    };
    expect(after).toEqual(before);
    expect(after.archives[0]!.archivedAt.toISOString()).toBe(archivedAt.toISOString());
  });
});
