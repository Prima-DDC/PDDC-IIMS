import type { Metadata } from "next";
import { Suspense } from "react";
import { forbidden } from "next/navigation";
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
  Pagination,
  Table,
  TableSkeleton,
  Td,
  Th,
} from "@/components/ui";
import { UrlFilters } from "@/components/UrlFilters";
import { can, requireActor } from "@/lib/auth/session";
import { getWebsiteRegister } from "@/features/cases/queries";
import { PriorityBadge } from "@/features/cases/CaseBadges";

export const metadata: Metadata = { title: "Cases from the website" };

type Params = { search?: string; adopted?: string; page?: string };

/**
 * Cases opened on the primaddc.com register that are not investigations here
 * yet.
 *
 * The website lets the CEO, a manager or operations open a case against a
 * client NAME typed into a box, which is the right amount of friction for the
 * person taking the call. It is not enough to be an investigation: a case here
 * hangs off a CRM client and an engagement PDDC has committed to. So these
 * arrive as an inbox, and adopting one is a decision somebody makes.
 */
export default async function WebsiteCasesPage({
  searchParams,
}: {
  searchParams: Promise<Params>;
}) {
  const actor = await requireActor();
  if (!(await can(actor, "cases", "view"))) {
    forbidden();
  }

  const params = await searchParams;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Cases from the website"
        description="Opened on the primaddc.com register and not yet running as investigations here."
        breadcrumb={[{ label: "Cases", href: "/cases" }, { label: "From the website" }]}
      />

      <Alert tone="info" title="What adopting one does">
        The register entry becomes a mirror of the investigation you open. It
        keeps its PRIMA-CS number, gains the PDDC reference beside it, and turns
        read-only on the website, so the two systems cannot drift apart. Cases
        run here are already mirrored the other way without anybody doing
        anything.
      </Alert>

      <Suspense key={JSON.stringify(params)} fallback={<TableSkeleton rows={6} />}>
        <Inbox params={params} />
      </Suspense>
    </div>
  );
}

async function Inbox({ params }: { params: Params }) {
  const includeAdopted = params.adopted === "all";
  const result = await getWebsiteRegister({
    search: params.search,
    includeAdopted,
    page: Number(params.page) || 1,
  });

  const actor = await requireActor();
  const mayAdopt = await can(actor, "cases", "create");

  return (
    <Card>
      <div className="mb-4">
        <UrlFilters
          basePath="/cases/website"
          idPrefix="website-cases"
          searchLabel="Search cases from the website"
          searchPlaceholder="Search title, client or PRIMA-CS number"
          selects={[
            {
              param: "adopted",
              label: "Whether the case has been adopted",
              anyLabel: "Not yet adopted",
              options: [{ value: "all", label: "Including adopted" }],
              width: "w-48",
            },
          ]}
        />
      </div>

      {result.rows.length === 0 ? (
        <EmptyState
          title={
            params.search
              ? "No website case matches that"
              : includeAdopted
                ? "The website register is empty"
                : "Nothing is waiting"
          }
          description={
            params.search
              ? "Try the client's name, or the PRIMA-CS number from the website."
              : includeAdopted
                ? "No cases have been opened on the primaddc.com register."
                : "Every case opened on the website register is already running as an investigation here."
          }
        />
      ) : (
        <>
          <Table>
            <thead>
              <tr>
                <Th>Case</Th>
                <Th>Client</Th>
                <Th>Type</Th>
                <Th>Priority</Th>
                <Th>Opened</Th>
                <Th>Due</Th>
                <Th>Assigned on the website</Th>
                <Th>
                  <span className="sr-only">Action</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.websiteCaseId}>
                  <Td>
                    <Id>{row.caseNumber}</Id>
                    <p className="mt-0.5 text-sm text-body">{row.title}</p>
                  </Td>
                  <Td>{row.clientName}</Td>
                  <Td>
                    <Muted>{row.caseType}</Muted>
                  </Td>
                  <Td>
                    <PriorityBadge priority={normalisePriority(row.priority)} />
                  </Td>
                  <Td>
                    <Muted>{row.openedOn}</Muted>
                  </Td>
                  <Td>{row.dueOn ? <Muted>{row.dueOn}</Muted> : <NotSet />}</Td>
                  <Td>
                    {row.assigneeName ?? row.assigneeEmail ?? <NotSet />}
                  </Td>
                  <Td className="text-right">
                    {row.adoptedCaseId ? (
                      <ButtonLink href={`/cases/${row.adoptedCaseId}`} size="sm">
                        <ExternalLink className="size-3.5" aria-hidden="true" />
                        Open the case
                      </ButtonLink>
                    ) : mayAdopt ? (
                      <ButtonLink
                        href={`/cases/website/${row.websiteCaseId}`}
                        tone="primary"
                        size="sm"
                      >
                        <Briefcase className="size-3.5" aria-hidden="true" />
                        Adopt
                      </ButtonLink>
                    ) : (
                      <Muted>Awaiting adoption</Muted>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>

          <Pagination
            basePath="/cases/website"
            page={result.page}
            pageCount={result.pageCount}
            total={result.total}
            params={{ search: params.search, adopted: params.adopted }}
            unit="website case"
            plural="website cases"
          />
        </>
      )}
    </Card>
  );
}

/**
 * The website register has three priorities and the IIMS has four, so its
 * "normal" has to be read as "medium" before the badge can render it.
 */
function normalisePriority(priority: string): "low" | "medium" | "high" | "urgent" {
  if (priority === "low" || priority === "high" || priority === "urgent") return priority;
  return "medium";
}
