import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@orrn/i18n";

import { PendingPanel } from "./pending-panel";

const card = (status: "pending" | "available") => ({
  instance: { id: "copy-1", code: "2502-1", status, notes: "Brochure page 4: review the physical gauge." },
}) as never;

const render = (status: "pending" | "available") =>
  renderToStaticMarkup(
    <I18nProvider locale="en">
      <QueryClientProvider client={new QueryClient()}>
        <PendingPanel card={card(status)} />
      </QueryClientProvider>
    </I18nProvider>,
  );

describe("the pending die-copy panel", () => {
  test("shows the review reason and release workflow for an imported pending copy", () => {
    const html = render("pending");
    expect(html).toContain("Pending catalogue review");
    expect(html).toContain("Brochure page 4: review the physical gauge.");
    expect(html).toContain("data-testid=\"pending-panel\"");
  });

  test("disappears once the copy is available", () => {
    expect(render("available")).toBe("");
  });
});
