import "server-only";
import { canAll, type Actor } from "@/lib/auth/session";
import type { NavIconName } from "@/components/nav-icons";

/**
 * Navigation, built on the server from the signed-in user's effective
 * permissions.
 *
 * The point is that the menu can never offer a destination that would then
 * return 403. Items carry an icon NAME rather than a component, because this
 * crosses the server/client boundary into BottomNavBar.
 */

export interface NavEntry {
  href: string;
  label: string;
  icon: NavIconName;
  /** Permission required to see it. Absent means always visible. */
  requires?: { resource: string; action: string };
  /** Shown in the mobile bottom bar rather than the More sheet. */
  primary?: boolean;
}

const ENTRIES: NavEntry[] = [
  { href: "/dashboard", label: "Dashboard", icon: "dashboard", primary: true },
  {
    href: "/cases",
    label: "Cases",
    icon: "cases",
    requires: { resource: "cases", action: "view" },
    primary: true,
  },
  {
    // Cases opened on primaddc.com that are not investigations here yet. Gated
    // on cases:view rather than cases:create, because knowing what is waiting
    // is useful to anybody who can see cases; only the Adopt button needs the
    // stronger permission.
    href: "/cases/website",
    label: "From the website",
    icon: "website",
    requires: { resource: "cases", action: "view" },
  },
  {
    href: "/tasks",
    label: "Tasks",
    icon: "tasks",
    requires: { resource: "tasks", action: "view" },
    primary: true,
  },
  {
    href: "/evidence",
    label: "Evidence",
    icon: "evidence",
    requires: { resource: "evidence", action: "view" },
    primary: true,
  },
  {
    href: "/documents",
    label: "Documents",
    icon: "documents",
    requires: { resource: "documents", action: "view" },
  },
  {
    href: "/sources",
    label: "Sources",
    icon: "sources",
    requires: { resource: "sources", action: "view" },
  },
  {
    href: "/information",
    label: "Information",
    icon: "information",
    requires: { resource: "information", action: "view" },
  },
  {
    href: "/findings",
    label: "Findings",
    icon: "findings",
    requires: { resource: "findings", action: "view" },
  },
  {
    href: "/reports",
    label: "Reports",
    icon: "reports",
    requires: { resource: "reports", action: "view" },
  },
  {
    href: "/clients",
    label: "Clients",
    icon: "clients",
    requires: { resource: "clients", action: "view" },
  },
  {
    href: "/intake",
    label: "Intake",
    icon: "intake",
    requires: { resource: "clients", action: "view" },
  },
  {
    // Contact form messages from primaddc.com, waiting to be logged as
    // enquiries. Gated on clients:view for the same reason as the case inbox
    // above: knowing what is waiting is useful to anybody who can see intake,
    // and only the Take it up button needs clients:create.
    href: "/intake/website",
    label: "Website enquiries",
    icon: "website",
    requires: { resource: "clients", action: "view" },
  },
  {
    href: "/engagements",
    label: "Engagements",
    icon: "engagements",
    requires: { resource: "engagements", action: "view" },
  },
  {
    href: "/entities",
    label: "Subjects",
    icon: "entities",
    requires: { resource: "entities", action: "view" },
  },
  {
    // No permission either: global search asks each module the question that
    // module already answers, under its own policy, so somebody with no
    // permissions finds nothing rather than being refused the screen.
    href: "/search",
    label: "Search",
    icon: "search",
  },
  {
    // No permission: a notification is addressed to one person and the policy
    // admits only its recipient, so there is nothing here to gate.
    href: "/notifications",
    label: "Notifications",
    icon: "notifications",
  },
  {
    href: "/safety",
    label: "Safety",
    icon: "safety",
    requires: { resource: "cases", action: "view" },
  },
  {
    href: "/admin",
    label: "Administration",
    icon: "users",
    requires: { resource: "users", action: "view" },
  },
  {
    href: "/admin/audit",
    label: "Audit trail",
    icon: "audit",
    requires: { resource: "audit", action: "view" },
  },
  {
    href: "/admin/ai",
    label: "AI providers",
    icon: "ai",
    // `view` rather than `configure`: somebody who may use the assistant
    // should be able to see why it is unavailable without being able to
    // change the allow-list.
    requires: { resource: "ai", action: "view" },
  },
];

export interface Navigation {
  all: NavEntry[];
  /** Up to five for the bottom bar; the rest go in the More sheet. */
  primary: NavEntry[];
  secondary: NavEntry[];
}

export async function buildNavigation(actor: Actor): Promise<Navigation> {
  const checks = ENTRIES.filter((e) => e.requires).map((e) => e.requires!);
  // One round trip for every permission the menu needs (PRD 21.4).
  const allowed = await canAll(actor, checks);

  const visible = ENTRIES.filter(
    (e) => !e.requires || allowed[`${e.requires.resource}:${e.requires.action}`],
  );

  const primary = visible.filter((e) => e.primary).slice(0, 5);
  const secondary = visible.filter((e) => !primary.includes(e));

  return { all: visible, primary, secondary };
}
