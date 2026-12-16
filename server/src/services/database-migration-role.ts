import { inspectDatabaseRole, type DatabaseRoleAttributes } from "@paperclipai/db";

export type MigrationConnectionDecision = {
  migrationUrl: string;
  runtimeRole: DatabaseRoleAttributes;
  migrationRole: DatabaseRoleAttributes;
};

/**
 * B4: keep DDL/migrations on a dedicated migration-owner connection while the
 * application runtime connects as non-superuser paperclip_app. Legacy
 * deployments whose runtime URL still uses a superuser/createrole role keep the
 * old behavior; a non-migration runtime role must provide
 * DATABASE_MIGRATION_URL instead of attempting DDL at startup.
 */
export async function resolveMigrationConnectionString(config: {
  databaseUrl?: string;
  databaseMigrationUrl?: string;
}): Promise<MigrationConnectionDecision | null> {
  const runtimeUrl = config.databaseUrl?.trim();
  if (!runtimeUrl) return null;
  const migrationUrl = config.databaseMigrationUrl?.trim();
  const runtimeRole = await inspectDatabaseRole(runtimeUrl);
  if (migrationUrl) {
    const migrationRole = await inspectDatabaseRole(migrationUrl);
    if (!migrationRole.rolsuper && !migrationRole.rolcreaterole && !migrationRole.canCreatePublic) {
      throw new Error(
        `DATABASE_MIGRATION_URL role "${migrationRole.roleName}" lacks DDL capability ` +
          "(superuser/createrole/public CREATE required to apply migrations).",
      );
    }
    return { migrationUrl, runtimeRole, migrationRole };
  }
  if (!runtimeRole.rolsuper && !runtimeRole.rolcreaterole) {
    throw new Error(
      `DATABASE_MIGRATION_URL is required because DATABASE_URL connects as non-migration role ` +
        `"${runtimeRole.roleName}" (rolsuper=false, rolcreaterole=false). ` +
        "Apply migrations with the migration-owner connection or configure DATABASE_MIGRATION_URL.",
    );
  }
  return { migrationUrl: runtimeUrl, runtimeRole, migrationRole: runtimeRole };
}
