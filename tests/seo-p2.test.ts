import { describe, expect, it } from "vitest";
import { LEARN_DESCRIPTION_MAX, LEARN_TITLE_MAX, clampSeoCopy, learnDescription, learnTitle, sanitizeSeoCopy } from "../lib/seo-copy";
import { buildPageStructuredData, resolveStaticPublicPage } from "../lib/public-structured-data";

describe("P2 SEO copy clamps", () => {
  it("clamps learn titles and descriptions and strips dashes", () => {
    const title = learnTitle("What earlier attempts to verify lab results ran into, and what TECRID does differently");
    const description = learnDescription("What earlier lab report verification and blockchain projects ran into, and how TECRID connects reports to verified laboratories with signatures and fingerprints.");
    expect(title.length).toBeLessThanOrEqual(LEARN_TITLE_MAX);
    expect(description.length).toBeLessThanOrEqual(LEARN_DESCRIPTION_MAX);
    expect(title).not.toMatch(/[\u2013\u2014]/);
    expect(description).not.toMatch(/[\u2013\u2014]/);
    expect(sanitizeSeoCopy("Lab report \u2014 verified")).toBe("Lab report, verified");
    expect(clampSeoCopy("Short title", 60)).toBe("Short title");
  });
});

describe("P2 public structured data", () => {
  it("emits BreadcrumbList and WebPage for the learn article", () => {
    const page = resolveStaticPublicPage("/learn/why-earlier-attempts-fell-short");
    expect(page).not.toBeNull();
    const data = buildPageStructuredData(page!);
    const types = data["@graph"].map((node) => node["@type"]);
    expect(types).toContain("WebPage");
    expect(types).toContain("BreadcrumbList");
    const crumbs = data["@graph"].find((node) => node["@type"] === "BreadcrumbList");
    const items = crumbs && "itemListElement" in crumbs ? crumbs.itemListElement ?? [] : [];
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ position: 1, name: "Home", item: "https://tecrid.com/" });
  });

  it("uses CollectionPage for issuer and participant directories", () => {
    expect(resolveStaticPublicPage("/issuers")?.type).toBe("CollectionPage");
    expect(resolveStaticPublicPage("/participants")?.type).toBe("CollectionPage");
  });
});
