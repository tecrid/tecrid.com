import { PublicPage, PageHero } from "../../blue-atlas/public-page";
import type { Metadata } from "next";
import { chatGPTSignInPath, getChatGPTUser } from "../../chatgpt-auth";
import { getOrganizationForUser } from "../../../lib/tec";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Welcome to TECRID",
  description: "Continue TECRID workspace setup. TECRID is free.",
};

export default async function JoinSuccessPage() {
  const user = await getChatGPTUser();
  const membership = user ? await getOrganizationForUser(user.userId) : null;
  const nextHref = membership
    ? "/dashboard"
    : user
      ? "/dashboard"
      : chatGPTSignInPath("/join/success");
  const nextLabel = membership
    ? "Open workspace"
    : user
      ? "Create your TECRID workspace"
      : "Sign in with work email";
  return (
    <PublicPage className="atlas-success-page">

      <PageHero className="atlas-success-hero">
        <span className="atlas-success-seal">✓</span>
        <p className="atlas-kicker">TECRID is free</p>
        <h1>Continue to your workspace.</h1>
        <p>TECRID is a free, open cryptographic verification protocol and a free public check of laboratory records. Create or open your workspace to continue.</p>
        <a className="atlas-button" href={nextHref}>{nextLabel}</a>
        <small>Issuer verification remains a separate ICS standards review. Payment cannot buy credibility or issuer status.</small>
      </PageHero>
      <section className="atlas-post-checkout-sequence">
        <article className={user ? "atlas-complete" : ""}><span>01</span><div><strong>Identity</strong><p>{user ? `Signed in as ${user.email}` : "Sign in with your work email."}</p></div></article>
        <article className={membership ? "atlas-complete" : ""}><span>02</span><div><strong>Organization</strong><p>{membership ? membership.organization.name : "Create the workspace that will hold your records."}</p></div></article>
        <article className={membership ? "atlas-complete" : ""}><span>03</span><div><strong>Workspace</strong><p>{membership ? "Your workspace is ready." : "Open the workspace after sign-in."}</p></div></article>
        <article><span>04</span><div><strong>First records</strong><p>Add laboratory evidence, then share only what a recipient is permitted to receive.</p></div></article>
      </section>

    </PublicPage>
  );
}
