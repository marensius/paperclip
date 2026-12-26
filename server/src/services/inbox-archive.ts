import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt, inArray, type SQL } from "drizzle-orm";
import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import { issueInboxArchives, issues } from "@paperclipai/db";
import {
  type AgentInboxArchivedStatus,
  isUuidLike,
} from "@paperclipai/shared";
import { badRequest, forbidden, unauthorized } from "../errors.js";
import { resolvePaperclipInstanceId } from "../home-paths.js";
import { accessService } from "./access.js";
import {
  issueReadSqlCondition,
  type AuthorizationResource,
} from "./authorization.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { inboxVisibleForUserCondition } from "./issues.js";

const INBOX_ARCHIVED_CURSOR_VERSION = 1;
const INBOX_ARCHIVED_CURSOR_DOMAIN = "inbox-archived-cursor";

export type InboxArchiveTargetResolution = {
  userId: string;
  targetResolvedFrom: "explicit" | "responsible_user";
  policyMode: string | null;
};

export async function resolveInboxArchiveTarget(
  db: Db,
  actor: Request["actor"],
  input: {
    companyId: string;
    explicitUserId?: unknown;
    resource?: AuthorizationResource;
  },
): Promise<InboxArchiveTargetResolution> {
  if (actor.type === "board") {
    if (!actor.userId) {
      throw forbidden("Board user context required", {
        code: "inbox_target_user_unresolved",
      });
    }
    return {
      userId: actor.userId,
      targetResolvedFrom: "responsible_user",
      policyMode: null,
    };
  }
  if (actor.type !== "agent") throw unauthorized("Authentication required");

  const explicitUserId =
    typeof input.explicitUserId === "string"
      ? input.explicitUserId.trim() || null
      : null;
  const responsibleUserId = actor.onBehalfOfUserId?.trim() || null;
  const userId = explicitUserId ?? responsibleUserId;
  if (!userId) {
    throw forbidden("Inbox target user could not be resolved", {
      code: "inbox_target_user_unresolved",
    });
  }

  const access = accessService(db);
  const decision = await access.decide({
    actor,
    action: "inbox:manage",
    resource: input.resource ?? {
      type: "company",
      companyId: input.companyId,
    },
    scope: { userId },
  });
  if (!decision.allowed) {
    const code =
      decision.reason === "inbox_management_disabled"
        ? "inbox_management_disabled"
        : decision.reason === "inbox_agent_not_allowed" ||
            decision.reason === "deny_low_trust_boundary"
          ? "inbox_agent_not_allowed"
          : decision.reason === "inbox_target_user_unresolved"
            ? "inbox_target_user_unresolved"
            : userId !== responsibleUserId
              ? "inbox_cross_user_grant_required"
              : "inbox_agent_not_allowed";
    throw forbidden(decision.explanation, { code, reason: decision.reason });
  }

  return {
    userId,
    targetResolvedFrom: explicitUserId
      ? ("explicit" as const)
      : ("responsible_user" as const),
    policyMode: decision.inboxPolicyMode ?? "open",
  };
}

export type InboxArchivedCursorScope = {
  companyId: string;
  userId: string;
  statuses: readonly AgentInboxArchivedStatus[];
};

function inboxArchivedCursorSigningKey(companyId: string): Buffer {
  const masterSecret =
    process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim();
  if (!masterSecret) {
    throw new Error(
      "Agent JWT or Better Auth secret is required to sign archived inbox cursors",
    );
  }
  return createHmac("sha256", masterSecret)
    .update(
      `${INBOX_ARCHIVED_CURSOR_DOMAIN}:v${INBOX_ARCHIVED_CURSOR_VERSION}:${resolvePaperclipInstanceId()}:${companyId}`,
    )
    .digest();
}

function inboxArchivedCursorScopeBinding(scope: InboxArchivedCursorScope): string {
  return JSON.stringify({
    v: INBOX_ARCHIVED_CURSOR_VERSION,
    companyId: scope.companyId,
    userId: scope.userId,
    statuses: [...scope.statuses].sort(),
  });
}

function signInboxArchivedCursor(
  payloadSegment: string,
  scope: InboxArchivedCursorScope,
): string {
  return createHmac(
    "sha256",
    inboxArchivedCursorSigningKey(scope.companyId),
  )
    .update(`${payloadSegment}.${inboxArchivedCursorScopeBinding(scope)}`)
    .digest("base64url");
}

function safeCompareStrings(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  if (leftBytes.length !== rightBytes.length) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}

export function encodeInboxArchivedCursor(
  issueId: string,
  scope: InboxArchivedCursorScope,
): string {
  const payloadSegment = Buffer.from(
    JSON.stringify({
      v: INBOX_ARCHIVED_CURSOR_VERSION,
      afterId: issueId,
    }),
    "utf8",
  ).toString("base64url");
  const signature = signInboxArchivedCursor(payloadSegment, scope);
  return `${payloadSegment}.${signature}`;
}

export function decodeInboxArchivedCursor(
  cursor: string,
  scope: InboxArchivedCursorScope,
): string {
  try {
    const segments = cursor.split(".");
    if (segments.length !== 2) throw new Error("Invalid cursor encoding");
    const [payloadSegment, signature] = segments as [string, string];
    if (
      !/^[A-Za-z0-9_-]+$/.test(payloadSegment) ||
      !/^[A-Za-z0-9_-]+$/.test(signature)
    ) {
      throw new Error("Invalid cursor encoding");
    }
    const expectedSignature = signInboxArchivedCursor(payloadSegment, scope);
    if (!safeCompareStrings(signature, expectedSignature)) {
      throw new Error("Invalid cursor signature");
    }
    const parsed = JSON.parse(
      Buffer.from(payloadSegment, "base64url").toString("utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid cursor payload");
    }
    const { v, afterId } = parsed as { v?: unknown; afterId?: unknown };
    if (
      v !== INBOX_ARCHIVED_CURSOR_VERSION ||
      typeof afterId !== "string" ||
      !isUuidLike(afterId)
    ) {
      throw new Error("Invalid cursor payload");
    }
    return afterId;
  } catch {
    throw badRequest("Invalid cursor");
  }
}

export type ArchivedInboxIssueRow = {
  id: string;
  identifier: string | null;
  status: AgentInboxArchivedStatus;
  completedAt: Date | null;
  cancelledAt: Date | null;
  updatedAt: Date;
  archivedAt: Date;
  inboxVisible: boolean;
};

export async function listArchivedInboxIssues(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    actor: Request["actor"];
    statuses: readonly AgentInboxArchivedStatus[];
    limit: number;
    cursor?: string;
  },
): Promise<{ items: ArchivedInboxIssueRow[]; nextCursor: string | null }> {
  const scope: InboxArchivedCursorScope = {
    companyId: input.companyId,
    userId: input.userId,
    statuses: input.statuses,
  };
  const afterId = input.cursor
    ? decodeInboxArchivedCursor(input.cursor, scope)
    : null;
  const readCondition = await issueReadSqlCondition(db, input.actor);
  const conditions: SQL[] = [
    eq(issueInboxArchives.companyId, input.companyId),
    eq(issueInboxArchives.userId, input.userId),
    eq(issues.companyId, input.companyId),
    visibleIssueCondition(),
    readCondition,
  ];
  if (input.statuses.length === 1) {
    conditions.push(eq(issues.status, input.statuses[0]!));
  } else {
    conditions.push(inArray(issues.status, [...input.statuses]));
  }
  if (afterId) conditions.push(gt(issues.id, afterId));

  const rows = await db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      status: issues.status,
      completedAt: issues.completedAt,
      cancelledAt: issues.cancelledAt,
      updatedAt: issues.updatedAt,
      archivedAt: issueInboxArchives.archivedAt,
      inboxVisible: inboxVisibleForUserCondition(input.companyId, input.userId),
    })
    .from(issueInboxArchives)
    .innerJoin(
      issues,
      and(
        eq(issues.id, issueInboxArchives.issueId),
        eq(issues.companyId, issueInboxArchives.companyId),
      ),
    )
    .where(and(...conditions))
    .orderBy(asc(issues.id))
    .limit(input.limit + 1);

  const hasMore = rows.length > input.limit;
  const items = rows.slice(0, input.limit).map((row) => ({
    ...row,
    status: row.status as AgentInboxArchivedStatus,
  }));
  const lastItem = items[items.length - 1];
  return {
    items,
    nextCursor:
      hasMore && lastItem
        ? encodeInboxArchivedCursor(lastItem.id, scope)
        : null,
  };
}
