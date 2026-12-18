import { afterAll, describe, expect, it } from "vitest";
import type postgres from "postgres";
import { testSql } from "../helpers/sql";
import { createCaseRepository } from "@/modules/casework/infrastructure/case-repository";
import { createClientRepository } from "@/modules/crm/infrastructure/client-repository";
import { createEngagementRepository } from "@/modules/crm/infrastructure/engagement-repository";
import { isCaseworkError } from "@/modules/casework/domain/errors";
import type { ActorContext } from "@/lib/db/client";

/**
 * The bridge between casework and the primaddc.com case register (migrations
 * 0063, 0064, and the website's own 0023).
 *
 * Everything runs inside a transaction that is always rolled back, so the
 * shared production database is never written to.
 *
 * What is worth proving here rather than anywhere else is the part that spans
 * two applications and can therefore be broken by either of them:
 *
 *   that an investigation appears on the website register at all, with the
 *   fields the CEO dashboard reports on, and keeps up when its stage,
 *   assignment or classification changes;
 *
 *   that a case classified above CONFIDENTIAL crosses WITHOUT its title and
 *   client, because the whole classification model rests on that and nothing
 *   else in either codebase enforces it;
 *
 *   that the register cannot edit a mirrored case, which is what stops the two
 *   systems from quietly disagreeing;
 *
 *   and that adopting a website case merges the two rows rather than leaving
 *   the register with two entries for one investigation, which is the failure
 *   this bridge is most likely to have.
 */

const hasDb = Boolean(process.env.SUPABASE_DB_URL);
const suite = describe.skipIf(!hasDb);

const sql = hasDb ? testSql(undefined, "pddc-iims-bridge-test") : null;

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

/**
 * A user who exists in BOTH directories.
 *
 * public.cases.assigned_to is a foreign key into public.profiles, so a lead
 * investigator who exists only in iam cannot be published. The website creates
 * the profile row in real life; here the fixture does.
 */
async function seedSharedUser(tx: postgres.TransactionSql): Promise<string> {
  const [{ id }] = await tx<{ id: string }[]>`
    select extensions.gen_random_uuid() as id
  `;
  const email = `pddc-bridge-${id}@example.invalid`;
  await tx`
    insert into auth.users
      (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
    values (${id}::uuid, '00000000-0000-0000-0000-000000000000', 'authenticated',
            'authenticated', ${email}, 'fixture', now(), now())
  `;
  // The website creates the profile from auth.users by trigger, so this
  // names the fixture rather than inserting it.
  await tx`
    insert into public.profiles (id, email, full_name, role)
    values (${id}::uuid, ${email}, 'Bridge Fixture', 'staff')
    on conflict (id) do update set full_name = excluded.full_name
  `;
  await tx`
    insert into iam.users (id, clearance, status)
    values (${id}::uuid, 'STRICTLY_RESTRICTED', 'active')
  `;
  await tx`
    insert into iam.user_roles (user_id, role_id)
    select ${id}::uuid, r.id from iam.roles r where r.key = 'operations_manager'
  `;
  return id;
}

function actorFor(userId: string): ActorContext {
  return {
    userId,
    clearance: "STRICTLY_RESTRICTED",
    requestId: crypto.randomUUID(),
    aal: "aal2",
    ip: "203.0.113.10",
    userAgent: "vitest",
  };
}

async function seedCaseSubject(
  tx: postgres.TransactionSql,
  actor: ActorContext,
  name: string,
) {
  const clients = createClientRepository(actor, tx);
  const engagements = createEngagementRepository(actor, tx);

  const client = await clients.create({
    organisationName: name,
    clientType: "corporate",
    riskRating: "medium",
    status: "active",
    classification: "CONFIDENTIAL",
  });
  const engagement = await engagements.create({
    clientId: client.id,
    title: `${name} instruction`,
    engagementType: "fraud_investigation",
    classification: "CONFIDENTIAL",
  });
  await engagements.setStatus({
    id: engagement.id,
    status: "pending_approval",
    reason: "ready",
  });
  const approved = await engagements.setStatus({
    id: engagement.id,
    status: "approved",
    reason: "approved for the test",
    approve: true,
  });
  return { client, engagement: approved };
}

interface RegisterRow {
  id: string;
  case_number: string;
  title: string;
  client_name: string;
  case_type: string;
  status: string;
  priority: string;
  assigned_to: string | null;
  opened_on: string;
  due_on: string | null;
  completed_on: string | null;
  source: string;
  iims_case_id: string | null;
  iims_case_ref: string | null;
  iims_stage: string | null;
  iims_classification: string | null;
  iims_detail_withheld: boolean;
  synced_at: string | null;
}

async function registerRowFor(
  tx: postgres.TransactionSql,
  caseId: string,
): Promise<RegisterRow | undefined> {
  const rows = await tx<RegisterRow[]>`
    select * from public.cases where iims_case_id = ${caseId}::uuid
  `;
  return rows[0];
}

/** A case opened on the website, as the website's own form would write it. */
async function seedWebsiteCase(
  tx: postgres.TransactionSql,
  options: { assignedTo?: string | null; title?: string } = {},
): Promise<string> {
  const rows = await tx<{ id: string }[]>`
    insert into public.cases
      (case_number, title, client_name, case_type, status, priority,
       assigned_to, opened_on, due_on, summary)
    values (
      ${`PRIMA-CS-9999-${Math.floor(Math.random() * 9000) + 1000}`},
      ${options.title ?? "Typed on the website"},
      'Website Client Ltd', 'Investigations, Fraud & Risk', 'assigned', 'high',
      ${options.assignedTo ?? null}::uuid, current_date, current_date + 14,
      'Taken down over the phone.'
    )
    returning id
  `;
  return rows[0].id;
}

/* ---------------------------------------------------- IIMS -> the website */

suite("an investigation reaches the website register", () => {
  it("publishes the fields the register reports on", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge Publish Ltd");
      const cases = createCaseRepository(actor, tx);

      const opened = await cases.create({
        title: "A published investigation",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "urgent",
        classification: "CONFIDENTIAL",
        targetCompletionAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      });

      const row = await registerRowFor(tx, opened.id);
      expect(row).toBeDefined();
      expect(row!.source).toBe("iims");
      expect(row!.case_number).toBe(opened.caseId);
      expect(row!.iims_case_ref).toBe(opened.caseId);
      expect(row!.title).toBe("A published investigation");
      expect(row!.client_name).toBe("Bridge Publish Ltd");
      expect(row!.case_type).toBe("Fraud Investigation");
      // The register has three priorities; urgent reads as its highest.
      expect(row!.priority).toBe("high");
      // Nobody is on it yet, so it is assigned rather than ongoing.
      expect(row!.status).toBe("assigned");
      expect(row!.iims_stage).toBe("New");
      expect(row!.iims_detail_withheld).toBe(false);
      expect(row!.due_on).not.toBeNull();
      expect(row!.completed_on).toBeNull();
      expect(row!.synced_at).not.toBeNull();
    });
  });

  it("follows the lead investigator on and off the case", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge Assign Ltd");
      const cases = createCaseRepository(actor, tx);

      const opened = await cases.create({
        title: "An assigned investigation",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "medium",
        classification: "CONFIDENTIAL",
      });

      const assignment = await cases.assign({
        caseId: opened.id,
        userId,
        role: "lead_investigator",
        reason: "fixture",
      });

      let row = await registerRowFor(tx, opened.id);
      expect(row!.assigned_to).toBe(userId);
      expect(row!.status).toBe("ongoing");

      await cases.unassign(assignment.id, "fixture removal");

      row = await registerRowFor(tx, opened.id);
      expect(row!.assigned_to).toBeNull();
      expect(row!.status).toBe("assigned");
    });
  });

  it("withholds the subject of a case classified above Confidential", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge Secret Ltd");
      const cases = createCaseRepository(actor, tx);

      const opened = await cases.create({
        title: "Who is leaking the board papers",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "high",
        classification: "RESTRICTED",
      });

      const row = await registerRowFor(tx, opened.id);
      expect(row!.iims_detail_withheld).toBe(true);
      expect(row!.title).toBe(`Restricted case ${opened.caseId}`);
      expect(row!.client_name).toBe("Restricted");
      // What a dashboard needs still crosses: it exists, and where it is up to.
      expect(row!.iims_case_ref).toBe(opened.caseId);
      expect(row!.iims_stage).toBe("New");
      expect(row!.iims_classification).toBe("RESTRICTED");
    });
  });

  it("completes the register entry when the case reaches a terminal stage", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge Close Ltd");
      const cases = createCaseRepository(actor, tx);

      const opened = await cases.create({
        title: "A finished investigation",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "low",
        classification: "CONFIDENTIAL",
      });

      // Straight to the terminal stage: this is testing the projection, not
      // the lifecycle rules, which casework-repository.test.ts covers.
      await tx`
        update casework.cases
           set stage_id = (
                 select s.id from config.workflow_stages s
                 where s.definition_id = ${opened.definitionId}::uuid
                   and s.is_terminal
                 order by s.position limit 1
               ),
               actual_completion_at = now()
         where id = ${opened.id}::uuid
      `;

      const row = await registerRowFor(tx, opened.id);
      expect(row!.status).toBe("completed");
      expect(row!.completed_on).not.toBeNull();
    });
  });

  it("withdraws the register entry when the case is removed", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge Remove Ltd");
      const cases = createCaseRepository(actor, tx);

      const opened = await cases.create({
        title: "A withdrawn investigation",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "medium",
        classification: "CONFIDENTIAL",
      });
      expect(await registerRowFor(tx, opened.id)).toBeDefined();

      await cases.softDelete(opened.id, "opened against the wrong engagement");
      expect(await registerRowFor(tx, opened.id)).toBeUndefined();

      await cases.restore(opened.id, "restored for the test");
      expect(await registerRowFor(tx, opened.id)).toBeDefined();
    });
  });

  it("refuses an edit to a mirrored case from the website's side", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge ReadOnly Ltd");
      const cases = createCaseRepository(actor, tx);

      const opened = await cases.create({
        title: "Not editable over there",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "medium",
        classification: "CONFIDENTIAL",
      });

      await tx`savepoint attempt`;
      let refusal: string | null = null;
      try {
        await tx`
          update public.cases set title = 'edited by hand'
          where iims_case_id = ${opened.id}::uuid
        `;
      } catch (error) {
        refusal = (error as { message?: string }).message ?? "";
      }
      await tx`rollback to savepoint attempt`;

      expect(refusal).not.toBeNull();
      expect(refusal).toContain("PDDC IIMS");

      await tx`savepoint attempt2`;
      let deletion: string | null = null;
      try {
        await tx`delete from public.cases where iims_case_id = ${opened.id}::uuid`;
      } catch (error) {
        deletion = (error as { message?: string }).message ?? "";
      }
      await tx`rollback to savepoint attempt2`;

      expect(deletion).not.toBeNull();
    });
  });
});

/* ---------------------------------------------------- the website -> IIMS */

suite("cases opened on the website", () => {
  it("appear in the inbox with their assignee resolved", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const websiteCaseId = await seedWebsiteCase(tx, {
        assignedTo: userId,
        title: "Bridge inbox probe",
      });
      const cases = createCaseRepository(actor, tx);

      const inbox = await cases.websiteRegister({ websiteCaseId });
      expect(inbox.rows).toHaveLength(1);
      const entry = inbox.rows[0];
      expect(entry.websiteCaseId).toBe(websiteCaseId);
      expect(entry.title).toBe("Bridge inbox probe");
      expect(entry.clientName).toBe("Website Client Ltd");
      expect(entry.assignedToId).toBe(userId);
      expect(entry.assigneeName).toBe("Bridge Fixture");
      expect(entry.adoptedCaseId).toBeNull();
    });
  });

  it("never lists an investigation that is merely mirrored", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge NotInbox Ltd");
      const cases = createCaseRepository(actor, tx);

      const opened = await cases.create({
        title: "Mirrored, not waiting",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "medium",
        classification: "CONFIDENTIAL",
      });

      const row = await registerRowFor(tx, opened.id);
      const inbox = await cases.websiteRegister({
        onlyUnadopted: false,
        websiteCaseId: row!.id,
      });
      expect(inbox.rows).toHaveLength(0);
    });
  });

  it("become one investigation and one register row when adopted", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge Adopt Ltd");
      const cases = createCaseRepository(actor, tx);

      const websiteCaseId = await seedWebsiteCase(tx, { title: "Adopt me" });
      const [{ case_number: originalNumber }] = await tx<{ case_number: string }[]>`
        select case_number from public.cases where id = ${websiteCaseId}::uuid
      `;

      const adopted = await cases.create({
        title: "Adopt me",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "high",
        classification: "CONFIDENTIAL",
        websiteCaseId,
      });

      // Exactly one register row, and it is the one the website already had.
      const rows = await tx<RegisterRow[]>`
        select * from public.cases where iims_case_id = ${adopted.id}::uuid
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(websiteCaseId);
      expect(rows[0].source).toBe("iims");
      // The number people have quoted survives; the PDDC reference joins it.
      expect(rows[0].case_number).toBe(originalNumber);
      expect(rows[0].iims_case_ref).toBe(adopted.caseId);

      expect(adopted.websiteCaseId).toBe(websiteCaseId);

      // And it has left the queue of things waiting to be adopted.
      const inbox = await cases.websiteRegister({ websiteCaseId });
      expect(inbox.rows).toHaveLength(0);
    });
  });

  it("cannot be adopted twice", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const { client, engagement } = await seedCaseSubject(tx, actor, "Bridge Twice Ltd");
      const cases = createCaseRepository(actor, tx);
      const websiteCaseId = await seedWebsiteCase(tx, { title: "Only once" });

      await cases.create({
        title: "Only once",
        clientId: client.id,
        engagementId: engagement.id,
        caseType: "fraud_investigation",
        priority: "medium",
        classification: "CONFIDENTIAL",
        websiteCaseId,
      });

      await tx`savepoint second`;
      let refusal: unknown = null;
      try {
        await cases.create({
          title: "Only once, again",
          clientId: client.id,
          engagementId: engagement.id,
          caseType: "fraud_investigation",
          priority: "medium",
          classification: "CONFIDENTIAL",
          websiteCaseId,
        });
      } catch (error) {
        refusal = error;
      }
      await tx`rollback to savepoint second`;

      expect(refusal).not.toBeNull();
      expect(isCaseworkError(refusal) && refusal.code).toBe("conflict");
    });
  });
});
