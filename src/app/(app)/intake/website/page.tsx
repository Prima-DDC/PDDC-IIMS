import type { Metadata } from "next";
import { Suspense } from "react";
import { forbidden } from "next/navigation";
import { ExternalLink, Inbox as InboxIcon } from "lucide-react";
import {
  ButtonLink,
  Card,
  EmptyState,
  Id,
  Muted,
  NotSet,
  PageHeader,
  Pagination,
  Table,
  TableSkeleton,
  Td,
  Th,
} from "@/components/ui";
import { UrlFilters } from "@/components/UrlFilters";
import { can, requireActor } from "@/lib/auth/session";
import { getWebsiteInbox } from "@/features/intake/queries";
import { CrudHints } from "@/components/CrudHints";

export const metadata: Metadata = { title: "Enquiries from the website" };

type Params = { search?: string; adopted?: string; page?: string };

/**
 * Contact form submissions from primaddc.com that nobody here has taken up.
 *
 * A member of the public filling in a contact box is not an enquiry: it has no
 * reference, no classification, no owner, and the words are theirs rather than
 * ours. So these arrive as an inbox, and taking one up is a decision somebody
 * makes, which then runs the ordinary enquiry use case.
 */
export default async function WebsiteEnquiriesPage({
  searchParams,
}: {
  searchParams: Promise<Params>;
}) {
  const actor = await requireActor();
  if (!(await can(actor, "clients", "view"))) {
    forbidden();
  }

  const params = await searchParams;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Enquiries from the website"
        description="Sent through the contact form on primaddc.com and not yet logged as enquiries here."
        breadcrumb={[{ label: "Intake", href: "/intake" }, { label: "From the website" }]}
      />

      <CrudHints
        id="intake-website"
        what="Every message the public sends through the contact form on primaddc.com, with the ones already logged as enquiries hidden."
        create="Take one up to log it as an enquiry. The form arrives prefilled from what they wrote; correct it, classify it, and it gets a PDDC reference like any other enquiry."
        remove="Nothing is deleted here. The message belongs to the website's own inbox and stays there, marked with the reference you give it."
        notes={[
          "A message can only be taken up once. Whoever gets there first owns it, and the rest of you see the enquiry instead of the button.",
          "The words in a submission are the public's own. Correct the subject and the service before logging it: nobody writing into a contact box knows what PDDC calls the work.",
          "Archiving or replying to a message is the website's job, not this screen's.",
        ]}
      />

      <Suspense key={JSON.stringify(params)} fallback={<TableSkeleton rows={6} />}>
        <Inbox params={params} />
      </Suspense>
    </div>
  );
}

async function Inbox({ params }: { params: Params }) {
  const includeAdopted = params.adopted === "all";
  const result = await getWebsiteInbox({
    search: params.search,
    includeAdopted,
    page: Number(params.page) || 1,
  });

  const actor = await requireActor();
  const mayTakeUp = await can(actor, "clients", "create");

  return (
    <Card>
      <div className="mb-4">
        <UrlFilters
          basePath="/intake/website"
          idPrefix="website-enquiries"
          searchLabel="Search enquiries from the website"
          searchPlaceholder="Search name, email, service or message"
          selects={[
            {
              param: "adopted",
              label: "Whether the message has been taken up",
              anyLabel: "Not yet taken up",
              options: [{ value: "all", label: "Including taken up" }],
              width: "w-52",
            },
          ]}
        />
      </div>

      {result.rows.length === 0 ? (
        <EmptyState
          title={
            params.search
              ? "No website message matches that"
              : includeAdopted
                ? "The website inbox is empty"
                : "Nothing is waiting"
          }
          description={
            params.search
              ? "Try their name, their email address or a word from the message."
              : includeAdopted
                ? "Nobody has written in through the contact form on primaddc.com."
                : "Every message sent through the website is already logged as an enquiry here."
          }
        />
      ) : (
        <>
          <Table>
            <thead>
              <tr>
                <Th>Who wrote in</Th>
                <Th>Service they asked about</Th>
                <Th>What they said</Th>
                <Th>Received</Th>
                <Th>
                  <span className="sr-only">Action</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.submissionId}>
                  <Td>
                    <p className="text-sm font-medium text-ink">{row.name}</p>
                    <Muted>{row.email}</Muted>
                    {row.phone ? (
                      <p className="mt-0.5">
                        <Muted>{row.phone}</Muted>
                      </p>
                    ) : null}
                  </Td>
                  <Td>{row.serviceInterest ?? <NotSet />}</Td>
                  <Td>
                    <p className="max-w-md truncate text-sm text-body" title={row.message}>
                      {row.message}
                    </p>
                  </Td>
                  <Td>
                    <Muted>{row.receivedAt.slice(0, 10)}</Muted>
                  </Td>
                  <Td className="text-right">
                    {row.adoptedEnquiryId ? (
                      <ButtonLink href={`/intake/${row.adoptedEnquiryId}`} size="sm">
                        <ExternalLink className="size-3.5" aria-hidden="true" />
                        <Id>{row.adoptedEnquiryRef ?? "Open"}</Id>
                      </ButtonLink>
                    ) : mayTakeUp ? (
                      <ButtonLink
                        href={`/intake/website/${row.submissionId}`}
                        tone="primary"
                        size="sm"
                      >
                        <InboxIcon className="size-3.5" aria-hidden="true" />
                        Take it up
                      </ButtonLink>
                    ) : (
                      <Muted>Waiting to be taken up</Muted>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>

          <Pagination
            basePath="/intake/website"
            page={result.page}
            pageCount={result.pageCount}
            total={result.total}
            params={{ search: params.search, adopted: params.adopted }}
            unit="website message"
            plural="website messages"
          />
        </>
      )}
    </Card>
  );
}
