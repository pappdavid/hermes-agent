import { describe, expect, it } from "vitest";

import { getBuiltInNavItems, requiresExactNavMatch } from "./dashboard-navigation";

describe("getBuiltInNavItems", () => {
  it("exposes Cron Results alongside Cron when token analytics is disabled", () => {
    const items = getBuiltInNavItems({
      embeddedChat: false,
      showTokenAnalytics: false,
    });

    expect(items.map((item) => item.path)).toContain("/cron");
    expect(items.find((item) => item.path === "/cron/results")).toMatchObject({
      label: "Cron Results",
    });
    expect(items.map((item) => item.path)).not.toContain("/analytics");
  });

  it("keeps Cron Results active without marking its parent Cron entry active", () => {
    expect(requiresExactNavMatch("/cron")).toBe(true);
    expect(requiresExactNavMatch("/cron/results")).toBe(false);
  });
});
