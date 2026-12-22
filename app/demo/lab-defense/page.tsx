import { PublicPage, PageHero } from "../../blue-atlas/public-page";
import type { Metadata } from "next";
import Link from "next/link";
import { PageStructuredData } from "../../structured-data";

export const metadata: Metadata = { title: "Laboratory dispute workflow demonstration, TECRID", robots: { index: false, follow: true } };

const analytes = [["Lead", "31 µg/kg", "48 µg/kg", "1.55× spread"], ["Cadmium", "12 µg/kg", "14 µg/kg", "1.17× spread"], ["Arsenic", "< 10 µg/kg", "18 µg/kg", "Reporting-limit review"]];
export default function LabDefenseDemoPage() {
  return <PublicPage className="atlas-lab-defense-demo-page"><PageStructuredData page={{
    path: "/demo/lab-defense",
    name: "Laboratory dispute workflow demonstration, TECRID",
    type: "WebPage",
    crumbs: [
      { name: "Home", path: "/" },
      { name: "Demonstration library", path: "/demo" },
      { name: "Laboratory dispute workflow demonstration", path: "/demo/lab-defense" },
    ],
  }} /><PageHero className="atlas-lab-defense-demo-hero"><p className="atlas-kicker">Fictional laboratory workflow</p><h1>Stop arguing over<br />two detached PDFs.</h1><p>See how TECRID can answer authenticity immediately, align two result sets, and package the unresolved scientific questions for qualified review.</p><div className="atlas-draft-standard-badge"><i /> Invented laboratories · invented values · no real TECRIDs</div></PageHero>
    <div className="atlas-lab-defense-demo-shell"><section className="atlas-verification-demo-strip"><article><span>01 · Authenticity</span><strong>Both TECRID records resolve</strong><p>Issuer status, signatures, fingerprints, and version history are visible without calling either laboratory.</p></article><article><span>02 · Comparability</span><strong>Technical review required</strong><p>The lot aligns, but the methods and reporting limits do not. TECRID does not declare a winner.</p></article><article><span>03 · Handoff</span><strong>One frozen evidence manifest</strong><p>Both record versions and the missing-context checklist travel together.</p></article></section>
    <section className="atlas-demo-dispute-card"><div className="atlas-panel-heading"><div><p className="atlas-kicker">Fictional lot AB-2408</p><h2>Laboratory A ↔ Laboratory B</h2></div><span className="atlas-record-status atlas-record-requires_scientific_review">requires scientific review</span></div><div className="atlas-dispute-context-table"><div><strong>Sample name</strong><span>Organic cacao powder</span><span>Organic cacao powder</span><i className="atlas-context-aligned">aligned</i></div><div><strong>Lot number</strong><span>AB-2408</span><span>AB-2408</span><i className="atlas-context-aligned">aligned</i></div><div><strong>Method</strong><span>AOAC 2015.01 · ICP-MS</span><span>In-house M-44 · ICP-MS</span><i className="atlas-context-different">different</i></div>{analytes.map((row) => <div key={row[0]}><strong>{row[0]}</strong><span>{row[1]}</span><span>{row[2]}</span><i>{row[3]}</i></div>)}</div></section>
    <section className="atlas-dispute-missing"><div><p className="atlas-kicker">The useful output</p><h2>Replace “which PDF is right?” with an answerable review.</h2></div><ul><li>Confirm the sampling design and sample identity</li><li>Reconcile wet- or dry-weight basis</li><li>Review measurement uncertainty</li><li>Compare digestion, preparation, and QC records</li><li>Document the scientific conclusion outside TECRID</li></ul></section>
    <section className="atlas-disclosure-demo-measurement"><div><p className="atlas-kicker">The 10× test</p><h2>Measure calls and reconstruction work eliminated.</h2></div><div className="atlas-disclosure-math"><article><span>Detached-PDF model</span><strong>2 labs × many calls</strong><p>Locate reports, authenticate copies, identify versions, re-key values, and ask for missing context.</p></article><article><span>TECRID model</span><strong>2 IDs → 1 case</strong><p>Resolve, align, fingerprint, and hand off. Scientific interpretation remains human work.</p></article></div><p className="atlas-measurement-boundary">This is workflow logic, not a claimed customer result. A pilot should time report-verification contacts, case assembly, re-entry, and technical-review preparation.</p></section>
    <section className="atlas-disclosure-demo-cta"><div><p className="atlas-kicker">Run the authenticated workflow</p><h2>Create evidence cases from real public TECRIDs.</h2><p>Organizations can preserve both record versions and the comparison manifest without asking TECRID to exceed its evidentiary role.</p></div><Link className="atlas-button" href="/dashboard/lab-defense">Open laboratory desk →</Link></section></div></PublicPage>;
}
