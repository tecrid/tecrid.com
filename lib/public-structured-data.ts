import { TECRID_ORIGIN, TECRID_WEBSITE_ID } from "./entity-graph";
import { TECRID_DEFINITION, TECRID_TITLE } from "./tecrid-definition";

export type BreadcrumbItem = {
  name: string;
  path: string;
};

export type PublicPageSchema = {
  path: string;
  name: string;
  description?: string;
  type: "WebPage" | "CollectionPage";
  crumbs: BreadcrumbItem[];
};

const HOME: BreadcrumbItem = { name: "Home", path: "/" };

function crumbs(...items: BreadcrumbItem[]): BreadcrumbItem[] {
  return [HOME, ...items];
}

export const STATIC_PUBLIC_PAGES: Record<string, PublicPageSchema> = {
  "/what-is-a-tecrid": {
    path: "/what-is-a-tecrid",
    name: TECRID_TITLE,
    description: TECRID_DEFINITION,
    type: "WebPage",
    crumbs: crumbs({ name: "What is a TECRID", path: "/what-is-a-tecrid" }),
  },
  "/standard": {
    path: "/standard",
    name: "TECRID standard, Draft 1.0",
    description: "The public technical and governance contract for Test Evidence Credentials and their TECRIDs.",
    type: "WebPage",
    crumbs: crumbs({ name: "TECRID standard", path: "/standard" }),
  },
  "/faq": {
    path: "/faq",
    name: "TECRID FAQ, Evidence authentication, governance and access",
    description: "Direct answers about what TECRID authenticates, why a PDF or COA is not a TECRID, paid support, governance, laboratory onboarding and VLE diligence.",
    type: "WebPage",
    crumbs: crumbs({ name: "TECRID FAQ", path: "/faq" }),
  },
  "/verify": {
    path: "/verify",
    name: "TECRID | Verify a lab report",
    description: "Check a TECRID or compare a local PDF fingerprint with the public TECRID records.",
    type: "WebPage",
    crumbs: crumbs({ name: "Verify a lab report", path: "/verify" }),
  },
  "/why": {
    path: "/why",
    name: "Why TECRID exists, TECRID",
    description: "Replace PDF trust with checkable, issuer-signed laboratory evidence. Free core verification, with commercial paths through VLE QUALIFIED and HMTc certification.",
    type: "WebPage",
    crumbs: crumbs({ name: "Why TECRID exists", path: "/why" }),
  },
  "/issuers": {
    path: "/issuers",
    name: "Verified laboratory issuers, TECRID",
    description: "Inspect the laboratories authorized by ICS to issue signed public Test Evidence Credential records.",
    type: "CollectionPage",
    crumbs: crumbs({ name: "Verified issuers", path: "/issuers" }),
  },
  "/participants": {
    path: "/participants",
    name: "TECRID participants",
    description: "Organizations that have chosen to make their TECRID participation discoverable.",
    type: "CollectionPage",
    crumbs: crumbs({ name: "Participants", path: "/participants" }),
  },
  "/developers": {
    path: "/developers",
    name: "TECRID API and Integration",
    description: "Integrate TECRID with a LIMS, brand portal, retailer system, or certification program through the implemented v1 API and agent-guided connector.",
    type: "WebPage",
    crumbs: crumbs({ name: "Developers", path: "/developers" }),
  },
  "/integrate": {
    path: "/integrate",
    name: "Integrate TECRID with Codex or Claude Code, One-Word Setup",
    description: "Open the TECRID Connect repository in an advanced coding agent, type integrate, and follow a role-aware setup for laboratories, brands, suppliers, retailers, certifiers, or government programs.",
    type: "WebPage",
    crumbs: crumbs({ name: "Integrate", path: "/integrate" }),
  },
  "/privacy": {
    path: "/privacy",
    name: "TECRID Privacy & Data Governance",
    description: "How the Institute of Contaminant Standards protects, uses, shares, and governs data in TECRID.",
    type: "WebPage",
    crumbs: crumbs({ name: "Privacy", path: "/privacy" }),
  },
  "/for-laboratories": {
    path: "/for-laboratories",
    name: "TECRID for Laboratories, Issue Verifiable Laboratory Reports",
    description: "Issue authenticated laboratory reports, reduce report-verification calls, preserve corrections, and connect LIMS workflows to a persistent TECRID.",
    type: "WebPage",
    crumbs: crumbs({ name: "For laboratories", path: "/for-laboratories" }),
  },
  "/for-brands": {
    path: "/for-brands",
    name: "TECRID for Brands and Ingredient Suppliers, Verifiable COA Portfolios",
    description: "Organize laboratory reports by SKU and lot, verify supplier evidence, control disclosure, and replace repeated PDF uploads with persistent TECRIDs.",
    type: "WebPage",
    crumbs: crumbs({ name: "For brands", path: "/for-brands" }),
  },
  "/for-certifiers-retailers": {
    path: "/for-certifiers-retailers",
    name: "TECRID for Certifiers, Retailers and Regulators, Structured Laboratory Evidence",
    description: "Request and validate laboratory evidence at scale through TECRIDs, scoped sharing, CSV intake, and API integrations, without repeated PDF uploads and OCR.",
    type: "WebPage",
    crumbs: crumbs({ name: "For certifiers and retailers", path: "/for-certifiers-retailers" }),
  },
  "/laboratory-go-time": {
    path: "/laboratory-go-time",
    name: "Laboratory Go-Time Pack, Test TECRID Today",
    description: "A same-day TECRID sandbox, API, issuance, evidence-lifecycle, and VLE handoff checklist for analytical laboratories.",
    type: "WebPage",
    crumbs: crumbs({ name: "Laboratory Go-Time Pack", path: "/laboratory-go-time" }),
  },
  "/laboratory-value": {
    path: "/laboratory-value",
    name: "Why Laboratories Join TECRID, Laboratory Business Case",
    description: "A concise laboratory one-pager explaining how TECRID protects report provenance, reduces verification work, improves delivery, and creates measurable customer value.",
    type: "WebPage",
    crumbs: crumbs({ name: "Laboratory business case", path: "/laboratory-value" }),
  },
  "/laboratory-pilot": {
    path: "/laboratory-pilot",
    name: "Founding Laboratory Pilot, Apply to Issue TECRIDs",
    description: "Join the free, controlled TECRID laboratory pilot. Review eligibility, verification gates, implementation steps, data boundaries, and what participating laboratories receive.",
    type: "WebPage",
    crumbs: crumbs({ name: "Laboratory pilot", path: "/laboratory-pilot" }),
  },
  "/badge": {
    path: "/badge",
    name: "TECRID badge, link to an organization TECRID profile",
    description: "Add the official blue TECRID identifier badge to an email signature or website and link it to an opt-in organization TECRID profile.",
    type: "WebPage",
    crumbs: crumbs({ name: "TECRID badge", path: "/badge" }),
  },
  "/submit-report": {
    path: "/submit-report",
    name: "Submit an existing lab report, TECRID",
    description: "Place an existing laboratory PDF into private TECRID intake and request confirmation from the laboratory that issued it.",
    type: "WebPage",
    crumbs: crumbs({ name: "Submit a report", path: "/submit-report" }),
  },
  "/join": {
    path: "/join",
    name: "Join TECRID",
    description: "Start with your email. Choose your role. TECRID is free.",
    type: "WebPage",
    crumbs: crumbs({ name: "Join TECRID", path: "/join" }),
  },
  "/demo": {
    path: "/demo",
    name: "Demonstration library, TECRID",
    description: "Fictional laboratory and record demonstrations that are isolated from live TECRID records.",
    type: "CollectionPage",
    crumbs: crumbs({ name: "Demonstration library", path: "/demo" }),
  },
  "/learn/why-earlier-attempts-fell-short": {
    path: "/learn/why-earlier-attempts-fell-short",
    name: "What earlier attempts to verify lab results ran into, and what TECRID does differently",
    description: "What earlier lab report verification projects ran into, and how TECRID connects reports to verified laboratories.",
    type: "WebPage",
    crumbs: crumbs({
      name: "What earlier attempts to verify lab results ran into, and what TECRID does differently",
      path: "/learn/why-earlier-attempts-fell-short",
    }),
  },
};

const SKIP_PREFIXES = [
  "/admin",
  "/dashboard",
  "/api",
  "/sign-in",
  "/sign-out",
  "/welcome",
  "/notifications",
  "/certify",
  "/confirm",
  "/join/success",
];

const DYNAMIC_PREFIXES = [
  "/issuers/",
  "/participants/",
  "/records/",
  "/disclosures/",
  "/verification/receipts/",
  "/demo/",
];

export function normalizePublicPath(pathname: string) {
  if (!pathname) return "/";
  const decoded = pathname.split("?")[0] || "/";
  if (decoded.length > 1 && decoded.endsWith("/")) return decoded.slice(0, -1);
  return decoded;
}

export function absoluteUrl(path: string) {
  if (path === "/") return `${TECRID_ORIGIN}/`;
  return `${TECRID_ORIGIN}${path.startsWith("/") ? path : `/${path}`}`;
}

export function isDynamicPublicTemplate(pathname: string) {
  const path = normalizePublicPath(pathname);
  return DYNAMIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function resolveStaticPublicPage(pathname: string) {
  const path = normalizePublicPath(pathname);
  if (path === "/" || SKIP_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return null;
  if (isDynamicPublicTemplate(path)) return null;
  return STATIC_PUBLIC_PAGES[path] ?? null;
}

export function buildPageStructuredData(page: PublicPageSchema) {
  const url = absoluteUrl(page.path);
  const pageId = `${url}#webpage`;
  const breadcrumbId = `${url}#breadcrumb`;
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": page.type,
        "@id": pageId,
        url,
        name: page.name,
        ...(page.description ? { description: page.description } : {}),
        isPartOf: { "@id": TECRID_WEBSITE_ID },
        breadcrumb: { "@id": breadcrumbId },
      },
      {
        "@type": "BreadcrumbList",
        "@id": breadcrumbId,
        itemListElement: page.crumbs.map((crumb, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: crumb.name,
          item: absoluteUrl(crumb.path),
        })),
      },
    ],
  };
}

export function structuredDataJson(page: PublicPageSchema) {
  return JSON.stringify(buildPageStructuredData(page)).replaceAll("<", "\\u003c");
}
