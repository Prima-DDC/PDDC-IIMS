import { expect, test } from "@playwright/test";
import { settled } from "./helpers";

/**
 * The surfaces added for cross-system cases and enquiries, approval switching
 * and in-app help, driven through the real interface as an administrator.
 *
 * What is worth proving HERE rather than in the integration tests, which
 * already cover the database behaviour thoroughly:
 *
 *   that the screens render at all and are reachable from the navigation,
 *   which is the half an integration test cannot see;
 *
 *   that the approval switch round-trips through the real form, including its
 *   refusal to be switched off without a reason, because that refusal lives in
 *   the action rather than in the domain and is therefore only reachable this
 *   way;
 *
 *   and that a dismissed hint stays dismissed across a reload, which is the
 *   whole point of storing it and is invisible to every other kind of test.
 *
 * The approvals test puts the switch back on in a finally block. It is a
 * platform-wide control on a shared database, and leaving it off would weaken
 * a real gate for whoever uses the system next.
 */

test.describe("cases opened on the website", () => {
  test("the inbox is reachable and explains what adopting one does", async ({ page }) => {
    await page.goto("/cases/website");
    await settled(page);

    await expect(
      page.getByRole("heading", { name: "Cases from the website", level: 1 }),
    ).toBeVisible();

    // The alert is the thing that stops somebody adopting a case without
    // understanding that the register entry becomes read-only afterwards.
    await expect(page.getByText("What adopting one does")).toBeVisible();
    await expect(page.getByText(/keeps its PRIMA-CS number/)).toBeVisible();

    // Either there is something waiting, or the empty state says so plainly.
    // Both are correct; which one depends on the shared database's contents.
    const hasRows = await page
      .getByRole("button", { name: "Adopt" })
      .first()
      .isVisible()
      .catch(() => false);
    if (!hasRows) {
      await expect(
        page.getByText(/Nothing is waiting|website register is empty/),
      ).toBeVisible();
    }
  });

  test("it is offered in the navigation", async ({ page }) => {
    await page.goto("/cases");
    await settled(page);
    await expect(
      page.getByRole("link", { name: "From the website" }).first(),
    ).toBeVisible();
  });
});

test.describe("enquiries sent through the website", () => {
  test("the inbox is reachable and says what taking one up means", async ({ page }) => {
    await page.goto("/intake/website");
    await settled(page);

    await expect(
      page.getByRole("heading", { name: "Enquiries from the website", level: 1 }),
    ).toBeVisible();

    // The hints are what tell somebody the words in a submission are the
    // public's own and need correcting before anything is logged.
    const hints = page.getByRole("region", {
      name: "What you can do on this screen",
    });
    await expect(hints).toContainText("The words in a submission are the public's own");

    // Either there is something waiting, or the empty state says so plainly.
    const hasRows = await page
      .getByRole("link", { name: "Take it up" })
      .first()
      .isVisible()
      .catch(() => false);
    if (!hasRows) {
      await expect(
        page.getByText(/Nothing is waiting|website inbox is empty/),
      ).toBeVisible();
    }
  });

  test("one message opens a prefilled enquiry form", async ({ page }) => {
    await page.goto("/intake/website");
    await settled(page);

    const takeUp = page.getByRole("link", { name: "Take it up" }).first();
    if (!(await takeUp.isVisible().catch(() => false))) {
      test.skip(true, "no untaken website message in the shared database");
      return;
    }
    await takeUp.click();
    await settled(page);

    // The warning is the point of the screen: nothing a public form says is a
    // fact yet.
    await expect(page.getByText("Treat this as unverified")).toBeVisible();
    await expect(page.getByText("What they sent")).toBeVisible();

    // Prefilled from the submission, and the channel is set to the website.
    await expect(page.getByLabel("Received by")).toHaveValue("website");
    await expect(page.getByLabel("Their email")).not.toHaveValue("");
    await expect(
      page.getByRole("button", { name: /Take it up as an enquiry/ }),
    ).toBeVisible();

    // Nothing is submitted: logging a real enquiry against a real submission
    // on the shared database is not something a test should leave behind.
  });

  test("it is offered in the navigation", async ({ page }) => {
    await page.goto("/intake");
    await settled(page);
    await expect(
      page.getByRole("link", { name: "Website enquiries" }).first(),
    ).toBeVisible();
  });
});

test.describe("the approval-stage switch", () => {
  test("switches off with a reason, and back on again", async ({ page }) => {
    await page.goto("/admin/workflows");
    await settled(page);

    const panel = page.locator("section", { hasText: "Approval stages" }).first();
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Approvals are on")).toBeVisible();

    try {
      // Switching a control off without saying why is refused by the action.
      await panel.getByRole("button", { name: /Switch approvals off/ }).click();
      // Two messages, deliberately: the banner says a decision needs an
      // owner, and the field says what to type. Both are asserted.
      await expect(
        page.getByText("Switching a control off is a decision somebody has to own."),
      ).toBeVisible();
      await expect(
        page.getByText(/Say why approvals are being switched off/),
      ).toBeVisible();

      // Still on: the refusal changed nothing.
      await expect(panel.getByText("Approvals are on")).toBeVisible();

      await panel
        .getByLabel(/Why are approvals being switched off/)
        .fill("End-to-end check of the switch; put straight back on.");
      await panel.getByRole("button", { name: /Switch approvals off/ }).click();

      await expect(page.getByText(/Stage approvals are off/)).toBeVisible();
      await expect(
        page.locator("section", { hasText: "Approval stages" }).first(),
      ).toContainText("Approvals are off");
      // And the screen warns that the marked stages now hold nothing.
      await expect(page.getByText(/Nothing is holding these cases/)).toBeVisible();
    } finally {
      // Restore it however the test ended. This is a shared database.
      await page.goto("/admin/workflows");
      await settled(page);
      const after = page.locator("section", { hasText: "Approval stages" }).first();
      const offNow = await after.getByText("Approvals are off").isVisible().catch(() => false);
      if (offNow) {
        await after.getByRole("button", { name: /Switch approvals on/ }).click();
        await expect(page.getByText(/Stage approvals are on/)).toBeVisible();
      }
    }
  });
});

test.describe("the in-app hints", () => {
  test("explain the screen, and stay dismissed once dismissed", async ({ page }) => {
    await page.goto("/cases");
    await settled(page);

    const hints = page.getByRole("region", {
      name: "What you can do on this screen",
    });
    await expect(hints).toBeVisible();
    // The words that matter: a case is closed, never deleted.
    await expect(hints).toContainText("Take it to closure instead");

    await page.getByRole("button", { name: /Hide these hints/ }).click();
    await expect(hints).toBeHidden();
    await expect(page.getByRole("button", { name: "What can I do here?" })).toBeVisible();

    // The point of storing it: a reload does not bring it back.
    await page.reload();
    await settled(page);
    await expect(
      page.getByRole("region", { name: "What you can do on this screen" }),
    ).toBeHidden();
    await expect(page.getByRole("button", { name: "What can I do here?" })).toBeVisible();

    // And it is per screen, so another register still offers its own.
    await page.goto("/evidence");
    await settled(page);
    await expect(
      page.getByRole("region", { name: "What you can do on this screen" }),
    ).toContainText("Evidence is never deleted");

    // Put it back, so a later run starts from the same place.
    await page.goto("/cases");
    await settled(page);
    await page.getByRole("button", { name: "What can I do here?" }).click();
    await expect(
      page.getByRole("region", { name: "What you can do on this screen" }),
    ).toBeVisible();
  });
});
