"use client";

import { useCallback, useSyncExternalStore } from "react";
import { HelpCircle, Pencil, Plus, Trash2, X } from "lucide-react";

/**
 * The "what can I do on this screen" panel.
 *
 * Every register in this platform offers some of create, edit and remove, and
 * each one behaves a little differently because the rules differ: a case is
 * taken to closure rather than deleted, an activity entry is corrected rather
 * than edited, evidence is never removed at all. Somebody arriving at a screen
 * cannot tell which of those applies, and the usual consequence is a support
 * call or, worse, a guess.
 *
 * So each screen says so, in the same shape every time, and the panel can be
 * dismissed once the person knows. Dismissal is per screen rather than global:
 * learning the case register teaches you nothing about the evidence register.
 *
 * WHY THE STATE LIVES IN localStorage
 * It is a UI preference and nothing else, which is exactly what PRD 21.3
 * permits there. No tokens, no subject names, no case data: a list of screen
 * keys somebody has stopped needing help with.
 *
 * WHY useSyncExternalStore AND NOT AN EFFECT
 * localStorage is an external store. Reading it in an effect and calling
 * setState is a react-hooks/set-state-in-effect error in this codebase, and it
 * would also flash the panel open for a moment on every page load for somebody
 * who dismissed it months ago.
 */

const KEY = "pddc.hints.dismissed";
const CHANGE_EVENT = "pddc:hints-change";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

/**
 * The raw stored string, not a parsed array.
 *
 * useSyncExternalStore compares snapshots by identity, so returning a fresh
 * array each time would loop forever. The string is stable, and the parsing
 * happens in the component.
 */
function getSnapshot(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    // Private mode or blocked storage: the hints simply always show.
    return "";
  }
}

// The server cannot know, and showing the hint is the safe default: a panel
// that appears and is dismissed beats one that never appears for a new user.
const getServerSnapshot = (): string => "";

function isDismissed(stored: string, id: string): boolean {
  return stored.split(",").includes(id);
}

export interface CrudHintsProps {
  /** Stable key for this screen, for example "cases" or "evidence". */
  id: string;
  /** What the screen is for, in a line. */
  what: string;
  /** How a record is created here, or why it cannot be. */
  create?: string;
  /** How a record is changed here. */
  edit?: string;
  /**
   * How a record is removed, or what happens instead. Most registers here do
   * not delete anything, and saying so is the point.
   */
  remove?: string;
  /** Anything else that catches people out. One sentence each. */
  notes?: string[];
}

export function CrudHints({ id, what, create, edit, remove, notes }: CrudHintsProps) {
  const stored = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const dismissed = isDismissed(stored, id);

  const setDismissed = useCallback(
    (next: boolean) => {
      try {
        const current = (localStorage.getItem(KEY) ?? "")
          .split(",")
          .filter((entry) => entry !== "" && entry !== id);
        const updated = next ? [...current, id] : current;
        localStorage.setItem(KEY, updated.join(","));
      } catch {
        // Non-fatal: the panel stays as it is for this page view.
      }
      // `storage` does not fire in the tab that wrote it.
      window.dispatchEvent(new Event(CHANGE_EVENT));
    },
    [id],
  );

  if (dismissed) {
    return (
      <button
        type="button"
        onClick={() => setDismissed(false)}
        className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted transition-colors hover:bg-surface-sunken hover:text-body"
      >
        <HelpCircle className="size-3.5" aria-hidden="true" />
        What can I do here?
      </button>
    );
  }

  const rows: Array<{ icon: typeof Plus; label: string; text: string }> = [];
  if (create) rows.push({ icon: Plus, label: "Create", text: create });
  if (edit) rows.push({ icon: Pencil, label: "Change", text: edit });
  if (remove) rows.push({ icon: Trash2, label: "Remove", text: remove });

  return (
    <section
      aria-label="What you can do on this screen"
      className="rounded-lg border border-line bg-surface-sunken p-3"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs text-body">
          <HelpCircle className="mr-1.5 inline size-3.5 align-[-2px] text-muted" aria-hidden="true" />
          {what}
        </p>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          className="-m-1 shrink-0 rounded p-1 text-muted transition-colors hover:bg-surface hover:text-body"
          aria-label="Hide these hints for this screen"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {rows.length > 0 && (
        <dl className="mt-2.5 space-y-1.5 border-t border-line pt-2.5">
          {rows.map((row) => {
            const Icon = row.icon;
            return (
              <div key={row.label} className="flex gap-2 text-xs">
                <dt className="flex w-20 shrink-0 items-start gap-1.5 font-medium text-body">
                  <Icon className="mt-px size-3.5 shrink-0 text-muted" aria-hidden="true" />
                  {row.label}
                </dt>
                <dd className="text-muted">{row.text}</dd>
              </div>
            );
          })}
        </dl>
      )}

      {notes && notes.length > 0 && (
        <ul className="mt-2.5 space-y-1 border-t border-line pt-2.5 text-xs text-muted">
          {notes.map((note) => (
            <li key={note} className="flex gap-1.5">
              <span aria-hidden="true">&middot;</span>
              <span>{note}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
