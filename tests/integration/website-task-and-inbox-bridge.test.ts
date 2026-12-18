import { afterAll, describe, expect, it } from "vitest";
import type postgres from "postgres";
import { testSql } from "../helpers/sql";
import { createCaseRepository } from "@/modules/casework/infrastructure/case-repository";
import { createTaskRepository } from "@/modules/casework/infrastructure/task-repository";
import { createClientRepository } from "@/modules/crm/infrastructure/client-repository";
import { createEngagementRepository } from "@/modules/crm/infrastructure/engagement-repository";
import { createIntakeRepository } from "@/modules/crm/infrastructure/intake-repository";
import { isCrmError } from "@/modules/crm/domain/errors";
import type { ActorContext } from "@/lib/db/client";

/**
 * The second span of the bridge to primaddc.com: tasks, the enquiry inbox and
 * the notification bell (migrations 0066, 0067, 0068, and the website's 0024).
 *
 * Everything runs inside a transaction that is always rolled back, so the
 * shared production database is never written to.
 *
 * What is worth proving here rather than anywhere else is the part that spans
 * two applications and can therefore be broken by either of them:
 *
 *   that a task appears on the website register and keeps up with its status,
 *   its assignee and its due date;
 *
 *   that a task on a case classified above CONFIDENTIAL crosses WITHOUT its
 *   title, because the classification model rests on that and nothing else in
 *   either codebase enforces it;
 *
 *   that removing a task, or the case under it, takes it off the register, so
 *   the website never reports work that is no longer being done;
 *
 *   that a contact form submission can be taken up exactly once, which is what
 *   stops two officers working the same message;
 *
 *   and that a notification crosses with its subject line and nothing else,
 *   and that reading it on the website is never undone by a republish.
 */

const hasDb = Boolean(process.env.SUPABASE_DB_URL);
const suite = describe.skipIf(!hasDb);

const sql = hasDb ? testSql(undefined, "pddc-iims-bridge2-test") : null;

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
 * public.case_tasks.assigned_to is a foreign key into public.profiles, so an
 * assignee who exists only in iam cannot be published. The website creates the
 * profile row from auth.users by trigger in real life; here the fixture does.
 */
async function seedSharedUser(tx: postgres.TransactionSql): Promise<string> {
  const [{ id }] = await tx<{ id: string }[]>`
    select extensions.gen_random_uuid() as id
  `;
  const email = `pddc-bridge2-${id}@example.invalid`;
  await tx`
    insert into auth.users
      (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
    values (${id}::uuid, '00000000-0000-0000-0000-000000000000', 'authenticated',
            'authenticated', ${email}, 'fixture', now(), now())
  `;
  await tx`
    insert into public.profiles (id, email, full_name, role)
    values (${id}::uuid, ${email}, 'Bridge Fixture Two', 'staff')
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

/** A live case with an approved engagement under it, ready to carry tasks. */
async function seedLiveCase(
  tx: postgres.TransactionSql,
  actor: ActorContext,
  name: string,
  classification: "CONFIDENTIAL" | "RESTRICTED" = "CONFIDENTIAL",
) {
  const clients = createClientRepository(actor, tx);
  const engagements = createEngagementRepository(actor, tx);
  const cases = createCaseRepository(actor, tx);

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
  await engagements.setStatus({
    id: engagement.id,
    status: "approved",
    reason: "approved for the test",
    approve: true,
  });

  const record = await cases.create({
    clientId: client.id,
    engagementId: engagement.id,
    title: `${name} investigation`,
    caseType: "fraud_investigation",
    priority: "high",
    classification,
  });
  return { client, engagement, case: record };
}

interface MirrorTask {
  iims_task_id: string;
  task_ref: string;
  case_id: string;
  title: string | null;
  assigned_to: string | null;
  status: string;
  priority: string;
  due_date: string | null;
  detail_withheld: boolean;
}

async function mirrorFor(
  tx: postgres.TransactionSql,
  taskId: string,
): Promise<MirrorTask | undefined> {
  const rows = await tx<MirrorTask[]>`
    select * from public.case_tasks where iims_task_id = ${taskId}::uuid
  `;
  return rows[0];
}

/** A contact form submission, as the public form on primaddc.com writes it. */
async function seedSubmission(
  tx: postgres.TransactionSql,
  options: { name?: string; service?: string } = {},
): Promise<string> {
  const rows = await tx<{ id: string }[]>`
    insert into public.contact_submissions
      (name, email, phone, service_interest, message, locale, status)
    values (
      ${options.name ?? "Bridge Fixture Caller"},
      ${`caller-${Math.floor(Math.random() * 1e9)}@example.invalid`},
      '+233200000000',
      ${options.service ?? "Corporate fraud investigation"},
      'We think a manager has been taking money and would like help.',
      'en', 'new'
    )
    returning id
  `;
  return rows[0].id;
}

suite("investigation tasks on the website register", () => {
  it("publishes a task, with the fields the register reports on", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(tx, actor, "Bridge Tasks Alpha Ltd");
      const tasks = createTaskRepository(actor, tx);

      const task = await tasks.create({
        caseId: seeded.case.id,
        title: "Interview the branch manager",
        priority: "high",
        dueDate: "2027-03-31",
        assignedTo: userId,
      });

      const mirror = await mirrorFor(tx, task.id);
      expect(mirror).toBeDefined();
      expect(mirror!.task_ref).toBe(task.taskId);
      expect(mirror!.title).toBe("Interview the branch manager");
      expect(mirror!.status).toBe("not_started");
      expect(mirror!.priority).toBe("high");
      expect(mirror!.due_date).toBe("2027-03-31");
      expect(mirror!.assigned_to).toBe(userId);
      expect(mirror!.detail_withheld).toBe(false);

      // It hangs off the register row for its own case, not somebody else's.
      const [register] = await tx<{ id: string }[]>`
        select id from public.cases where iims_case_id = ${seeded.case.id}::uuid
      `;
      expect(mirror!.case_id).toBe(register.id);
    });
  });

  it("keeps up when the task is worked on", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(tx, actor, "Bridge Tasks Beta Ltd");
      const tasks = createTaskRepository(actor, tx);

      const task = await tasks.create({
        caseId: seeded.case.id,
        title: "Collect the bank statements",
        priority: "medium",
      });
      expect((await mirrorFor(tx, task.id))!.status).toBe("not_started");

      await tasks.setStatus({ id: task.id, status: "in_progress" });

      const mirror = await mirrorFor(tx, task.id);
      expect(mirror!.status).toBe("in_progress");
    });
  });

  it("withholds the title of a task on a case above CONFIDENTIAL", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(
        tx,
        actor,
        "Bridge Tasks Gamma Ltd",
        "RESTRICTED",
      );
      const tasks = createTaskRepository(actor, tx);

      const task = await tasks.create({
        caseId: seeded.case.id,
        title: "Trace the offshore account",
        priority: "urgent",
      });

      const mirror = await mirrorFor(tx, task.id);
      expect(mirror).toBeDefined();
      expect(mirror!.detail_withheld).toBe(true);
      expect(mirror!.title).toBeNull();
      // The reference, status and priority still cross: the register has to be
      // able to count the work and say it is overdue.
      expect(mirror!.task_ref).toBe(task.taskId);
      expect(mirror!.priority).toBe("urgent");
    });
  });

  it("stops the title crossing the moment the case is reclassified upward", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(tx, actor, "Bridge Tasks Delta Ltd");
      const tasks = createTaskRepository(actor, tx);

      const task = await tasks.create({
        caseId: seeded.case.id,
        title: "Review the CCTV",
        priority: "medium",
      });
      expect((await mirrorFor(tx, task.id))!.title).toBe("Review the CCTV");

      // Nothing about the task has changed, so only the case trigger can put
      // this right. That is the whole reason it exists.
      await tx`
        update casework.cases set classification = 'RESTRICTED'
        where id = ${seeded.case.id}::uuid
      `;

      const mirror = await mirrorFor(tx, task.id);
      expect(mirror!.title).toBeNull();
      expect(mirror!.detail_withheld).toBe(true);
    });
  });

  it("takes a removed task off the register", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(tx, actor, "Bridge Tasks Epsilon Ltd");
      const tasks = createTaskRepository(actor, tx);

      const task = await tasks.create({
        caseId: seeded.case.id,
        title: "Draft the interview plan",
        priority: "low",
      });
      expect(await mirrorFor(tx, task.id)).toBeDefined();

      await tasks.softDelete(task.id, "raised against the wrong case");
      expect(await mirrorFor(tx, task.id)).toBeUndefined();
    });
  });

  it("takes the tasks off with the case when the case is removed", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(tx, actor, "Bridge Tasks Zeta Ltd");
      const tasks = createTaskRepository(actor, tx);

      const task = await tasks.create({
        caseId: seeded.case.id,
        title: "Open the evidence file",
        priority: "medium",
      });
      expect(await mirrorFor(tx, task.id)).toBeDefined();

      await tx`
        update casework.cases set deleted_at = now()
        where id = ${seeded.case.id}::uuid
      `;

      const [register] = await tx<{ c: number }[]>`
        select count(*)::int as c from public.cases
        where iims_case_id = ${seeded.case.id}::uuid
      `;
      expect(register.c).toBe(0);
      expect(await mirrorFor(tx, task.id)).toBeUndefined();
    });
  });

  it("publishes the same task twice without making two rows", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(tx, actor, "Bridge Tasks Eta Ltd");
      const tasks = createTaskRepository(actor, tx);

      const task = await tasks.create({
        caseId: seeded.case.id,
        title: "Check the supplier ledger",
        priority: "medium",
      });
      await tx`select casework.publish_task_to_website(${task.id}::uuid)`;
      await tx`select casework.publish_task_to_website(${task.id}::uuid)`;

      const [{ c }] = await tx<{ c: number }[]>`
        select count(*)::int as c from public.case_tasks
        where iims_task_id = ${task.id}::uuid
      `;
      expect(c).toBe(1);
    });
  });

  it("leaves the mirror unwritable: it carries select policies and nothing else", async () => {
    await inRolledBackTx(async (tx) => {
      const policies = await tx<{ cmd: string }[]>`
        select cmd from pg_policies
        where schemaname = 'public' and tablename = 'case_tasks'
      `;
      expect(policies.length).toBeGreaterThan(0);
      expect(policies.every((p) => p.cmd === "SELECT")).toBe(true);
    });
  });
});

suite("the enquiry inbox from the website contact form", () => {
  it("reads submissions nobody has taken up, with a total for paging", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      await tx`select set_config('iims.user_id', ${userId}, true)`;
      const submissionId = await seedSubmission(tx, { name: "Inbox Alpha" });

      const rows = await tx<
        { submission_id: string; name: string; total_count: string }[]
      >`select * from crm.website_inbox(true, 'Inbox Alpha', 50, 0)`;

      expect(rows.map((r) => r.submission_id)).toContain(submissionId);
      expect(Number(rows[0].total_count)).toBeGreaterThanOrEqual(rows.length);
    });
  });

  it("takes one up as an enquiry and links both sides", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const submissionId = await seedSubmission(tx, { name: "Inbox Beta" });

      const enquiry = await createIntakeRepository(actor, tx).createEnquiry({
        receivedVia: "website",
        prospectName: "Inbox Beta",
        contactName: "Inbox Beta",
        subject: "Suspected procurement fraud",
        urgency: "normal",
        classification: "CONFIDENTIAL",
        websiteSubmissionId: submissionId,
      });

      expect(enquiry.websiteSubmissionId).toBe(submissionId);

      const [submission] = await tx<
        { iims_enquiry_id: string; iims_enquiry_ref: string; status: string }[]
      >`
        select iims_enquiry_id, iims_enquiry_ref, status
        from public.contact_submissions where id = ${submissionId}::uuid
      `;
      expect(submission.iims_enquiry_id).toBe(enquiry.id);
      expect(submission.iims_enquiry_ref).toBe(enquiry.enquiryId);
      // The website's own triage state belongs to the website.
      expect(submission.status).toBe("new");
    });
  });

  it("refuses to take the same submission up twice", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const submissionId = await seedSubmission(tx, { name: "Inbox Gamma" });
      const intake = createIntakeRepository(actor, tx);

      await intake.createEnquiry({
        receivedVia: "website",
        prospectName: "Inbox Gamma",
        subject: "First claim on this message",
        urgency: "normal",
        classification: "CONFIDENTIAL",
        websiteSubmissionId: submissionId,
      });

      // The second claim runs in a savepoint and the error is allowed OUT of
      // it, so postgres rolls the savepoint back and the transaction is usable
      // again. Catching it inside would leave the transaction aborted and the
      // next statement would fail for an unrelated reason.
      let refused: unknown = null;
      await tx
        .savepoint(async (sp) => {
          await createIntakeRepository(actor, sp).createEnquiry({
            receivedVia: "website",
            prospectName: "Inbox Gamma",
            subject: "Second claim on the same message",
            urgency: "normal",
            classification: "CONFIDENTIAL",
            websiteSubmissionId: submissionId,
          });
        })
        .catch((error: unknown) => {
          refused = error;
        });

      expect(isCrmError(refused)).toBe(true);
      if (isCrmError(refused)) {
        expect(refused.code).toBe("conflict");
        expect(refused.message).toMatch(/already been taken up/);
      }
    });
  });

  it("drops a submission out of the waiting list once it is taken up", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const submissionId = await seedSubmission(tx, { name: "Inbox Delta" });

      await createIntakeRepository(actor, tx).createEnquiry({
        receivedVia: "website",
        prospectName: "Inbox Delta",
        subject: "Taken up already",
        urgency: "normal",
        classification: "CONFIDENTIAL",
        websiteSubmissionId: submissionId,
      });
      await tx`select set_config('iims.user_id', ${userId}, true)`;

      const waiting = await tx<{ submission_id: string }[]>`
        select * from crm.website_inbox(true, 'Inbox Delta', 50, 0)
      `;
      expect(waiting.map((r) => r.submission_id)).not.toContain(submissionId);

      const everything = await tx<
        { submission_id: string; adopted_enquiry_ref: string | null }[]
      >`select * from crm.website_inbox(false, 'Inbox Delta', 50, 0)`;
      const found = everything.find((r) => r.submission_id === submissionId);
      expect(found).toBeDefined();
      expect(found!.adopted_enquiry_ref).toMatch(/^ENQ-/);
    });
  });

  it("reads one submission by id, for the screen that takes it up", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      await tx`select set_config('iims.user_id', ${userId}, true)`;
      const submissionId = await seedSubmission(tx, { name: "Inbox Epsilon" });

      const rows = await tx<{ submission_id: string }[]>`
        select * from crm.website_inbox(false, null, 1, 0, ${submissionId}::uuid)
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0].submission_id).toBe(submissionId);
    });
  });
});

suite("one notification bell for both systems", () => {
  it("mirrors the subject line and link, and nothing else", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const [note] = await tx<{ id: string }[]>`
        insert into notify.notifications
          (recipient_id, category, title, detail, link)
        values (${userId}::uuid, 'case_assigned',
                'You are on PDDC-9999-000001 as lead investigator',
                'The subject is a named individual in Accra.',
                '/cases/00000000-0000-4000-8000-000000000001')
        returning id
      `;

      const [mirror] = await tx<
        { title: string; body: string; link: string; read: boolean }[]
      >`
        select title, body, link, read from public.notifications
        where iims_notification_id = ${note.id}::uuid
      `;
      expect(mirror).toBeDefined();
      expect(mirror.title).toBe("You are on PDDC-9999-000001 as lead investigator");
      expect(mirror.link).toBe("/cases/00000000-0000-4000-8000-000000000001");
      expect(mirror.read).toBe(false);
      // The detail is the part that names things. It must not cross.
      expect(mirror.body).not.toContain("Accra");
      expect(mirror.body).toContain("PDDC IIMS");
    });
  });

  it("marks the mirror read when it is read here, and never un-reads it", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const [note] = await tx<{ id: string }[]>`
        insert into notify.notifications (recipient_id, category, title, link)
        values (${userId}::uuid, 'report_review', 'RPT-9999-000001 is with you', '/reports/x')
        returning id
      `;

      await tx`update notify.notifications set read_at = now() where id = ${note.id}::uuid`;
      let [mirror] = await tx<{ read: boolean }[]>`
        select read from public.notifications where iims_notification_id = ${note.id}::uuid
      `;
      expect(mirror.read).toBe(true);

      // Somebody dismissed it on the website. A republish must not bring it
      // back unread.
      await tx`update notify.notifications set read_at = null where id = ${note.id}::uuid`;
      [mirror] = await tx<{ read: boolean }[]>`
        select read from public.notifications where iims_notification_id = ${note.id}::uuid
      `;
      expect(mirror.read).toBe(true);
    });
  });

  it("withholds the subject line of a notification about a restricted case", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const actor = actorFor(userId);
      const seeded = await seedLiveCase(
        tx,
        actor,
        "Bridge Notify Alpha Ltd",
        "RESTRICTED",
      );

      const [note] = await tx<{ id: string }[]>`
        insert into notify.notifications
          (recipient_id, category, title, case_id, link)
        values (${userId}::uuid, 'case_assigned',
                'You are on the Mensah matter as lead investigator',
                ${seeded.case.id}::uuid, '/cases/x')
        returning id
      `;

      const [mirror] = await tx<{ title: string }[]>`
        select title from public.notifications
        where iims_notification_id = ${note.id}::uuid
      `;
      expect(mirror.title).toBe("A notification about a restricted case");
      expect(mirror.title).not.toContain("Mensah");
    });
  });

  it("takes a suppressed notification off the website bell too", async () => {
    await inRolledBackTx(async (tx) => {
      const userId = await seedSharedUser(tx);
      const [note] = await tx<{ id: string }[]>`
        insert into notify.notifications (recipient_id, category, title, link)
        values (${userId}::uuid, 'conflict_detected', 'Three possible conflicts', '/intake/conflicts/x')
        returning id
      `;
      const [before] = await tx<{ c: number }[]>`
        select count(*)::int as c from public.notifications
        where iims_notification_id = ${note.id}::uuid
      `;
      expect(before.c).toBe(1);

      await tx`
        update notify.notifications set in_app_suppressed = true
        where id = ${note.id}::uuid
      `;
      const [after] = await tx<{ c: number }[]>`
        select count(*)::int as c from public.notifications
        where iims_notification_id = ${note.id}::uuid
      `;
      expect(after.c).toBe(0);
    });
  });
});
