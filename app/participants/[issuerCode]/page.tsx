import { PublicPage, PageHero } from "../../blue-atlas/public-page";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getPublicParticipant } from "../../../lib/sharing";
import { PageStructuredData } from "../../structured-data";

export const dynamic = "force-dynamic";
type PageProps = { params: Promise<{ issuerCode: string }> };

const TYPE_LABELS: Record<string, string> = {
  laboratory: "Laboratory", brand: "Brand", supplier: "Ingredient supplier", retailer: "Retailer",
  certification_body: "Third-party certification", government: "Government", research: "Research organization",
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { issuerCode } = await params;
  const participant = await getPublicParticipant(decodeURIComponent(issuerCode));
  if (!participant) return { title: "Participant not found, TECRID", openGraph: { images: [] }, twitter: { images: [] } };
  const title = `${participant.profile.displayName}, TECRID participant profile`;
  const description = `${TYPE_LABELS[participant.organization.organizationType] ?? "Organization"} participating in TECRID under TECRID code ${participant.organization.issuerCode}.`;
  return { title, description, robots: participant.profile.participationStatus === "test_pending_approval" ? {index:false,follow:false} : undefined, alternates: { canonical: `https://tecrid.com/participants/${participant.organization.issuerCode}` }, openGraph: { title, description, images: [] }, twitter: { title, description, images: [] } };
}

export default async function ParticipantProfilePage({ params }: PageProps) {
  const { issuerCode } = await params;
  const participant = await getPublicParticipant(decodeURIComponent(issuerCode));
  if (!participant) notFound();
  const { profile, organization } = participant;
  const isTest = profile.participationStatus === "test_pending_approval";
  const kasTest = isTest && organization.issuerCode === "KASTEST";
  const role = TYPE_LABELS[organization.organizationType] ?? organization.organizationType.replaceAll("_", " ");
  const profileUrl = `https://tecrid.com/participants/${organization.issuerCode}`;
  const structuredData = {
    "@context": "https://schema.org", "@type": "Organization", name: profile.displayName, url: profileUrl,
    identifier: { "@type": "PropertyValue", propertyID: "TECRID organization code", value: organization.issuerCode },
    description: profile.summary, sameAs: profile.website ? [profile.website] : [],
  };
  return (
    <PublicPage className="atlas-participant-profile-page">
      <PageStructuredData page={{
        path: `/participants/${organization.issuerCode}`,
        name: profile.displayName,
        description: `${role} participating in TECRID under TECRID code ${organization.issuerCode}.`,
        type: "WebPage",
        crumbs: [
          { name: "Home", path: "/" },
          { name: "Participants", path: "/participants" },
          { name: profile.displayName, path: `/participants/${organization.issuerCode}` },
        ],
      }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replaceAll("<", "\\u003c") }} />
      <PageHero className="atlas-record-page-hero atlas-participant-profile-hero">
        <div className="atlas-participant-profile-title"><img src="/brand/tecrid-logo.png" width="74" height="74" alt="" /><div><p className="atlas-kicker">{isTest ? "TEST PROFILE · APPROVAL PENDING" : "Public TECRID participant"}</p><h1>{profile.displayName}</h1><p>{role} · Organization code {organization.issuerCode}</p></div></div>
        <span className={profile.registryVerified ? "atlas-public-verified" : "atlas-public-unverified"}><i /> {profile.registryVerified ? "Operator verified identity" : kasTest ? "TEST · VLE team controls access" : isTest ? "Unclaimed test profile" : "Account-supplied identity"}</span>
      </PageHero>
      <section className="atlas-participant-profile-shell">
        <div className="atlas-participant-profile-summary"><p>{kasTest ? "Kasandrinos TEST profile for eight source-bound reports. Its existing VLE team owner and administrators manage recipient access on TECRID. Light Labs approval, signature, and production verification remain pending." : profile.summary}</p>{profile.website ? <a href={profile.website} target="_blank" rel="noreferrer">Visit organization website ↗</a> : null}</div>
        <dl className="atlas-participant-profile-facts"><div><dt>TECRID role</dt><dd>{role}</dd></div><div><dt>Participation</dt><dd>{profile.participationStatus.replaceAll("_", " ")}</dd></div><div><dt>Profile first published</dt><dd>{profile.publishedAt ? new Date(profile.publishedAt).toLocaleDateString() : "Not recorded"}</dd></div><div><dt>Evidence visibility</dt><dd>Private unless separately authorized</dd></div></dl>
        {isTest ? <section className="atlas-sample-lab-boundary"><h2>Eight reports · test integration</h2><p>{kasTest ? "Manage all eight TEST records using the verified email attached to your existing Kasandrinos VLE owner or administrator membership. Laboratory approval and production verification remain pending." : "This operator-prepared test profile is not a claimed or verified organization account. No production authority or report approval is implied."}</p><a href="/sample-lab">Open all eight test report references →</a>{kasTest ? <p><a className="atlas-button" href="/dashboard/kasandrinos">Manage Kasandrinos TEST access →</a></p> : null}</section> : <div className="atlas-participant-profile-badge"><div><span>Portable profile link</span><h2>Use the TECRID badge.</h2><p>This organization may link the official badge to this exact page in email signatures, proposals, and websites.</p><a href={`/badge?code=${encodeURIComponent(organization.issuerCode)}`}>Get the linked badge →</a></div><a href={profileUrl}><img src="/brand/tecrid-profile-badge.svg" width="224" height="52" alt={`View ${profile.displayName} TECRID profile`} /></a></div>}
        <aside className="atlas-participant-profile-boundary"><strong>What this profile proves</strong><p>It records the stated organization role, public code, and participation status. Test profiles are operator-prepared and await organization approval. It does not certify products, disclose private findings, or establish laboratory issuance authority. Individual TECRIDs and issuer-register pages carry their own proof and status.</p>{organization.organizationType === "laboratory" ? <a href={["verified", "suspended", "revoked"].includes(organization.issuerStatus) ? `/issuers/${encodeURIComponent(organization.issuerCode)}` : "/issuers"}>Check laboratory issuer authority →</a> : null}</aside>
      </section>

    </PublicPage>
  );
}
