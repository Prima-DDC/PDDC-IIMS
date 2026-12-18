import type { Metadata } from "next";
import type { ReactNode } from "react";
import { forbidden, notFound } from "next/navigation";
import { ExternalLink } from "lucide-react";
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
import { getEnquiryFormData, getWebsiteSubmission } from "@/features/intake/queries";
import { EnquiryForm } from "@/features/intake/IntakeForms";

export const metadata: Metadata = { title: "Take up a website enquiry" };

/**
 * Taking up one message from the primaddc.com contact form.
 *
 * The form is the ordinary enquiry form, prefilled from what the public typed,
 * so this runs the same validation, the same reference allocation and the same
 * audit entry as an enquiry logged by hand. What it adds is the link back, so
 * neither system offers the same message twice.
 */
export default async function TakeUpWebsiteEnquiryPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const actor = await requireActor();
  if (!(await can(actor, "clients", "create"))) {
    forbidden();
  }

  const { id } = await params;
  const entry = await getWebsiteSubmission(id);
  if (!entry) notFound();

  const reference = await getEnquiryFormData();

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Message from ${entry.name}`}
        description="Log this website message as an enquiry, in PDDC's own words."
        breadcrumb={[
          { label: "Intake", href: "/intake" },
          { label: "From the website", href: "/intake/website" },
          { label: entry.name },
        ]}
      />

      <Card title="What they sent">
        <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
          <Fact label="Name">{entry.name}</Fact>
          <Fact label="Email">{entry.email}</Fact>
          <Fact label="Telephone">{entry.phone ?? <NotSet />}</Fact>
          <Fact label="Service they asked about">
            {entry.serviceInterest ?? <NotSet />}
          </Fact>
          <Fact label="Received">{entry.receivedAt.slice(0, 10)}</Fact>
          <Fact label="Language of the form">
            <Muted>{entry.locale.toUpperCase()}</Muted>
          </Fact>
          <div className="sm:col-span-2">
            <dt className="text-xs text-muted">Their message</dt>
            <dd className="mt-0.5 text-sm whitespace-pre-line text-body">
              {entry.message}
            </dd>
          </div>
        </dl>

        <Alert tone="warn" title="Treat this as unverified">
          Everything above was typed into a public form by somebody who has not
          been identified. Nothing in it is a fact yet. Classify the enquiry on
          what PDDC can stand behind, not on what the message claims, and run a
          conflict check before anybody commits to the work.
        </Alert>
      </Card>

      {entry.adoptedEnquiryId ? (
        <EmptyState
          title="This message has already been taken up"
          description="Somebody logged it as an enquiry. There is nothing left to do here."
          action={
            <ButtonLink
              href={`/intake/${entry.adoptedEnquiryId}`}
              tone="primary"
              size="sm"
            >
              <ExternalLink className="size-4" aria-hidden="true" />
              Open <Id>{entry.adoptedEnquiryRef ?? "the enquiry"}</Id>
            </ButtonLink>
          }
        />
      ) : (
        <Card title="Log it as an enquiry">
          <EnquiryForm
            reference={reference}
            takeUp={{
              submissionId: entry.submissionId,
              name: entry.name,
              email: entry.email,
              phone: entry.phone,
              serviceInterest: entry.serviceInterest,
              message: entry.message,
              receivedAt: entry.receivedAt,
            }}
          />
        </Card>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 text-sm text-body">{children}</dd>
    </div>
  );
}
