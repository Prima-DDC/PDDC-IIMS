import type { Metadata } from "next";
import { forbidden, notFound } from "next/navigation";
import { Briefcase, ExternalLink } from "lucide-react";
import {
  Alert,
  ButtonLink,
  Card,
  EmptyState,
  Id,
  Muted,
  NotSet,
  PageHeader,
} from "@/components/ui";
import { can, requireActor } from "@/lib/auth/session";
import { getCaseFormData, getWebsiteCase } from "@/features/cases/queries";
import { CaseForm } from "@/features/cases/CaseForm";

export const metadata: Metadata = { title: "Adopt a website case" };

/**
 * Adopting one case from the primaddc.com register.
 *
 * The form is the ordinary case form, prefilled from the register entry, so
 * adoption runs the same validation, the same engagement gate and the same
 * audit entry as any other case. The only thing it asks that the website could
 * not is which client and which engagement the work belongs under, which is
 * the whole reason this is a decision rather than a sync.
 */
export default async function AdoptWebsiteCasePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const actor = await requireActor();
  if (!(await can(actor, "cases", "create"))) {
    forbidden();
  }

  const { id } = await params;
  const entry = await getWebsiteCase(id);
  if (!entry) notFound();

  const reference = await getCaseFormData();

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Adopt ${entry.caseNumber}`}
        description="Open this website case as an investigation, under a client and an engagement."
        breadcrumb={[
          { label: "Cases", href: "/cases" },
          { label: "From the website", href: "/cases/website" },
          { label: entry.caseNumber },
        ]}
      />

      <Card title="What the website recorded">
        <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
          <Fact label="Reference">
            <Id>{entry.caseNumber}</Id>
          </Fact>
          <Fact label="Title">{entry.title}</Fact>
          <Fact label="Client, as typed">{entry.clientName}</Fact>
          <Fact label="Case type">{entry.caseType}</Fact>
          <Fact label="Opened">{entry.openedOn}</Fact>
          <Fact label="Due">{entry.dueOn ?? <NotSet />}</Fact>
          <Fact label="Assigned to">
            {entry.assigneeName ?? entry.assigneeEmail ?? <NotSet />}
          </Fact>
          <Fact label="Status on the website">
            <Muted>{entry.status}</Muted>
          </Fact>
          {entry.summary ? (
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted">Summary</dt>
              <dd className="mt-0.5 text-sm whitespace-pre-line text-body">
                {entry.summary}
              </dd>
            </div>
          ) : null}
        </dl>

        <Alert tone="warn" title="Match the client carefully">
          &ldquo;{entry.clientName}&rdquo; was typed into a box on the website. Choose
          the engagement that actually carries this instruction: adopting a case
          under the wrong client puts the work against the wrong file and the
          wrong invoice.
        </Alert>
      </Card>

      {entry.adoptedCaseId ? (
        <EmptyState
          title="This case has already been adopted"
          description="Somebody opened it as an investigation. There is nothing left to do here."
          action={
            <ButtonLink href={`/cases/${entry.adoptedCaseId}`} tone="primary" size="sm">
              <ExternalLink className="size-4" aria-hidden="true" />
              Open the investigation
            </ButtonLink>
          }
        />
      ) : !reference.hasEligibleEngagement ? (
        <EmptyState
          title="No engagement is ready to carry a case"
          description="A case belongs to an engagement PDDC has committed to, and an engagement is approved only once its conflict check has been decided. Approve one first, then come back."
          action={
            <ButtonLink href="/engagements" tone="primary" size="sm">
              <Briefcase className="size-4" aria-hidden="true" />
              Go to engagements
            </ButtonLink>
          }
        />
      ) : (
        <Card title="Open it as an investigation">
          <CaseForm
            idempotencyKey={crypto.randomUUID()}
            reference={{
              caseTypes: reference.caseTypes,
              offices: reference.offices,
              countries: reference.countries,
              levels: reference.levels,
            }}
            engagements={reference.engagements}
            adoptFrom={{
              websiteCaseId: entry.websiteCaseId,
              caseNumber: entry.caseNumber,
              title: entry.title,
              priority: iimsPriority(entry.priority),
              openedOn: entry.openedOn,
              dueOn: entry.dueOn,
            }}
          />
        </Card>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 text-sm text-body">{children}</dd>
    </div>
  );
}

/** The register's three priorities, read as the IIMS's four. */
function iimsPriority(priority: string): "low" | "medium" | "high" | "urgent" {
  if (priority === "low" || priority === "high") return priority;
  return "medium";
}
