import { afterAll, describe, expect, it } from "vitest";
import type postgres from "postgres";
import { testSql } from "../helpers/sql";
import { createWorkflowRepository } from "@/modules/casework/infrastructure/workflow-repository";
import type { ActorContext } from "@/lib/db/client";

/**
 * The platform-wide switch for approval stages (migration 0065).
 *
 * Everything runs inside a transaction that is always rolled back, so the
 * shared production database is never written to.
 *
 * The rule itself is tested without a database in policies.test.ts. What is
 * worth proving here is the part only Postgres can answer: that the setting
 * defaults to ON when nothing has been seeded, that throwing the switch is
 * recorded on the audit trail rather than changed quietly, and that somebody
 * without settings:configure cannot throw it, since that last one is enforced
 * by a row-level policy and by nothing in the TypeScript.
 */

const hasDb = Boolean(process.env.SUPABASE_DB_URL);
const suite = describe.skipIf(!hasDb);

const sql = hasDb ? testSql(undefined, "pddc-iims-approvals-test") : null;

afterAll(async () => {
  await sql?.end({ timeout: 5 });
});

class Rollback extends Error {}

async function inRolledBackTx(
  body: (tx: postgres.TransactionSql) => Promise<void>,
): Promise<void> {
  try {
    await sql!.begin(async (tx) => {
      await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

async function seedUser(
  tx: postgres.TransactionSql,
  roles: string[],
): Promise<string> {
  const [{ id }] = await tx<{ id: string }[]>`
    select extensions.gen_random_uuid() as id
  `;
  await tx`
    insert into auth.users
      (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
    values (${id}::uuid, '00000000-0000-0000-0000-000000000000', 'authenticated',
            'authenticated', ${`pddc-approvals-${id}@example.invalid`}, 'fixture',
            now(), now())
  `;
  await tx`
    insert into iam.users (id, clearance, status)
    values (${id}::uuid, 'STRICTLY_RESTRICTED', 'active')
  `;
  for (const key of roles) {
    await tx`
      insert into iam.user_roles (user_id, role_id)
      select ${id}::uuid, r.id from iam.roles r where r.key = ${key}
    `;
  }
  return id;
}

function actorFor(userId: string): ActorContext {
  return {
    userId,
    clearance: "STRICTLY_RESTRICTED",
    requestId: crypto.randomUUID(),
    aal: "aal2",
    ip: "203.0.113.11",
    userAgent: "vitest",
  };
}

suite("the stage-approval switch", () => {
  it("is on by default, including when the row is missing entirely", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedUser(tx, ["operations_manager"]);
      const workflow = createWorkflowRepository(actorFor(userId), tx);

      expect(await workflow.stageApprovalsEnabled()).toBe(true);

      // Defaulting matters more than the seeded row: a deployment that has
      // not been seeded must not silently lose the control.
      await tx`delete from config.platform_settings where key = 'stage_approvals_enabled'`;
      expect(await workflow.stageApprovalsEnabled()).toBe(true);
    });
  });

  it("records who switched it off and why", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedUser(tx, ["operations_manager"]);
      const workflow = createWorkflowRepository(actorFor(userId), tx);

      await workflow.setStageApprovalsEnabled(
        false,
        "Operations Manager on leave until the 30th.",
      );
      expect(await workflow.stageApprovalsEnabled()).toBe(false);

      const [row] = await tx<{ updated_by: string }[]>`
        select updated_by from config.platform_settings
        where key = 'stage_approvals_enabled'
      `;
      expect(row.updated_by).toBe(userId);

      const [audited] = await tx<{ n: string; reason: string | null }[]>`
        select count(*) as n, max(reason) as reason
        from audit.audit_log
        where action = 'settings.stage_approvals_changed'
          and record_id = 'stage_approvals_enabled'
          and actor_user_id = ${userId}::uuid
      `;
      expect(Number(audited.n)).toBe(1);
      expect(audited.reason).toContain("on leave");
    });
  });

  it("switches back on, and says so on the trail", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedUser(tx, ["operations_manager"]);
      const workflow = createWorkflowRepository(actorFor(userId), tx);

      await workflow.setStageApprovalsEnabled(false, "cover arrangement");
      await workflow.setStageApprovalsEnabled(true, "Operations Manager back.");

      expect(await workflow.stageApprovalsEnabled()).toBe(true);

      const [audited] = await tx<{ n: string }[]>`
        select count(*) as n from audit.audit_log
        where action = 'settings.stage_approvals_changed'
          and actor_user_id = ${userId}::uuid
      `;
      expect(Number(audited.n)).toBe(2);
    });
  });

  // Who may THROW the switch is enforced by the row-level policy on
  // config.platform_settings, and this file connects as `postgres`, which
  // bypasses row-level security. Asserting it here would prove nothing, so it
  // is asserted in app-role-containment.test.ts, which connects as iims_app.

  it("marks the stages PRD 4.2 expects to hold a case", async () => {
    await inRolledBackTx(async (tx) => {
      const rows = await tx<{ key: string }[]>`
        select s.key
        from config.workflow_stages s
        join config.workflow_definitions d on d.id = s.definition_id
        where d.is_default and s.requires_approval
        order by s.position
      `;
      // Not an exhaustive list: an administrator may change it, which is the
      // point of a configurable lifecycle. Pending Approval is the one the
      // PRD names explicitly, so its absence would mean the seed is wrong.
      expect(rows.map((r) => r.key)).toContain("pending_approval");
    });
  });
});
