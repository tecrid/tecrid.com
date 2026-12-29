import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, readdir } from "node:fs/promises";
import test from "node:test";

async function render(path = "/") {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}-${path}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request(`http://localhost${path}`, {
      headers: { accept: "text/html", host: "localhost" },
    }),
    {
      ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
      DB: null,
    },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

async function publicSources(directory = new URL("../app/", import.meta.url)) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!["admin", "dashboard", "api"].includes(entry.name)) files.push(...await publicSources(new URL(`${entry.name}/`, directory)));
    } else if (entry.name.endsWith(".tsx")) files.push(new URL(entry.name, directory));
  }
  return files;
}

test("every public page renders an Atlas body, including empty and unavailable states", async () => {
  const { JSDOM } = await import("jsdom");
  const { Miniflare } = await import("miniflare");
  const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('test')}}", compatibilityDate: "2026-05-22", d1Databases: ["DB"] });
  const bindings = globalThis.__TECRID_WORKER_TEST_BINDINGS__ ||= {};
  const previousDb = bindings.DB;
  try {
    bindings.DB = await mf.getD1Database("DB");
    const migrations = new URL("../drizzle/", import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort()) {
      for (const sql of (await readFile(new URL(file, migrations), "utf8")).split("--> statement-breakpoint").filter(sql => sql.trim())) await bindings.DB.prepare(sql).run();
    }
    const app = new URL("../app/", import.meta.url);
    const sources = await publicSources(app);
    // Inspect all public branches too: signed-in and real-record branches must
    // not reintroduce a legacy body that an anonymous fixture cannot reach.
    for (const file of sources) {
      const source = await readFile(file, "utf8");
      assert.doesNotMatch(source, /\bproduct-page\b/, `${file.pathname} still contains a legacy public body`);
      assert.doesNotMatch(source, /[\u2014\u2013]/, `${file.pathname} contains retired punctuation`);
    }
    assert.doesNotMatch(await readFile(new URL("../lib/demo-records.ts", import.meta.url), "utf8"), /[\u2014\u2013]/);
    const routes = sources.filter(file => file.pathname.endsWith("/page.tsx")).map(file => {
      const relative = file.pathname.slice(app.pathname.length).replace(/\/?page\.tsx$/, "");
      return "/" + relative.replace(/\[[^/]+\]/g, "atlas-missing-fixture");
    });
    routes.push("/join?role=laboratory", "/records/TECRID%C2%B7DEMO-26-HM0001", "/atlas-page-that-does-not-exist");
    for (const path of routes) {
      const response = await render(path);
      if ([302, 303, 307, 308].includes(response.status)) {
        assert.ok(response.headers.get("location"), `${path} retains its existing redirect`);
        continue;
      }
      assert.ok([200, 404].includes(response.status), `${path} returned ${response.status}`);
      const dom = new JSDOM(await response.text());
      const document = dom.window.document;
      assert.ok(document.querySelector(".atlas main#main-content"), `${path} is missing the Atlas shell`);
      assert.equal(document.querySelectorAll("main").length, 1, `${path} must have one main landmark`);
      assert.equal(document.querySelector(".product-page, .product-hero, .why-hero, .role-hero"), null, `${path} rendered the old public body`);
      document.querySelectorAll("script,style,pre,code").forEach(element => element.remove());
      assert.doesNotMatch(document.body.textContent || "", /\bTEC(?:s)?\b|\bregistry\b|[\u2014\u2013]/i, `${path} contains retired public copy`);
      dom.window.close();
    }
  } finally {
    bindings.DB = previousDb;
    await mf.dispose();
  }
});

test("the Atlas not-found page is a 404 with noindex only", async () => {
  const { JSDOM } = await import("jsdom");
  const response = await render("/atlas-page-that-does-not-exist");
  assert.equal(response.status, 404);
  const dom = new JSDOM(await response.text());
  assert.match(dom.window.document.querySelector("main")?.textContent || "", /Page not found/);
  const robots = [...dom.window.document.querySelectorAll('meta[name="robots"]')].map(element => element.content).join(",");
  assert.match(robots, /noindex/);
  assert.doesNotMatch(robots, /nofollow/);
  dom.window.close();
});

test("retired pricing URLs return plain 404 without a redirect", async () => {
  for (const path of ["/pricing", "/pricing/", "/pricing?source=old-link", "/pricing/?source=old-link"]) {
    const response = await render(path);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("location"), null);
    assert.match(response.headers.get("content-type"), /^text\/plain/);
    assert.equal(await response.text(), "Not found");
  }
  const home = await render("/");
  assert.equal(home.status, 200);
  assert.doesNotMatch(await home.text(), /\$2,500|buy\.stripe\.com|Founding Organization/);
});

test("renders the Blue Atlas homepage and omits editor UI for anonymous visitors", async () => {
  const { JSDOM } = await import("jsdom");
  const response = await render();
  assert.equal(response.status, 200);
  const dom = new JSDOM(await response.text(), { url: "https://tecrid.com/" });
  const hero = dom.window.document.querySelector(".atlas-hero");
  assert.ok(hero);
  const copy = hero.querySelector(".atlas-hero-copy");
  assert.ok(copy);
  assert.equal(copy.querySelectorAll("h1").length, 1);
  assert.equal(copy.querySelector("h1").textContent, "Permanentidentifiers forverified lab results.");
  assert.equal(copy.querySelector("h1").innerHTML, "Permanent<br>identifiers for<br><span>verified lab results.</span>");
  assert.equal(copy.querySelector(".atlas-kicker .atlas-dot"), null);
  assert.ok(copy.querySelector(".atlas-lookup input#lookup-home[required]"));
  assert.equal(copy.querySelector(".atlas-lookup button[type=submit]")?.getAttribute("aria-label"), "Look up record");
  assert.equal(copy.querySelector(".atlas-kicker")?.textContent, "AN OPEN AND FREE INITIATIVE OF ICS");
  assert.doesNotMatch(copy.textContent, /Free\. Run by ICS\./);
  assert.equal(copy.querySelector(".atlas-lookup").nextElementSibling.className, "atlas-sample-link");
  assert.equal(dom.window.document.querySelector('.atlas-header .atlas-brand a[href="https://contaminantstandards.com"]'), null);
  assert.ok(dom.window.document.querySelector('.atlas-header .atlas-brand small'));
  assert.ok(dom.window.document.querySelector('.atlas-footer a[href="https://contaminantstandards.com"]'));
  assert.match(dom.window.document.querySelector('.atlas-header .atlas-brand a')?.getAttribute("href") || "", /^\/$/);
  assert.equal(copy.querySelector(".atlas-sample-link")?.getAttribute("href"), "/records/TECRID%C2%B7DEMO-26-HM0001");
  assert.equal(hero.querySelectorAll(".atlas-credential-scene").length, 1);
  assert.match(hero.querySelector(".credential-caption")?.textContent || "", /Illustrative record · fictional data/);
  assert.equal(dom.window.document.querySelectorAll(".atlas-role-list button").length, 6);
  assert.match(dom.window.document.querySelector(".atlas-how").textContent || "", /with access governed by the record’s disclosure settings/);
  assert.equal(dom.window.document.title, "TECRID | Verify a lab report");
  assert.doesNotMatch(dom.window.document.querySelector('meta[name="robots"]')?.getAttribute("content") || "", /noindex|nofollow/i);
  assert.equal(dom.window.document.querySelector(".atlas-process li:nth-child(2) h3")?.textContent, "TECRID verifies");
  assert.equal(dom.window.document.querySelector(".atlas-process li:nth-child(2) p")?.textContent, "TECRID checks the laboratory's signature and preserves the record's version fingerprint.");
  const publicCopy = dom.window.document.querySelector(".atlas")?.textContent || "";
  assert.doesNotMatch(publicCopy, /registry|[—–]/i);
  assert.match(publicCopy, /TECRID does not certify safety/);
  assert.match(publicCopy, /Reported results are not a certification of product safety/);
  assert.doesNotMatch(dom.window.document.body.textContent || "", /edit site/i);
  for (const element of dom.window.document.querySelectorAll("[aria-label], [title], input[value]")) {
    for (const attribute of ["aria-label", "title", "value"]) {
      assert.doesNotMatch(element.getAttribute(attribute) || "", /edit site/i, "Anonymous controls must not expose an editor action");
    }
  }
  dom.window.close();
});

test("renders the TECRID public product", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /aria-label="TECRID home"/);
  assert.match(html, /A TECRID is a free digital receipt for a lab test result/);
  assert.match(html, /Test evidence/);
  assert.match(html, /Different roles/);
  assert.match(html, /TECRID/);
  assert.match(html, /Illustrative record · fictional data/);
  assert.match(html, /Look up a TECRID/);
  assert.match(html, /name="viewport" content="width=device-width, viewport-fit=cover, initial-scale=1"/);
  assert.match(html, /rel="manifest" href="\/manifest.webmanifest"/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="apple-mobile-web-app-title" content="TECRID"/);
  assert.match(html, /\/icons\/tecrid-180.png/);
  assert.match(html, /aria-label="Mobile navigation"/);
  assert.match(html, /Explore a sample record/);
  assert.match(html, /Institute of Contaminant Standards/);
  assert.match(html, /https:\/\/contaminantstandards\.com\/#organization/);
  assert.match(html, /https:\/\/contaminantstandards\.com\/people\/karen-pendergrass#person/);
  assert.match(html, /https:\/\/orcid\.org\/0000-0002-2348-7259/);
  assert.match(html, /https:\/\/tecrid\.com\/#service/);
  assert.doesNotMatch(html, /https:\/\/tecrid\.com\/#ics/);
  assert.match(html, /<meta name="google-site-verification" content="1NWO0uv6B0GJqNBADyugLLo1W4d9dXlJ5T9nEide21Y"/i);
  assert.doesNotMatch(html, /codex-preview|loading skeleton|react-loading-skeleton/i);
});

test("publishes focused search-intent pages, the laboratory go-time pack, and agent-guided setup", async () => {
  const [homeResponse, labsResponse, goTimeResponse, valueResponse, pilotResponse, brandsResponse, recipientsResponse, integrateResponse, sitemapResponse, nav] = await Promise.all([
    render("/"),
    render("/for-laboratories"),
    render("/laboratory-go-time"),
    render("/laboratory-value"),
    render("/laboratory-pilot"),
    render("/for-brands"),
    render("/for-certifiers-retailers"),
    render("/integrate"),
    render("/sitemap.xml"),
    readFile(new URL("../app/site-nav.tsx", import.meta.url), "utf8"),
  ]);
  for (const response of [homeResponse, labsResponse, goTimeResponse, valueResponse, pilotResponse, brandsResponse, recipientsResponse, integrateResponse, sitemapResponse]) assert.equal(response.status, 200);
  const [home, labs, goTime, value, pilot, brands, recipients, integrate, sitemap] = await Promise.all([
    homeResponse.text(), labsResponse.text(), goTimeResponse.text(), valueResponse.text(), pilotResponse.text(), brandsResponse.text(), recipientsResponse.text(), integrateResponse.text(), sitemapResponse.text(),
  ]);
  assert.match(home, /persistent identifier and verification record for laboratory reports/i);
  assert.match(home, /A TECRID is a free digital receipt for a lab test result/i);
  assert.match(home, /Different roles/);
  assert.doesNotMatch(home, /Founding laboratory pilot|Explore VLE QUALIFIED|Apply for HMTc certification|vle\.exchange\/for-suppliers/);
  assert.match(labs, /Stop answering the same report question twice/);
  assert.match(labs, /laboratory report verification/i);
  assert.match(labs, /PDF or Certificate of Analysis is a document, not a TECRID/);
  assert.match(goTime, /If your laboratory says GO tomorrow/);
  assert.match(goTime, /PDF\/COA ≠ TECRID/);
  assert.match(goTime, /TECRID_SANDBOX_KEY/);
  assert.match(goTime, /VLE-SAMPLE-AVO-260812-A/);
  assert.match(goTime, /SHA256_OF_FINAL_TECRID_MARKED_PDF/);
  assert.match(goTime, /contract is sandbox-only today/);
  assert.match(goTime, /VLE QUALIFIED is a separate deterministic outcome/);
  assert.match(goTime, /vle-navy\.vercel\.app\/for-laboratories/);
  assert.match(goTime, /vle\.exchange\/for-laboratories/);
  assert.match(value, /Protect the report after it leaves the laboratory/);
  assert.match(value, /The laboratory keeps paying for a report it already finished/);
  assert.match(pilot, /Five production gates/);
  assert.match(pilot, /An account is not an authenticated issuer/);
  assert.match(brands, /governed evidence portfolio/i);
  assert.match(recipients, /Receive laboratory evidence as data/i);
  assert.match(integrate, /Open the repo/);
  assert.match(integrate, /TECRID-INTEGRATION-REPORT\.md/);
  assert.match(integrate, /Human approval still controls identity, secrets, deployment, and production writes/);
  for (const path of ["for-laboratories", "laboratory-go-time", "laboratory-value", "laboratory-pilot", "for-brands", "for-certifiers-retailers", "integrate"]) {
    assert.match(sitemap, new RegExp(`https:\\/\\/tecrid\\.com\\/${path}`));
  }
});

test("publishes a claim-narrow TECRID FAQ with the VLE diligence boundary", async () => {
  const [faqResponse, sitemapResponse, nav] = await Promise.all([
    render("/faq"),
    render("/sitemap.xml"),
    readFile(new URL("../app/site-nav.tsx", import.meta.url), "utf8"),
  ]);
  assert.equal(faqResponse.status, 200);
  assert.equal(sitemapResponse.status, 200);
  const [faq, sitemap] = await Promise.all([faqResponse.text(), sitemapResponse.text()]);
  assert.match(faq, /TECRID authenticates the provenance and integrity of a laboratory evidence record/);
  assert.match(faq, /A PDF or COA may be source evidence, but it does not become a TECRID/);
  assert.match(faq, /request, sandbox keys, a test call, commercial approval from Karen and counsel, then production issuer credentials/);
  assert.match(faq, /ISO 17025 accreditation with scope fit/);
  assert.match(faq, /VLE requires TECRID-linked evidence/);
  assert.match(faq, /mismatched, revoked, expired, or unverifiable/);
  assert.match(faq, /href="\/for-laboratories"/);
  assert.match(faq, /Payment cannot approve a laboratory.*or purchase credibility/s);
  assert.match(faq, /TECRID is operated by Paleo Certified Inc/);
  assert.doesNotMatch(faq, /commercial parent|registered DBA|January 2010/);
  assert.match(faq, /href="https:\/\/vle\.exchange\/faq"/);
  assert.match(faq, /href="\/laboratory-go-time"/);
  assert.match(faq, /href="\/join"/);
  assert.match(faq, /"@type":"FAQPage"/);
  assert.doesNotMatch(faq, /registration (?:number|#)/i);
  assert.doesNotMatch(faq, /\$2,500|white-glove|Founding Organization|paid support|Workflow, not credibility|implementation support/i);
  assert.match(faq, /Never buys credibility/);
  assert.match(faq, /TECRID is free, and no payment of any kind buys credibility or issuer status/);
  assert.match(faq, /Institute of Contaminant Standards is a trade name of Paleo Certified, Inc\./);
  assert.doesNotMatch(faq, /[↗→←↓]/);
  assert.doesNotMatch(faq, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.match(sitemap, /https:\/\/tecrid\.com\/faq/);
});

test("serves self-hosted fonts under the existing CSP and keeps the trade-name footer", async () => {
  const [homeResponse, faqResponse] = await Promise.all([render("/"), render("/faq")]);
  assert.equal(homeResponse.status, 200);
  assert.equal(faqResponse.status, 200);
  const policy = homeResponse.headers.get("content-security-policy") || "";
  assert.match(policy, /style-src 'self' 'unsafe-inline'/);
  assert.match(policy, /font-src 'self'/);
  for (const html of [await homeResponse.text(), await faqResponse.text()]) {
    assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
    assert.match(html, /Institute of Contaminant Standards is a trade name of Paleo Certified, Inc\./);
    assert.doesNotMatch(html, /[↗→←↓]/);
    assert.doesNotMatch(html, /\$2,500|white-glove|paid support|Workflow, not credibility/i);
  }
  const [atlasCss, localFonts, layout] = await Promise.all([
    readFile(new URL("../app/blue-atlas/atlas.css", import.meta.url), "utf8"),
    readFile(new URL("../app/fonts/local-fonts.css", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(atlasCss, /fonts\.googleapis\.com/);
  assert.match(localFonts, /\/fonts\/dm-sans-latin\.woff2/);
  assert.match(localFonts, /\/fonts\/manrope-latin\.woff2/);
  assert.match(localFonts, /\/fonts\/geist-latin\.woff2/);
  assert.match(localFonts, /\/fonts\/geist-mono-latin\.woff2/);
  assert.doesNotMatch(layout, /next\/font\/google/);
  assert.match(layout, /local-fonts\.css/);
  await access(new URL("../public/fonts/dm-sans-latin.woff2", import.meta.url));
  await access(new URL("../public/fonts/geist-latin.woff2", import.meta.url));
});

test("locks laboratory approval behind evidence, key-control, and conformance gates", async () => {
  const [schema, migration, verificationService, issuerService, dashboardPanel, adminPanel] = await Promise.all([
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0014_spooky_shen.sql", import.meta.url), "utf8"),
    readFile(new URL("../lib/issuer-verification.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/tec.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/issuer-application.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/admin/issuers/review-controls.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(schema, /issuerApplicationDocuments/);
  assert.match(schema, /issuerVerificationChecks/);
  assert.match(schema, /issuerKeyChallenges/);
  assert.match(migration, /issuer_application_documents_no_update/);
  assert.match(migration, /issuer_key_challenges_identity_immutable/);
  assert.match(verificationService, /TECRIDIssuerKeyConformanceChallenge/);
  assert.match(verificationService, /crypto\.subtle\.verify/);
  assert.match(verificationService, /expiresAt/);
  assert.match(verificationService, /key_control/);
  assert.match(verificationService, /conformance/);
  assert.match(issuerService, /Approval is locked until these verification gates pass/);
  assert.match(issuerService, /"identity", "accreditation", "scope", "key_control", "conformance"/);
  assert.match(dashboardPanel, /Upload private evidence/);
  assert.match(dashboardPanel, /Create 15-minute challenge/);
  assert.match(adminPanel, /approvalReady/);
  await assert.doesNotReject(access(new URL("../app/api/issuer-application/evidence/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/issuer-application/key-challenge/verify/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/admin/issuer-applications/[applicationId]/checks/route.ts", import.meta.url)));
});

test("defines TECRID for people, search engines, and AI answer systems", async () => {
  const [response, homeResponse, robotsResponse, sitemapResponse] = await Promise.all([
    render("/what-is-a-tecrid"),
    render("/"),
    render("/robots.txt"),
    render("/sitemap.xml"),
  ]);
  assert.equal(response.status, 200);
  assert.equal(homeResponse.status, 200);
  assert.equal(robotsResponse.status, 200);
  assert.equal(sitemapResponse.status, 200);
  const [html, home, robots, sitemap] = await Promise.all([
    response.text(), homeResponse.text(), robotsResponse.text(), sitemapResponse.text(),
  ]);
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(html);
  const document = dom.window.document;
  const definition = "A TECRID is a tamper-proof receipt for a lab test result.";
  assert.equal(document.querySelector("main h1")?.textContent, definition);
  assert.equal(document.querySelector("main section .atlas-container")?.firstElementChild?.tagName, "H1");
  assert.equal(document.title, definition);
  assert.match(document.querySelector('meta[name="description"]')?.content || "", /A TECRID is a free digital receipt for a lab test result/);
  assert.equal(document.querySelector('meta[property="og:title"]')?.content, definition);
  assert.match(document.querySelector('.atlas-example-tag')?.textContent || "", /Example · fictional data/);
  assert.match(document.querySelector('.atlas-example-tag')?.textContent || "", /TECRID·DEMO-26-HM0001/);
  assert.match(document.querySelector('.atlas-example-tag')?.textContent || "", /No verified laboratory signature is claimed/);
  assert.deepEqual([...document.querySelectorAll('.atlas-tag-proofs h2')].map(el => el.textContent), ["Real", "Unaltered", "Current"]);
  assert.equal(document.querySelectorAll('.atlas-definition-how li').length, 3);
  assert.equal(document.querySelectorAll('.atlas-definition-audiences a').length, 4);
  assert.match(document.querySelector('.atlas-definition-limits')?.textContent || "", /sampling.*safety.*compliance/s);
  assert.match(document.querySelector('.atlas-faq')?.textContent || "", /Is it free\?.*Yes.*Is my data public\?.*No/s);
  assert.doesNotMatch(document.querySelector('main')?.textContent || "", /Test Evidence Credential Record Identifier|DOI|ORCID|Five connections|registered issuer|registry/i);
  dom.window.close();
  assert.match(html, /rel="canonical" href="https:\/\/tecrid\.com\/what-is-a-tecrid"/);
  assert.match(html, /fabricated or altered reports/i);
  assert.match(html, /Authenticity is one part of assessing evidence/i);
  assert.match(html, /Institute of Contaminant Standards/);
  const atlasStyles = await readFile(new URL("../app/blue-atlas/atlas.css", import.meta.url), "utf8");
  assert.match(atlasStyles, /\.atlas-definition/);
  assert.match(atlasStyles, /@media\(max-width:650px\)/);
  assert.match(atlasStyles, /:focus-visible/);
  assert.match(home, /href="\/what-is-a-tecrid"/);

  const siteIdentity = [...home.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
    .map((match) => JSON.parse(match[1]))
    .find((value) => value["@graph"]?.some((item) => item["@type"] === "WebSite"));
  assert.ok(siteIdentity);
  assert.equal(siteIdentity["@graph"].find((item) => item["@type"] === "WebSite").name, "TECRID");

  const structuredData = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
    .map((match) => JSON.parse(match[1]))
    .find((value) => value["@type"] === "DefinedTerm");
  assert.ok(structuredData);
  const term = structuredData;
  assert.equal(term.name, "TECRID");
  assert.match(term.description, /^A TECRID is a free digital receipt for a lab test result/);
  assert.match(robots, /Sitemap: https:\/\/tecrid\.com\/sitemap\.xml/);
  assert.match(robots, /Disallow: \/dashboard\//);
  for (const bot of ["OAI-SearchBot", "PerplexityBot", "Claude-SearchBot"]) {
    assert.match(robots, new RegExp(`User-Agent: ${bot}`));
  }
  const standardDom = new JSDOM(await (await render("/standard")).text());
  const standardNodes = [...standardDom.window.document.querySelectorAll('script[type="application/ld+json"]')]
    .map(script => JSON.parse(script.textContent))
    .flatMap(data => data["@graph"] || [data]);
  assert.ok(standardNodes.some(node => node["@type"] === "BreadcrumbList"), "/standard is missing BreadcrumbList JSON-LD");
  standardDom.window.close();
  assert.match(sitemap, /https:\/\/tecrid\.com\/what-is-a-tecrid/);
  assert.match(sitemap, /https:\/\/tecrid\.com\/badge/);
  assert.doesNotMatch(sitemap, /\/sandbox|\/demo\//);
});

test("publishes a portable, minification-safe TECRID identity mark and email-signature workflow", async () => {
  const [response, nav, sharingClient, participantDirectory, participantRoute, identifierMark] = await Promise.all([
    render("/badge?code=PFND"),
    readFile(new URL("../app/site-nav.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/sharing/sharing-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/participants/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/participants/[issuerCode]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../public/brand/tecrid-id.svg", import.meta.url), "utf8"),
  ]);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Put your TECRID profile where trust begins/);
  assert.match(html, /Email signature builder/);
  assert.match(html, /The badge is a link, not a blanket endorsement/);
  assert.match(html, /https:\/\/tecrid\.com\/participants\/PFND/);
  assert.match(nav, /\/icons\/tecrid\.svg/);
  assert.match(sharingClient, /Copy email-signature HTML/);
  assert.match(sharingClient, /tecrid-profile-badge\.png/);
  assert.match(participantDirectory, /<PageHero className="atlas-participants-hero"/);
  assert.match(participantRoute, /getPublicParticipant/);
  assert.match(participantRoute, /What this profile proves/);
  assert.match(participantRoute, /\/brand\/tecrid-logo\.png/);
  assert.match(identifierMark, /viewBox="0 0 64 64"/);
  assert.match(identifierMark, /fill="#1743E3"/);
  assert.match(identifierMark, /fill="white"/);
  assert.match(identifierMark, /M18 18H46V26H37V42H33V50H27V26H18V18Z/);
  assert.doesNotMatch(identifierMark, /<text|gradient|filter|stroke=/i);
  await assert.doesNotReject(access(new URL("../public/brand/tecrid-id.svg", import.meta.url)));
  await assert.doesNotReject(access(new URL("../public/brand/tecrid-id.png", import.meta.url)));
  await assert.doesNotReject(access(new URL("../public/brand/tecrid-profile-badge.svg", import.meta.url)));
  await assert.doesNotReject(access(new URL("../public/brand/tecrid-profile-badge.png", import.meta.url)));
});

test("renders email-first free signup and API documentation", async () => {
  const [join, developersResponse] = await Promise.all([
    readFile(new URL("../app/join/page.tsx", import.meta.url), "utf8"),
    render("/developers"),
  ]);
  assert.equal(developersResponse.status, 200);
  const developers = await developersResponse.text();
  assert.doesNotMatch(join, /Founding Organization|\$2,500|buy\.stripe\.com|white-glove|locked_prefilled_email/);
  assert.match(join, /Start with your email/);
  assert.match(join, /EmailSignInForm/);
  assert.match(join, /parseRole/);
  assert.match(developers, /TECRID API/);
  assert.match(developers, /Open the repository/);
  assert.match(developers, /TECRID Connect/);
  assert.match(developers, /POST \/api\/v1\/credentials/);
  assert.match(developers, /Bearer keys/);
  assert.match(developers, /https:\/\/tecrid\.com\/developers#documentation/);
  assert.match(developers, /github\.com\/tecrid\/tecrid-specification/);
});

test("publishes privacy boundaries that match controlled TECRID workflows", async () => {
  const [response, footer, onboarding, intake, join, issuerApplication, foundingLaunch] = await Promise.all([
    render("/privacy"),
    readFile(new URL("../app/site-nav.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/dashboard-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/reports/new/report-intake-form.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/join/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/issuer-application.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/founding/founding-launch-form.tsx", import.meta.url), "utf8"),
  ]);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Private by default/);
  assert.match(html, /A private TECRID cannot be turned into a public record by a requester/);
  assert.match(html, /strict confidentiality rules/i);
  assert.match(html, /global trend analysis/i);
  assert.match(html, /pseudonymized, de-identified, or aggregated data/i);
  assert.match(html, /does not sell confidential evidence/i);
  assert.match(html, /does not use private laboratory reports or controlled findings to train a general-purpose/i);
  assert.match(html, /valid compulsory process/i);
  assert.match(html, /does not change a private TECRID.*disclosure settings/i);
  assert.match(html, /human review/i);
  assert.doesNotMatch(html, /cannot be compelled|never disclose under any circumstance/i);
  for (const source of [footer, intake, join, issuerApplication, foundingLaunch]) assert.match(source, /href="\/privacy"/);
});

test("keeps durable infrastructure, proof enforcement, and production metadata wired", async () => {
  const [hosting, schema, service, migration, proofMigration, intakeMigration, releaseMigration, foundingMigration, intakeService, layout, packageJson] = await Promise.all([
    readFile(new URL("../.openai/hosting.json", import.meta.url), "utf8"),
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/tec.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0001_nosy_gressill.sql", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0002_clumsy_princess_powerful.sql", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0003_dapper_ultimatum.sql", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0004_polite_corsair.sql", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0005_smiling_exodus.sql", import.meta.url), "utf8"),
    readFile(new URL("../lib/legacy-reports.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);
  assert.match(hosting, /"d1": "DB"/);
  assert.match(hosting, /"r2": "DOCUMENTS"/);
  assert.match(schema, /billingEvents/);
  assert.match(schema, /credentialResults/);
  assert.match(schema, /credentialVersions/);
  assert.match(schema, /issuerApplications/);
  assert.match(schema, /issuerSignature/);
  assert.match(schema, /legacyReports/);
  assert.match(schema, /legacyReportEvents/);
  assert.match(schema, /foundingOnboarding/);
  assert.match(service, /Ed25519/);
  assert.match(service, /crypto\.subtle\.verify/);
  assert.match(service, /TECRID·/);
  assert.match(migration, /DELETE FROM `credentials` WHERE `identifier` = 'TEC·GLP-26-7F3A92'/);
  assert.match(proofMigration, /credential_versions_no_update/);
  assert.match(proofMigration, /credential_versions_no_delete/);
  assert.match(intakeMigration, /legacy_report_source_immutable/);
  assert.match(intakeMigration, /legacy_report_events_no_update/);
  assert.match(releaseMigration, /released_at/);
  assert.match(foundingMigration, /founding_onboarding/);
  assert.match(intakeService, /sourceSha256/);
  assert.match(intakeService, /legacy_report_confirmation/);
  assert.match(intakeService, /ready_for_signature/);
  assert.match(intakeService, /confirmationTokenHash/);
  assert.match(service, /verifyStoredProof/);
  assert.match(service, /signedPayload/);
  assert.match(service, /checkout\.session\.async_payment_succeeded/);
  assert.match(service, /paymentConfirmed/);
  assert.match(layout, /TECRID \| Verify a lab report/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
  await assert.doesNotReject(access(new URL("../drizzle/0000_narrow_vengeance.sql", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/v1/health/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/v1/credentials/canonicalize/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/v1/credentials/[identifier]/versions/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/standard/page.tsx", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/legacy-reports/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/legacy-reports/[reportId]/document/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/confirm/[token]/page.tsx", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/dashboard/founding/page.tsx", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/api/founding-onboarding/route.ts", import.meta.url)));
  await assert.doesNotReject(access(new URL("../app/admin/founding/page.tsx", import.meta.url)));
  await assert.doesNotReject(access(new URL("../public/og.png", import.meta.url)));
  await assert.doesNotReject(access(new URL("../dist/server/index.js", import.meta.url)));
});

test("explains and exposes the honest historical-report intake path", async () => {
  const response = await render("/submit-report");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /A PDF can begin the process/);
  assert.match(html, /Submission is not verification/);
  assert.match(html, /Start private intake/);
  assert.match(html, /Laboratory signed/);
  assert.doesNotMatch(html, /automatically verified|instant verification/i);
});

test("resolves a reserved sample TECRID without asserting laboratory authority", async () => {
  const [demoResponse, recordResponse, apiResponse] = await Promise.all([
    render("/demo"),
    render("/records/TECRID%C2%B7DEMO-26-HM0001"),
    render("/api/v1/credentials/TECRID%C2%B7DEMO-26-HM0001"),
  ]);
  assert.equal(demoResponse.status, 200);
  assert.equal(recordResponse.status, 200);
  assert.equal(apiResponse.status, 200);
  const [demo, record, api] = await Promise.all([
    demoResponse.text(), recordResponse.text(), apiResponse.json(),
  ]);
  assert.match(demo, /reserved sample namespace/i);
  assert.match(demo, /no production TECRID/i);
  assert.match(record, /Results, as issued/);
  assert.match(record, /Fictional sample · Version/);
  assert.match(record, /No live laboratory signature or production authority is asserted/);
  assert.match(record, /ATL-COCOA-340/);
  assert.match(record, /DEMO-CP-0826/);
  assert.match(record, /DEMO-SMP-260821-04/);
  assert.match(record, /Aug(?:ust)? 21, 2026/);
  assert.match(record, /Aug(?:ust)? 22, 2026/);
  assert.match(record, /Aug(?:ust)? 23, 2026/);
  assert.match(record, /Original demonstration report/);
  assert.match(record, /Open PDF/);
  assert.equal(api.tecrid, "TECRID·DEMO-26-HM0001");
  assert.equal(api.sample, true);
  assert.equal(api.productionAuthority, false);
  assert.equal(api.subject.sku, "ATL-COCOA-340");
  assert.equal(api.subject.lotNumber, "DEMO-CP-0826");
  assert.equal(api.subject.sampleId, "DEMO-SMP-260821-04");
  assert.equal(api.report.reportNumber, "DEMO-NS-260823-01");
  assert.equal(api.report.orderNumber, "DEMO-ORD-0821");
  assert.equal(api.report.testNumber, "DEMO-TST-260821-04");
  assert.equal(api.timeline.receivedAt, "2026-08-21");
  assert.equal(api.timeline.testedAt, "2026-08-22");
  assert.equal(api.timeline.releasedAt, "2026-08-23");
  assert.equal(api.results.length, 8);
  assert.equal(api.results.find((row) => row.analyte === "Chromium(VI)").qualifier, "less_than");
  assert.equal(api.sourceDocument.publicPath, "/demo/northstar-demo-heavy-metals-report.pdf");
  const sourcePdf = await readFile(new URL("../public/demo/northstar-demo-heavy-metals-report.pdf", import.meta.url));
  assert.equal(createHash("sha256").update(sourcePdf).digest("hex"), api.sourceDocument.sha256);
  assert.equal(api.integrity.issuerSignatureVerified, false);
  assert.equal(
    createHash("sha256").update(api.versions[0].canonicalPayload).digest("hex"),
    api.integrity.fingerprint,
  );
  assert.doesNotMatch(`${demo}${record}`, /Issuer signature verified/);
});

test("renders an isolated fictional lab and two complete dummy findings", async () => {
  const [labResponse, metalsResponse, avocadoResponse] = await Promise.all([
    render("/demo/lab"),
    render("/demo/heavy-metals"),
    render("/demo/avocado-oil"),
  ]);
  assert.equal(labResponse.status, 200);
  assert.equal(metalsResponse.status, 200);
  assert.equal(avocadoResponse.status, 200);
  const [lab, metals, avocado] = await Promise.all([
    labResponse.text(), metalsResponse.text(), avocadoResponse.text(),
  ]);
  assert.match(lab, /Northstar Laboratory Demonstration/);
  assert.match(lab, /Not a verified laboratory/);
  for (const analyte of ["Lead", "Mercury", "Arsenic", "Cadmium", "Nickel", "Aluminum", "Chromium[(]VI[)]", "Tin"]) {
    assert.match(metals, new RegExp(analyte));
  }
  assert.match(metals, /Every value is invented/);
  assert.match(avocado, /100% refined avocado oil/);
  assert.match(avocado, /non-avocado vegetable-oil contribution/);
  assert.match(avocado, /UC Davis/);
  assert.doesNotMatch(`${lab}${metals}${avocado}`, /Issuer signature verified/);
});

test("renders a multi-party portal with personal sandbox and API-key boundaries", async () => {
  const [response, laboratoryResponse, route, vleRoute, vleContract, page, sessionRoute, keyRoute, schema, migration] = await Promise.all([
    render("/sandbox"),
    render("/sandbox?role=laboratory&section=integrations"),
    readFile(new URL("../app/api/sandbox/v1/scenario/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/sandbox/v1/vle-evidence/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/vle-sandbox-evidence.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/sandbox/sandbox-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/sandbox/session/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/sandbox/keys/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0006_dark_micromacro.sql", import.meta.url), "utf8"),
  ]);
  assert.equal(response.status, 200);
  assert.equal(laboratoryResponse.status, 200);
  const html = await response.text();
  const laboratoryHtml = await laboratoryResponse.text();
  assert.match(html, /Run the workflow from every side/);
  assert.match(html, /Atlas Pantry/);
  assert.match(html, /Northstar Analytical/);
  assert.match(html, /ICS Certification/);
  assert.match(html, /Third-party certifier/);
  assert.match(page, /Who may receive this SKU/);
  assert.match(html, /Organization portal/);
  assert.match(html, /API console/);
  assert.match(html, /API &amp; integrations/);
  assert.match(html, /Organization settings/);
  assert.match(html, /Sign in to preserve progress/);
  assert.match(laboratoryHtml, /initialRole[^\n]+laboratory/);
  assert.match(laboratoryHtml, /initialSection[^\n]+integrations/);
  assert.match(route, /authenticateSandboxApiRequest/);
  assert.match(route, /productionAuthority: false/);
  assert.match(page, /tec_sandbox_/);
  assert.match(page, /vle-evidence\?tecridId/);
  assert.match(page, /Only its one-way hash is stored/);
  assert.match(vleRoute, /sandbox_api_key_required/);
  assert.match(vleRoute, /buildVleSandboxEvidence/);
  assert.match(vleContract, /expectedSampleCode !== VLE_SANDBOX_SAMPLE_CODE/);
  assert.match(vleContract, /CANDIDATE_NOT_PRODUCTION/);
  assert.match(vleContract, /productionAuthority: false/);
  assert.match(vleContract, /doesNotProve/);
  assert.match(sessionRoute, /getChatGPTUser/);
  assert.match(keyRoute, /createSandboxApiKey/);
  assert.match(schema, /sandboxSessions/);
  assert.match(schema, /sandboxApiKeys/);
  assert.match(migration, /CREATE TABLE `sandbox_sessions`/);
  assert.match(migration, /CREATE TABLE `sandbox_api_keys`/);
  assert.doesNotMatch(`${sessionRoute}${keyRoute}`, /productionAuthority:\s*true/);
});

test("wires controller-gated evidence routing for certifiers, retailers, and government", async () => {
  const [schema, migration, bindingMigration, service, tec, certification, sandboxService, sandboxPage, dashboardPage, dashboardClient, browserRequestRoute, browserGrantRoute, browserAuthorizationRoute, apiRoute, issuanceRoute, developersResponse] = await Promise.all([
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0010_nebulous_old_lace.sql", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0011_chemical_ender_wiggin.sql", import.meta.url), "utf8"),
    readFile(new URL("../lib/evidence-routing.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/tec.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/certification.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/sandbox.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/sandbox/sandbox-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/evidence-routing/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/evidence-routing/routing-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/evidence-routing/requests/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/evidence-routing/grants/[grantId]/revoke/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/evidence-routing/authorizations/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/routing/deliveries/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/credentials/route.ts", import.meta.url), "utf8"),
    render("/developers"),
  ]);

  for (const table of ["evidenceRequests", "evidenceAccessGrants", "routingAuthorizations", "evidenceDeliveries"]) {
    assert.match(schema, new RegExp(table));
  }
  assert.match(schema, /certifierDeliveryStatus/);
  assert.match(schema, /retailerDeliveryStatus/);
  assert.match(migration, /evidence_requests_scope_immutable/);
  assert.match(migration, /evidence_grants_scope_immutable/);
  assert.match(migration, /evidence_deliveries_no_update/);
  assert.match(migration, /routing_authorizations_identity_immutable/);
  assert.match(migration, /PRAGMA optimize/);
  assert.match(bindingMigration, /ADD `product_sku`/);
  assert.match(bindingMigration, /PRAGMA optimize/);
  assert.match(service, /RECIPIENT_TYPES.*certification_body.*retailer.*government/s);
  assert.match(service, /CONTROLLER_TYPES.*brand.*supplier/s);
  assert.match(service, /cannot approve broader access/i);
  assert.match(service, /cannot widen a one-time request to future delivery/i);
  assert.match(service, /subset of the requested analytes/i);
  assert.match(service, /tokenHash: await sha256\(plainTextToken\)/);
  assert.match(service, /laboratoryOrganizationId && record\.authorization\.laboratoryOrganizationId/);
  assert.match(service, /eq\(evidenceAccessGrants\.status, "active"\)/);
  assert.match(service, /snapshotFingerprint = await sha256\(snapshotJson\)/);
  assert.match(service, /signed productSku does not match this routing authorization/);
  assert.match(service, /coverageState: missingAnalytes\.length \? "incomplete" : "complete"/);
  assert.match(service, /the registry does not infer a passing result/i);
  assert.match(service, /deliveryMode === "one_time"/);
  assert.match(tec, /Controlled-result issuance requires a current routing authorization/);
  assert.match(tec, /Controlled-result issuance requires productSku/);
  assert.match(tec, /resultsControlled \? \[\]/);
  assert.match(tec, /canonicalPayload: null/);
  assert.match(tec, /signedPayload: null/);
  assert.match(certification, /controlled findings require an evidence delivery grant/);
  assert.match(sandboxService, /No active recipient has an undelivered grant/);
  assert.match(sandboxPage, /ICS Certification/);
  assert.match(sandboxPage, /Approve certifier request/);
  assert.match(sandboxPage, /Revoke future delivery/);
  assert.match(sandboxPage, /invented sandbox values/);
  assert.match(dashboardPage, /Approve or revoke who can receive evidence/);
  assert.match(dashboardClient, /Approve/);
  assert.match(dashboardClient, /Revoke/);
  assert.match(dashboardClient, /No access decisions yet/);
  for (const route of [browserRequestRoute, browserGrantRoute, browserAuthorizationRoute]) {
    assert.match(route, /rejectCrossOriginWrite/);
    assert.match(route, /getChatGPTUser/);
  }
  assert.match(apiRoute, /authenticateApiRequest/);
  assert.match(apiRoute, /routeExistingCredential/);
  assert.match(issuanceRoute, /controlledRoutingAuthorized/);
  assert.match(issuanceRoute, /productSku must match the SKU bound/);
  assert.match(issuanceRoute, /deliverCredentialWithAuthorization/);
  const developers = await developersResponse.text();
  assert.match(developers, /CONTROLLED ROUTING/);
  assert.match(developers, /POST \/api\/v1\/routing\/deliveries/);
  assert.match(developers, /receive routed evidence/i);
});

test("wires two-pass report marking, controller receipts, legacy API intake, and source-linked insights", async () => {
  const [schema, migration, issuance, routing, reservationRoute, finalizeRoute, legacyRoute, insights, insightsRoute, dashboard, routingPage, developers] = await Promise.all([
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0012_purple_runaways.sql", import.meta.url), "utf8"),
    readFile(new URL("../lib/report-issuance.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/evidence-routing.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/report-reservations/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/report-reservations/[reservationId]/finalize/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/legacy-reports/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/insights.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/insights/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/insights/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/evidence-routing/routing-client.tsx", import.meta.url), "utf8"),
    render("/developers"),
  ]);
  for (const table of ["reportReservations", "controllerEvidenceReceipts", "organizationNotifications"]) assert.match(schema, new RegExp(table));
  assert.match(migration, /controller_evidence_receipts_no_update/);
  assert.match(migration, /report_reservations_identity_immutable/);
  assert.match(migration, /report_reservations_no_delete/);
  assert.match(migration, /PRAGMA optimize/);
  assert.match(issuance, /Reserve a new TECRID and render the report again/);
  assert.match(issuance, /SHA-256 fingerprint and filename of the final TECRID-marked PDF/);
  assert.match(issuance, /reservedIdentifier: reservation\.identifier/);
  assert.match(issuance, /sourceSystem must be generic, labware, labvantage, or starlims/);
  assert.match(routing, /controllerEvidenceReceipts/);
  assert.match(routing, /Full controller receipt|includeControlledResults: true/);
  assert.match(routing, /organizationNotifications/);
  assert.match(reservationRoute, /authenticateApiRequest/);
  assert.match(finalizeRoute, /finalizeReportTecrid/);
  assert.match(legacyRoute, /createLegacyReportForApi/);
  assert.match(insightsRoute, /getEvidenceInsightsForOrganization/);
  assert.match(insights, /descriptive portfolio summaries/);
  assert.match(insights, /latestTecrid/);
  assert.match(dashboard, /Every source remains resolvable/);
  assert.match(routingPage, /Revoke stops future delivery/);
  const developerHtml = await developers.text();
  assert.match(developerHtml, /Reserve\. Render\. Fingerprint\. Sign\. Finalize/);
  assert.match(developerHtml, /POST \/api\/v1\/report-reservations/);
  assert.match(developerHtml, /GET \/api\/v1\/insights/);
  assert.match(developerHtml, /not vendor-certified integrations/i);
  assert.match(developerHtml, /Outbound email is not yet a production claim/);
  await assert.doesNotReject(access(new URL("../public/downloads/tecrid-connect.zip", import.meta.url)));
});

test("renders the disclosure-operations wedge as workflow rather than an unproven savings claim", async () => {
  const response = await render("/demo/disclosure-operations");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /One laboratory file/);
  assert.match(html, /Production aggregates/);
  assert.match(html, />12</);
  assert.match(html, />11</);
  assert.match(html, /Mercury result missing/);
  assert.match(html, /People review the exception/);
  assert.match(html, /workflow math, not a claimed customer result/i);
  assert.match(html, /brand records stay distinct from laboratory-issued TECRIDs/i);
  assert.doesNotMatch(html, /10x guaranteed|compliance guaranteed/i);
});

test("wires durable disclosure intake, publication gates, public JSON, and honest authority labels", async () => {
  const [schema, migration, service, dashboard, client, importRoute, publishRoute, publicRoute, publicFeedRoute, publicPage, template] = await Promise.all([
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0007_lovely_phalanx.sql", import.meta.url), "utf8"),
    readFile(new URL("../lib/disclosures.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/disclosures/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/disclosures/disclosure-operations-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/disclosures/import/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/disclosures/[batchId]/publish/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/public/disclosures/[organizationSlug]/[batchId]/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/public/disclosures/[organizationSlug]/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/disclosures/[organizationSlug]/[batchId]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../public/templates/ab899-production-aggregate-template.csv", import.meta.url), "utf8"),
  ]);
  for (const table of ["disclosureProducts", "disclosureImports", "disclosureImportRows", "disclosureBatches", "disclosureResults"]) {
    assert.match(schema, new RegExp(table));
  }
  assert.match(migration, /PRAGMA optimize/);
  assert.match(service, /REQUIRED_DISCLOSURE_ANALYTES/);
  for (const analyte of ["Lead", "Cadmium", "Arsenic", "Mercury"]) assert.match(service, new RegExp(analyte));
  assert.match(service, /source_sha256 must be a 64-character SHA-256 digest/);
  assert.match(service, /Publication is blocked until/);
  assert.match(service, /representation: record\.batch\.labConfirmed \? "laboratory_confirmed" : "brand_disclosure"/);
  assert.match(service, /Disclosure is not a safety or legal-compliance determination|not a safety or legal-compliance determination/i);
  assert.match(dashboard, /One source file/);
  assert.match(client, /Validate and stage/);
  assert.match(client, /Brand disclosure published\. This did not create a laboratory-issued TECRID/);
  assert.match(importRoute, /rejectCrossOriginWrite/);
  assert.match(publishRoute, /publishDisclosureBatch/);
  assert.match(publicRoute, /publicDisclosureDocument/);
  assert.match(publicFeedRoute, /publicDisclosureFeedDocument/);
  assert.match(publicFeedRoute, /format.*csv/);
  assert.match(publicFeedRoute, /Regulator|regulator|disclosures\.csv/);
  assert.match(publicPage, /Brand disclosure · laboratory confirmation pending/);
  assert.match(publicPage, /Suggested citation/);
  assert.match(template, /lead_ppb.*cadmium_ppb.*arsenic_ppb.*mercury_ppb/);
});

test("renders public verification and an honest laboratory dispute demonstration", async () => {
  const [verifyResponse, demoResponse, client, service] = await Promise.all([
    render("/verify"),
    render("/demo/lab-defense"),
    readFile(new URL("../app/verify/verification-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../lib/lab-defense.ts", import.meta.url), "utf8"),
  ]);
  assert.equal(verifyResponse.status, 200);
  assert.equal(demoResponse.status, 200);
  const [verify, demo] = await Promise.all([verifyResponse.text(), demoResponse.text()]);
  assert.match(verify, /A source you can check/);
  assert.match(verify, /document is not uploaded/i);
  assert.match(verify, /Identity and integrity/);
  assert.match(client, /crypto\.subtle\.digest/);
  assert.match(client, /documentSha256: fingerprint/);
  assert.doesNotMatch(client, /FormData|body:\s*file/);
  assert.match(service, /This comparison identifies compatibility and missing context/);
  assert.match(service, /does not determine which laboratory is correct/);
  assert.match(service, /Resolver samples cannot become evidence cases/);
  assert.match(demo, /Stop arguing over/);
  assert.match(demo, /does not declare a winner/i);
  assert.match(demo, /workflow logic, not a claimed customer result/i);
});

test("wires append-only certification intake by share link, CSV, and scoped API", async () => {
  const [schema, migration, manifestMigration, service, apiRoute, browserRoute, manifestRoute, consolePage, submitPage, developers, template] = await Promise.all([
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0008_lazy_shinko_yamashiro.sql", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0009_puzzling_midnight.sql", import.meta.url), "utf8"),
    readFile(new URL("../lib/certification.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/certification/submissions/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/certification/submit/[token]/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/certification/intakes/[intakeId]/manifest/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/certification/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/certify/[token]/page.tsx", import.meta.url), "utf8"),
    render("/developers"),
    readFile(new URL("../public/templates/certification-tecrid-intake.csv", import.meta.url), "utf8"),
  ]);
  for (const table of ["certificationPrograms", "certificationIntakes", "certificationIntakeItems", "verificationChecks", "disputeCases"]) assert.match(schema, new RegExp(table));
  assert.match(migration, /certification_intakes_no_update/);
  assert.match(migration, /certification_intake_items_no_delete/);
  assert.match(migration, /verification_checks_no_update/);
  assert.match(migration, /dispute_evidence_immutable/);
  assert.match(migration, /PRAGMA optimize/);
  assert.match(manifestMigration, /manifest_json/);
  assert.match(manifestMigration, /PRAGMA optimize/);
  assert.match(service, /apiTokenHash: await sha256\(plainTextApiToken\)/);
  assert.match(service, /sample TECRIDs have no production authority/);
  assert.match(service, /issuing laboratory is not verified/);
  assert.match(service, /issuer signature is not verified/);
  assert.match(service, /current fingerprint could not be recomputed/);
  assert.match(service, /current row and version history are inconsistent/);
  assert.match(service, /snapshotFingerprint/);
  assert.match(service, /const manifestFingerprint = await sha256\(manifestJson\)/);
  assert.match(apiRoute, /authenticateCertificationIntakeRequest/);
  assert.match(browserRoute, /rejectCrossOriginWrite/);
  assert.match(browserRoute, /getChatGPTUser/);
  assert.match(manifestRoute, /new Response\(record\.intake\.manifestJson/);
  assert.match(consolePage, /Receive evidence by ID/);
  assert.match(submitPage, /Submit a CSV of identifiers/);
  assert.match(await developers.text(), /POST \/api\/v1\/certification\/submissions/);
  assert.match(template, /^tecrid/m);
});

test("wires recipient-bound evidence codes, opt-in participants, and safe result projection", async () => {
  const [schema, migration, sharing, dashboard, participants, redeemRoute, invitationRoute, developers] = await Promise.all([
    readFile(new URL("../db/schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../drizzle/0013_nosy_chamber.sql", import.meta.url), "utf8"),
    readFile(new URL("../lib/sharing.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/sharing/sharing-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/participants/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/v1/share-codes/redeem/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/laboratory-invitations/route.ts", import.meta.url), "utf8"),
    render("/developers"),
  ]);
  for (const table of ["participantProfiles", "evidenceShareCodes", "evidenceShareRedemptions", "laboratoryInvitations"]) {
    assert.match(schema, new RegExp(table));
  }
  assert.match(migration, /share_codes_identity_immutable/);
  assert.match(migration, /share_redemptions_no_update/);
  assert.match(migration, /share_redemptions_no_delete/);
  assert.match(migration, /Paleo Foundation/);
  assert.match(migration, /Heavy Metal Tested & Certified/);
  assert.match(sharing, /recipientOrganizationId/);
  assert.match(sharing, /payloadWithheld/);
  assert.match(sharing, /signedPayload: null/);
  assert.match(sharing, /status: "redeemed"/);
  assert.match(sharing, /portfolio/);
  assert.match(dashboard, /current portfolio/i);
  assert.match(dashboard, /Selected SKUs/);
  assert.match(dashboard, /one-time bearer credential/i);
  assert.match(participants, /What the directory proves/);
  assert.match(redeemRoute, /redeemEvidenceShareCode/);
  assert.match(invitationRoute, /createLaboratoryInvitation/);
  const developerHtml = await developers.text();
  assert.match(developerHtml, /POST \/api\/v1\/share-codes\/redeem/);
  assert.match(developerHtml, /github\.com\/tecrid\/tecrid-connect/);
});

test("gives authenticated organizations a role-aware workspace shell and a real settings destination", async () => {
  const [layout, sidebar, dashboard, settings, application] = await Promise.all([
    readFile(new URL("../app/dashboard/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/workspace-sidebar.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/settings/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard/issuer-application.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(layout, /getChatGPTUser/);
  assert.match(layout, /getDashboardData/);
  assert.match(layout, /WorkspaceSidebar/);
  assert.match(sidebar, /usePathname/);
  assert.match(sidebar, /aria-current/);
  assert.match(sidebar, /roleNavigation/);
  assert.doesNotMatch(sidebar, /workspace-mobile-nav|Laboratory launch|secondary/);
  assert.match(dashboard, /simple-primary-actions/);
  assert.doesNotMatch(dashboard, /dashboard-workflow-grid|billing-panel|dashboard-summary/);
  assert.match(settings, /robots: \{ index: false/);
  assert.match(settings, /ApiKeyPanel/);
  assert.match(application, /id="laboratory-verification"/);
});

test("public marketing pages declare their own self-referencing canonical", async () => {
  // Rendered: pages that do not need the D1 binding in the local Node harness.
  const paths = ["/why", "/verify", "/submit-report", "/privacy"];
  const responses = await Promise.all(paths.map((path) => render(path)));
  for (const [index, response] of responses.entries()) {
    const path = paths[index];
    assert.equal(response.status, 200, path);
    const html = await response.text();
    const canonicals = [...html.matchAll(/<link rel="canonical" href="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(canonicals, [`https://tecrid.com${path}`], path);
  }
  // D1-backed pages (cloudflare: imports cannot load under plain Node): assert the declared metadata.
  for (const path of ["/issuers", "/participants", "/join"]) {
    const source = await readFile(new URL(`../app${path}/page.tsx`, import.meta.url), "utf8");
    assert.ok(source.includes(`alternates: { canonical: "https://tecrid.com${path}" }`), path);
  }
  const home = await (await render("/")).text();
  assert.match(home, /<link rel="canonical" href="https:\/\/tecrid\.com\/?"/);
  const sitemap = await (await render("/sitemap.xml")).text();
  assert.doesNotMatch(sitemap, /https:\/\/tecrid\.com\/pricing/);
});

test("all eight Kasandrinos report views expose source metadata while keeping findings gated", async () => {
 const reports=JSON.parse(await readFile(new URL('../lib/sample-lab-reports.json',import.meta.url),'utf8'));
 const details=JSON.parse(await readFile(new URL('../lib/sample-lab-report-details.json',import.meta.url),'utf8'));
 for(const r of reports){
  const response=await render('/records/'+encodeURIComponent(r.testIdentifier));assert.equal(response.status,200);
  const html=await response.text();assert.match(html,/Actual report\. TEST digital card\./);assert(html.includes(r.reportNumber));assert(html.includes(details[r.reportNumber].method));assert(html.includes('Order '+details[r.reportNumber].orderNumber)||html.includes(details[r.reportNumber].orderNumber));assert.match(html,/report-panel-title/);assert.match(html,/Digital TECRID card/);assert.doesNotMatch(html,/Open original PDF|Request PDF|View results and original PDF/);assert.match(html,/Not signed by Light Labs/);assert.match(html,/Protected · Kasandrinos approval required/);
  assert.doesNotMatch(html,/cindy@|lev@|cdn\.shopify\.com|In-spec|<td[^>]*>ND<\/td>/);
  assert.deepEqual(Object.keys(details[r.reportNumber]).sort(),['analytes','assay','customer','location','method','orderNumber','receivedAt','servingSize','sourceBytes','sourcePageCount','sourceSha256'].sort());
 }
 assert.equal(details['43297'].analytes.length,1);assert.equal(details['43296'].analytes.length,23);
});

test("publishes the exact earlier-attempts article with discovery and search metadata", async () => {
  const { JSDOM } = await import("jsdom");
  const path = "/learn/why-earlier-attempts-fell-short";
  const source = await readFile(new URL("./fixtures/article-v2.md", import.meta.url), "utf8");
  const response = await render(path);
  assert.equal(response.status, 200);
  const dom = new JSDOM(await response.text());
  const doc = dom.window.document;
  const originalBlocks = source.trim().split(/\n\n/);
  const plain = value => value.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  assert.equal(doc.querySelector("article h1").textContent, originalBlocks[0].slice(2));
  const expectedBlocks = originalBlocks.slice(1).flatMap(block =>
    block.startsWith("- ") ? block.split("\n").map(line => plain(line.slice(2))) : [plain(block.replace(/^## /, ""))]);
  const renderedBlocks = [...doc.querySelectorAll(".atlas-article-copy > p, .atlas-article-copy > h2, .atlas-article-sources > li")].map(el => el.textContent);
  assert.equal(renderedBlocks.at(-1), "This page is general information, not legal advice.");
  assert.deepEqual(renderedBlocks.slice(0, -1), expectedBlocks);
  const originalLinks = [...source.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map(match => [match[1], match[2]]);
  assert.deepEqual([...doc.querySelectorAll(".atlas-article-copy a")].map(a => [a.textContent, a.getAttribute("href")]), originalLinks);
  assert.equal(doc.querySelectorAll(".atlas-article-sources li").length, 10);
  assert.doesNotMatch(doc.querySelector(".atlas").textContent, /registry|[—–]/i);
  assert.equal(doc.querySelector('link[rel="canonical"]').getAttribute("href"), `https://tecrid.com${path}`);
  assert.ok(doc.querySelector('meta[name="description"]').getAttribute("content"));
  assert.doesNotMatch(doc.querySelector('meta[name="robots"]').getAttribute("content"), /noindex|nofollow/);
  const article = [...doc.querySelectorAll('script[type="application/ld+json"]')].map(script => JSON.parse(script.textContent)).find(data => data["@type"] === "Article");
  assert.equal(article.headline, originalBlocks[0].slice(2));
  assert.equal(article.author.name, "Institute of Contaminant Standards");
  assert.equal(article.author["@type"], "Organization");
  assert.equal(article.mainEntityOfPage, `https://tecrid.com${path}`);
  assert.ok(doc.title.length <= 60, `learn title is ${doc.title.length} chars`);
  assert.ok((doc.querySelector('meta[name="description"]')?.getAttribute("content") || "").length <= 155);
  assert.doesNotMatch(doc.title, /[\u2013\u2014]/);
  assert.doesNotMatch(doc.querySelector('meta[name="description"]')?.getAttribute("content") || "", /[\u2013\u2014]/);
  const learnGraph = [...doc.querySelectorAll('script[type="application/ld+json"]')].map(script => JSON.parse(script.textContent));
  const learnNodes = learnGraph.flatMap(data => data["@graph"] || [data]);
  assert.ok(learnNodes.some(node => node["@type"] === "BreadcrumbList"), "learn article is missing BreadcrumbList JSON-LD");
  assert.ok(learnNodes.some(node => node["@type"] === "WebPage"), "learn article is missing WebPage JSON-LD");
  dom.window.close();
  for (const entry of ["/", "/what-is-a-tecrid"]) {
    const entryDom = new JSDOM(await (await render(entry)).text());
    assert.equal(entryDom.window.document.querySelector(`a[href="${path}"]`).textContent, "Read: what earlier attempts ran into");
    entryDom.window.close();
  }
  assert.match(await (await render("/sitemap.xml")).text(), /https:\/\/tecrid.com\/learn\/why-earlier-attempts-fell-short/);
});

 test("magic-link scanner GET is uncached, unindexed and offers one explicit sign-in button", async () => {
  const {JSDOM} = await import("jsdom");
  const response = await render("/sign-in/confirm?token=scanner-fixture&callbackURL=%2Fdashboard");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /(?:^|,\s*)no-store(?:,|$)/);
  assert.match(response.headers.get("x-robots-tag"), /noindex/);
  assert.equal(response.headers.get("set-cookie"), null);
  const dom = new JSDOM(await response.text());
  assert.match(dom.window.document.querySelector('meta[name="robots"]').content, /noindex/);
  const buttons = dom.window.document.querySelectorAll("button");
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, "Sign in to TECRID");
  assert.equal(buttons[0].getAttribute("type"), "submit");
  assert.equal(dom.window.document.querySelector('meta[http-equiv="refresh"]'), null);
  dom.window.close();
 });

test('workspace Members page and sidebar render inside the Blue Atlas Shell with authenticated data',async()=>{
  const { workspaceFixture } = await import('./support/workspace-fixture.mjs');
  const { JSDOM } = await import('jsdom');
  const fixture=await workspaceFixture();
  const bindings=globalThis.__TECRID_WORKER_TEST_BINDINGS__ ||= {};
  const previous={...bindings};
  Object.assign(bindings,fixture.bindings);
  try {
    const {default:worker}=await import(new URL('../dist/server/index.js?workspace-render',import.meta.url).href);
    for(const path of ['/dashboard','/dashboard/settings','/dashboard/settings/members','/admin/issuers/invite']) {
      const response=await worker.fetch(new Request(`http://localhost${path}`,{headers:fixture.headers}),{...fixture.bindings,ASSETS:{fetch:async()=>new Response('',{status:404})}},{waitUntil(){},passThroughOnException(){}});
      assert.equal(response.status,200,`${path} must render`);
      const dom=new JSDOM(await response.text());const document=dom.window.document;
      assert.equal(document.querySelectorAll('main').length,1);
      assert.ok(document.querySelector('.atlas.atlas-workspace main#main-content'));
      assert.equal(document.querySelectorAll('h1').length,1);
      if(path.startsWith('/dashboard')) assert.ok(document.querySelector('nav[aria-label="Workspace navigation"] a[href="/dashboard/settings/members"]'));
      if(path.endsWith('/members')) {
        assert.equal(document.querySelector('h1').textContent,'Members');
        assert.match(document.body.textContent,/Alex Morgan/);assert.match(document.body.textContent,/sam@atlas.example/);assert.match(document.body.textContent,/Nov 1, 2026/);assert.match(document.body.textContent,/Pending invites/);
      }
      document.querySelectorAll('script,style,pre,code').forEach(el=>el.remove());
      assert.doesNotMatch(document.body.textContent,/\bregistry\b|[\u2014\u2013]/i);
      dom.window.close();
    }
    // The layout must not relax the existing admin second factor guard.
    const headers={...fixture.headers,cookie:fixture.headers.cookie.split(';')[0]};
    const response=await worker.fetch(new Request('http://localhost/admin/issuers/invite',{headers}),fixture.bindings,{waitUntil(){},passThroughOnException(){}});
    assert.ok([302,303,307,308].includes(response.status));assert.match(response.headers.get('location'),/\/admin\/security/);
    // A verified sign-in consumes the pending invitation without onboarding forms.
    await fixture.bindings.DB.prepare("INSERT INTO auth_user (id,name,email,email_verified,created_at,updated_at) VALUES ('fixture-invitee','Jordan Reed','jordan@atlas.example',1,0,0)").run();
    await fixture.bindings.DB.prepare("UPDATE auth_session SET user_id='fixture-invitee'").run();
    const joined=await worker.fetch(new Request('http://localhost/dashboard/settings/members',{headers:fixture.headers}),fixture.bindings,{waitUntil(){},passThroughOnException(){}});
    assert.equal(joined.status,200);
    const joinedDom=new JSDOM(await joined.text());
    assert.match(joinedDom.window.document.body.textContent,/Jordan Reed/);
    assert.equal(joinedDom.window.document.querySelector('.member-invite-form'),null);
    assert.equal((await fixture.bindings.DB.prepare("SELECT count(*) AS total FROM workspace_invites WHERE email='jordan@atlas.example'").first()).total,0);
    assert.equal((await fixture.bindings.DB.prepare("SELECT count(*) AS total FROM audit_events WHERE event_type='workspace.joined'").first()).total,1);
    joinedDom.window.close();
  } finally {
    for(const key of Object.keys(bindings)) delete bindings[key];Object.assign(bindings,previous);
    await fixture.mf.dispose();
  }
});

test('brands render one access row per organization with scopes and Member-safe controls',async()=>{
  const {workspaceFixture}=await import('./support/workspace-fixture.mjs');
  const {seedAccessFixture}=await import('./support/workspace-access-fixture.mjs');
  const {JSDOM}=await import('jsdom');
  const fixture=await workspaceFixture();
  const bindings=globalThis.__TECRID_WORKER_TEST_BINDINGS__ ||= {};
  const previous={...bindings};Object.assign(bindings,fixture.bindings);
  try {
    await seedAccessFixture(fixture.bindings.DB);
    const {default:worker}=await import(new URL('../dist/server/index.js?access-render',import.meta.url).href);
    const renderAccess=()=>worker.fetch(new Request('http://localhost/dashboard/access',{headers:fixture.headers}),fixture.bindings,{waitUntil(){},passThroughOnException(){}});
    let response=await renderAccess();assert.equal(response.status,200);
    let dom=new JSDOM(await response.text());let document=dom.window.document;
    assert.equal(document.querySelector('h1').textContent,'Who can see my results');
    assert.equal(document.querySelectorAll('.access-table>tbody>tr').length,2);
    assert.equal(document.querySelectorAll('.access-table>tbody>tr:first-child button[aria-label^="Revoke all"]').length,1);
    assert.match(document.body.textContent,/Selected analytes, Full record/);
    assert.match(document.body.textContent,/Revoking stops all future access\. Copies already delivered stay with the recipient\./);
    assert.ok(document.querySelector('nav[aria-label="Workspace navigation"] a[href="/dashboard/access"]'));
    assert.equal(document.querySelectorAll('main').length,1);dom.window.close();
    await fixture.bindings.DB.prepare("INSERT INTO auth_user (id,name,email,email_verified,created_at,updated_at) VALUES ('fixture-member','Sam Taylor','sam@atlas.example',1,0,0)").run();
    await fixture.bindings.DB.prepare("UPDATE organization_members SET user_id='email:fixture-member' WHERE user_id='fixture-member'").run();
    await fixture.bindings.DB.prepare("UPDATE auth_session SET user_id='fixture-member'").run();
    response=await renderAccess();assert.equal(response.status,200);dom=new JSDOM(await response.text());document=dom.window.document;
    assert.equal(document.querySelectorAll('button[aria-label^="Revoke"]').length,0);
    assert.match(document.body.textContent,/Only Owners and Admins can revoke/);dom.window.close();
    const denied=await worker.fetch(new Request('http://localhost/api/workspace/access',{method:'POST',headers:{...fixture.headers,'content-type':'application/json',origin:'http://localhost'},body:JSON.stringify({recipientId:'fixture-recipient',confirm:true})}),fixture.bindings,{waitUntil(){},passThroughOnException(){}});
    assert.equal(denied.status,403);
  } finally {
    for(const key of Object.keys(bindings)) delete bindings[key];Object.assign(bindings,previous);await fixture.mf.dispose();
  }
});

test("every requested first screen explains a TECRID in plain words", async () => {
  const { JSDOM } = await import("jsdom");
  for (const path of ["/", "/for-brands", "/for-laboratories", "/for-certifiers-retailers", "/verify", "/join", "/join?role=laboratory", "/faq"]) {
    const response = await render(path);
    assert.equal(response.status, 200, path);
    const dom = new JSDOM(await response.text());
    const hero = dom.window.document.querySelector("main .atlas-hero, main .atlas-page-hero, main .atlas-about-hero, main .atlas-email-auth-shell");
    assert.match(hero?.textContent || "", /A TECRID is a free digital receipt for a lab test result, proving it came from the lab that signed it, has not been changed, and is the current version\./, path);
    dom.window.close();
  }
});

test("internal links from rendered pages and navigation never lead to a 404", async (t) => {
  const { JSDOM } = await import("jsdom");
  const { Miniflare } = await import("miniflare");
  const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('test')}}", compatibilityDate: "2026-05-22", d1Databases: ["DB"] });
  const bindings = globalThis.__TECRID_WORKER_TEST_BINDINGS__ ||= {};
  const previousDb = bindings.DB;
  try {
    bindings.DB = await mf.getD1Database("DB");
    const migrations = new URL("../drizzle/", import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort()) {
      for (const sql of (await readFile(new URL(file, migrations), "utf8")).split("--> statement-breakpoint").filter(sql => sql.trim())) await bindings.DB.prepare(sql).run();
    }
    const sources = await publicSources();
    const queue = new Set(sources.filter(file => file.pathname.endsWith("/page.tsx") && !file.pathname.includes("[")).map(file => "/" + file.pathname.split("/app/")[1].replace(/\/?page\.tsx$/, "")));
    // Include literal destinations in client-only menus and authenticated navigation,
    // which the anonymous server render cannot expand. Never submit forms or mutate data.
    async function navigationSources(directory) {
      const result = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
        if (entry.isDirectory() && entry.name !== "api") result.push(...await navigationSources(file));
        else if (entry.name.endsWith(".tsx")) result.push(file);
      }
      return result;
    }
    for (const file of await navigationSources(new URL("../app/", import.meta.url))) {
      const source = await readFile(file, "utf8");
      for (const match of source.matchAll(/href=["'](\/[^"']*)["']/g)) queue.add(match[1].replaceAll("&amp;", "&"));
    }
    const checked = new Set();
    const failures = [];
    const origin = "http://localhost";
    for (const path of queue) {
      const url = new URL(path, origin);
      const target = url.pathname + url.search;
      if (checked.has(target)) continue;
      checked.add(target);
      // The worker's ASSETS binding is stubbed in these tests. Verify actual files
      // directly, including downloads and PDFs, instead of accepting the stub's 404.
      const publicFile = new URL("../public/" + decodeURIComponent(url.pathname.slice(1)), import.meta.url);
      if (url.pathname !== "/" && /\.[a-z0-9]+$/i.test(url.pathname)) {
        try { await access(publicFile); continue; } catch { /* Also allow real route handlers. */ }
      }
      const response = await render(target);
      if (response.status === 404 || response.status >= 500) failures.push(`${target}: ${response.status}`);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = new URL(response.headers.get("location"), url);
        if (location.origin === origin) queue.add(location.pathname + location.search);
        continue;
      }
      if (!(response.headers.get("content-type") || "").includes("text/html")) continue;
      const dom = new JSDOM(await response.text(), { url: url.href });
      for (const anchor of dom.window.document.querySelectorAll("a[href]")) {
        const href = new URL(anchor.getAttribute("href"), url);
        if (href.origin === origin || href.origin === "https://tecrid.com" || href.origin === "https://www.tecrid.com") queue.add(href.pathname + href.search);
      }
      dom.window.close();
    }
    t.diagnostic(`Checked ${checked.size} internal destinations across rendered pages and navigation.`);
    assert.deepEqual(failures, []);
  } finally {
    bindings.DB = previousDb;
    await mf.dispose();
  }
});
