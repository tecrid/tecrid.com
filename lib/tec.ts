import { notifyRevisionAudience } from "./record-notices";
import { redactUnentitledCommitments } from "./withheld-results";
import { evaluateAccreditationScope, parseScopeList, storedScopeList } from "./accreditation-scope";
import { requireConfirmedLaboratoryMailbox, requireIndependentLabReviewer, scopePdf } from "./lab-signup-policy";
import { parseRole, roles } from "./roles";
import { apiRequestScope, normalizeApiScopes } from "./api-scopes";
import { and, asc, desc, eq, isNull, or } from "drizzle-orm";
import { env } from "cloudflare:workers";
import { getDb } from "../db";
import {
  apiKeys,
  auditEvents,
  billingEvents,
  credentialResults,
  credentialVersions,
  credentials,
  foundingOnboarding,
  issuerApplicationDocuments,
  issuerApplications,
  issuerVerificationChecks,
  organizationMembers,
  organizationNotifications,
  organizations,
} from "../db/schema";
import type { ChatGPTUser } from "../app/chatgpt-auth";

const ORGANIZATION_TYPES = new Set([
  "laboratory",
  "brand",
  "supplier",
  "retailer",
  "certification_body",
  "government",
  "consultant",
  "research",
  "other",
]);

const FOUNDING_GOALS = new Set([
  "historical_reports",
  "supplier_verification",
  "public_portfolio",
  "retailer_procurement",
  "lims_api",
]);

export type CredentialResultInput = {
  analyte: string;
  symbol?: string;
  resultText: string;
  numericValue?: number | null;
  unit: string;
  loqText?: string;
  method?: string;
};

export type CredentialProofInput = {
  keyId: string;
  algorithm: "Ed25519";
  signature: string;
};

export type SourceDocumentInput = {
  sha256: string;
  filename: string;
  reportNumber?: string;
  orderNumber?: string;
  intakeId?: string;
  issuanceBasis?: string;
};

export type CredentialInput = {
  sampleName: string;
  productSku?: string;
  lotNumber?: string;
  matrix?: string;
  method?: string;
  submittingParty?: string;
  collectedAt?: string;
  receivedAt?: string;
  testedAt?: string;
  releasedAt?: string;
  visibility?: "public" | "controlled";
  publish?: boolean;
  proof?: CredentialProofInput;
  sourceDocument?: SourceDocumentInput;
  results: CredentialResultInput[];
};

type CredentialCreationOptions = {
  legacyReportId?: string | null;
  issuanceBasis?: string | null;
  controlledRoutingAuthorized?: boolean;
  reservedIdentifier?: string | null;
};

export type CredentialRevisionInput = Partial<CredentialInput> & {
  action?: "correct" | "revoke";
  reason?: string;
};

export class TecInputError extends Error {
  status = 400;
}

export class TecAuthorizationError extends Error {
  status = 403;
}

export class TecDuplicateDocumentError extends TecInputError {
  existingTecrid: string;
  constructor(existingTecrid: string) {
    super(`This PDF has already been minted as ${existingTecrid}. A new TECRID was not issued.`);
    this.status = 409;
    this.existingTecrid = existingTecrid;
  }
}

export class TecExistingReferenceError extends TecInputError {
  existingTecrid: string;
  constructor(existingTecrid: string) {
    super(`This report or sample ID already has TECRID ${existingTecrid}.`);
    this.status = 409;
    this.existingTecrid = existingTecrid;
  }
}

const ORGANIZATION_MANAGER_ROLES = new Set(["owner", "admin"]);

export function assertOrganizationManager(role: string, action: string) {
  if (!ORGANIZATION_MANAGER_ROLES.has(role)) {
    throw new TecAuthorizationError(`Only an organization owner or admin can ${action}.`);
  }
}

export function isIcsAdmin(user: ChatGPTUser) {
  const configured = String(
    (env as unknown as Record<string, unknown>).ICS_ADMIN_EMAILS ?? "",
  )
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(user.email.toLowerCase());
}

export function icsAdminHome(user: ChatGPTUser) {
  return isIcsAdmin(user) ? "/admin/issuers" : null;
}

function now() {
  return new Date().toISOString();
}

function randomCharacters(length: number) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

export function generateTecridIdentifier(issuerCode: string) {
  const normalizedCode = normalizeText(issuerCode, 32)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (!normalizedCode) throw new TecInputError("A valid issuer code is required.");
  const year = String(new Date().getUTCFullYear()).slice(-2);
  return `TECRID·${normalizedCode}-${year}-${randomCharacters(8)}`;
}

function normalizeText(value: unknown, maximum = 180) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 52);
}

function issuerCodeFor(name: string) {
  const stem = name
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .slice(0, 4)
    .padEnd(3, "X");
  return `${stem}${randomCharacters(3)}`;
}

export function requireOrganizationIdentity(organization: Pick<typeof organizations.$inferSelect, "slug" | "issuerCode">) {
  if (organization.slug.startsWith("setup--") || organization.issuerCode.startsWith("SETUP_")) {
    throw new TecInputError("Save the real organization name before preparing or issuing a TECRID.");
  }
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function decodeBase64Url(value: string) {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function normalizeProof(value: unknown): CredentialProofInput | undefined {
  if (!value || typeof value !== "object") return undefined;
  const proof = value as Partial<CredentialProofInput>;
  const keyId = normalizeText(proof.keyId, 180);
  const signature = normalizeText(proof.signature, 500);
  if (!keyId || !signature || proof.algorithm !== "Ed25519") return undefined;
  return { keyId, algorithm: "Ed25519", signature };
}

function issuerPayload(input: CredentialInput) {
  return {
    type: "TestEvidenceCredential",
    sampleName: input.sampleName,
    productSku: input.productSku ?? null,
    lotNumber: input.lotNumber ?? null,
    matrix: input.matrix ?? null,
    method: input.method ?? null,
    submittingParty: input.submittingParty ?? null,
    collectedAt: input.collectedAt ?? null,
    receivedAt: input.receivedAt ?? null,
    testedAt: input.testedAt ?? null,
    releasedAt: input.releasedAt ?? null,
    visibility: input.visibility ?? "public",
    sourceDocument: input.sourceDocument
      ? {
          sha256: input.sourceDocument.sha256,
          filename: input.sourceDocument.filename,
          reportNumber: input.sourceDocument.reportNumber ?? null,
          orderNumber: input.sourceDocument.orderNumber ?? null,
          intakeId: input.sourceDocument.intakeId ?? null,
          issuanceBasis: input.sourceDocument.issuanceBasis ?? null,
        }
      : null,
    results: input.results.map((row) => ({
      analyte: row.analyte,
      symbol: row.symbol ?? null,
      resultText: row.resultText,
      numericValue: row.numericValue ?? null,
      unit: row.unit,
      loqText: row.loqText ?? null,
      method: row.method ?? input.method ?? null,
    })),
  };
}

function issuanceSignedPayload(identifier: string, input: CredentialInput) {
  return {
    type: "TestEvidenceCredential",
    tecrid: identifier,
    sourceDocumentSha256: input.sourceDocument?.sha256 ?? null,
    lotNumber: input.lotNumber ?? null,
    credential: issuerPayload(input),
  };
}

function revisionPayload(
  identifier: string,
  version: number,
  previousFingerprint: string,
  action: "correct" | "revoke",
  reason: string,
  input: CredentialInput,
) {
  return {
    type: "TestEvidenceCredentialRevision",
    tecrid: identifier,
    sourceDocumentSha256: input.sourceDocument?.sha256 ?? null,
    lotNumber: input.lotNumber ?? null,
    version,
    previousFingerprint,
    action,
    reason,
    credential: issuerPayload(input),
  };
}

function storedCredentialInput(
  credential: typeof credentials.$inferSelect,
  results: Array<typeof credentialResults.$inferSelect>,
): CredentialInput {
  return {
    sampleName: credential.sampleName,
    productSku: credential.productSku ?? undefined,
    lotNumber: credential.lotNumber ?? undefined,
    matrix: credential.matrix ?? undefined,
    method: credential.method ?? undefined,
    submittingParty: credential.submittingParty ?? undefined,
    collectedAt: credential.collectedAt ?? undefined,
    receivedAt: credential.receivedAt ?? undefined,
    testedAt: credential.testedAt ?? undefined,
    releasedAt: credential.releasedAt ?? undefined,
    visibility: credential.visibility === "controlled" ? "controlled" : "public",
    publish: true,
    sourceDocument: credential.sourceDocumentHash
      ? {
          sha256: credential.sourceDocumentHash,
          filename: credential.sourceDocumentName || "source-report.pdf",
          reportNumber: credential.laboratoryReportNumber ?? undefined,
          orderNumber: credential.laboratoryOrderNumber ?? undefined,
          intakeId: credential.legacyReportId ?? undefined,
          issuanceBasis: credential.issuanceBasis ?? undefined,
        }
      : undefined,
    results: results.slice().sort((left, right) => left.sequence - right.sequence).map((row) => ({
      analyte: row.analyte,
      symbol: row.symbol ?? undefined,
      resultText: row.resultText,
      numericValue: row.numericValue,
      unit: row.unit,
      loqText: row.loqText ?? undefined,
      method: row.method ?? undefined,
    })),
  };
}

export function coversBoundSignature(
  payload: string | null,
  expected: { identifier: string; sourceDocumentHash: string | null; lotNumber: string | null },
) {
  return Boolean(payload && signedPayloadCovers(payload, expected));
}

export function boundSigningText(input: {
  identifier: string;
  version: number;
  changeType: string;
  changeReason: string | null;
  previousFingerprint: string | null;
  credential: typeof credentials.$inferSelect;
  results: Array<typeof credentialResults.$inferSelect>;
}) {
  if (!input.credential.sourceDocumentHash) return null;
  const body = storedCredentialInput(input.credential, input.results);
  if (input.changeType === "correction" || input.changeType === "revocation") {
    return JSON.stringify(revisionPayload(
      input.identifier,
      input.version,
      input.previousFingerprint ?? "",
      input.changeType === "revocation" ? "revoke" : "correct",
      input.changeReason || "Bound signature repair",
      body,
    ));
  }
  return JSON.stringify(issuanceSignedPayload(input.identifier, body));
}

function signedPayloadCovers(
  payload: string,
  expected: { identifier: string; sourceDocumentHash: string | null; lotNumber: string | null },
) {
  try {
    const parsed = JSON.parse(payload) as {
      tecrid?: unknown;
      sourceDocumentSha256?: unknown;
      lotNumber?: unknown;
      credential?: { lotNumber?: unknown; sourceDocument?: { sha256?: unknown } | null };
    };
    if (parsed.tecrid !== expected.identifier) return false;
    if (typeof parsed.sourceDocumentSha256 !== "string" || parsed.sourceDocumentSha256 !== expected.sourceDocumentHash) return false;
    if ((parsed.lotNumber ?? null) !== (expected.lotNumber ?? null)) return false;
    const nestedHash = parsed.credential?.sourceDocument?.sha256;
    if (typeof nestedHash === "string" && nestedHash !== parsed.sourceDocumentSha256) return false;
    if (parsed.credential && (parsed.credential.lotNumber ?? null) !== (parsed.lotNumber ?? null)) return false;
    return true;
  } catch {
    return false;
  }
}

async function verifyIssuerProof(
  organization: typeof organizations.$inferSelect,
  payload: string,
  proof: CredentialProofInput | undefined,
) {
  if (!proof) {
    throw new TecAuthorizationError(
      "Public issuance requires an Ed25519 issuer signature over the canonical payload.",
    );
  }
  if (
    organization.issuerKeyAlgorithm !== "Ed25519" ||
    !organization.issuerPublicKeyJwk ||
    !organization.issuerKeyId ||
    !organization.issuerKeyVerifiedAt
  ) {
    throw new TecAuthorizationError(
      "The laboratory does not have an ICS-reviewed signing key on record.",
    );
  }
  if (proof.keyId !== organization.issuerKeyId || proof.algorithm !== "Ed25519") {
    throw new TecAuthorizationError("The proof does not match the issuer key on record.");
  }

  let publicKey: CryptoKey;
  let signature: Uint8Array;
  try {
    const jwk = JSON.parse(organization.issuerPublicKeyJwk) as JsonWebKey;
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) throw new Error();
    publicKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    signature = decodeBase64Url(proof.signature);
  } catch {
    throw new TecAuthorizationError("The issuer proof or registered public key is invalid.");
  }

  const valid = await crypto.subtle.verify(
    { name: "Ed25519" },
    publicKey,
    signature,
    new TextEncoder().encode(payload),
  );
  if (!valid) {
    throw new TecAuthorizationError(
      "Issuer signature verification failed. The record was not published.",
    );
  }
  return {
    issuerSignature: proof.signature,
    issuerKeyId: proof.keyId,
    issuerPublicKeyJwk: organization.issuerPublicKeyJwk,
    issuerKeyVerifiedAt: organization.issuerKeyVerifiedAt,
    signatureAlgorithm: proof.algorithm,
    signedPayload: payload,
    signedPayloadHash: await sha256(payload),
  };
}

async function verifyStoredProof(proof: {
  issuerSignature: string | null;
  issuerKeyId: string | null;
  issuerPublicKeyJwk: string | null;
  issuerKeyVerifiedAt: string | null;
  signatureAlgorithm: string | null;
  signedPayload: string | null;
  signedPayloadHash: string | null;
}, expected: { identifier: string; sourceDocumentHash: string | null; lotNumber: string | null }) {
  if (
    !proof.issuerSignature ||
    !proof.issuerKeyId ||
    !proof.issuerPublicKeyJwk ||
    !proof.issuerKeyVerifiedAt ||
    proof.signatureAlgorithm !== "Ed25519" ||
    !proof.signedPayload ||
    !proof.signedPayloadHash
  ) return false;
  try {
    if (!signedPayloadCovers(proof.signedPayload, expected)) return false;
    if (await sha256(proof.signedPayload) !== proof.signedPayloadHash) return false;
    const jwk = JSON.parse(proof.issuerPublicKeyJwk) as JsonWebKey;
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x || jwk.d) return false;
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      decodeBase64Url(proof.issuerSignature),
      new TextEncoder().encode(proof.signedPayload),
    );
  } catch {
    return false;
  }
}

function identifierCandidates(identifierValue: string) {
  const compact = identifierValue.trim().toUpperCase();
  const normalized = compact
    .replace(/^TECRID[:-]/, "TECRID·")
    .replace(/^TEC[:-]/, "TEC·");
  if (normalized.startsWith("TECRID·")) {
    return [normalized, normalized.replace(/^TECRID·/, "TEC·")];
  }
  if (normalized.startsWith("TEC·")) {
    return [normalized, normalized.replace(/^TEC·/, "TECRID·")];
  }
  return [`TECRID·${normalized}`, `TEC·${normalized}`];
}

export async function getOrganizationForUser(userId: string) {
  const db = getDb();
  const [membership] = await db
    .select({ organization: organizations, role: organizationMembers.role })
    .from(organizationMembers)
    .innerJoin(
      organizations,
      eq(organizationMembers.organizationId, organizations.id),
    )
    .where(eq(organizationMembers.userId, userId))
    .limit(1);

  return membership ?? null;
}

export async function getFoundingOnboardingForUser(userId: string) {
  const membership = await getOrganizationForUser(userId);
  if (!membership) return null;
  const db = getDb();
  const [onboarding] = await db
    .select()
    .from(foundingOnboarding)
    .where(eq(foundingOnboarding.organizationId, membership.organization.id))
    .limit(1);
  return onboarding ?? null;
}

export async function submitFoundingOnboarding(
  user: ChatGPTUser,
  input: {
    contactName?: unknown;
    contactEmail?: unknown;
    primaryGoal?: unknown;
    pilotProduct?: unknown;
    estimatedReportCount?: unknown;
    primaryLaboratories?: unknown;
    targetLaunchDate?: unknown;
    notes?: unknown;
  },
) {
  const membership = await getOrganizationForUser(user.userId);
  if (!membership) throw new TecAuthorizationError("Create an organization workspace first.");
  if (membership.organization.plan !== "founding") {
    throw new TecAuthorizationError("Pilot onboarding requires an organization workspace.");
  }

  const contactName = normalizeText(input.contactName, 180);
  const contactEmail = normalizeText(input.contactEmail, 254).toLowerCase();
  const primaryGoal = normalizeText(input.primaryGoal, 64);
  const pilotProduct = normalizeText(input.pilotProduct, 180);
  const reportCount = Number(input.estimatedReportCount);
  const estimatedReportCount = Number.isFinite(reportCount)
    ? Math.max(1, Math.min(5000, Math.round(reportCount)))
    : 0;
  const primaryLaboratories = normalizeText(input.primaryLaboratories, 800) || null;
  const targetLaunchDate = normalizeText(input.targetLaunchDate, 10) || null;
  const notes = normalizeText(input.notes, 2500) || null;

  if (contactName.length < 2) throw new TecInputError("A launch contact is required.");
  if (!/^\S+@\S+\.\S+$/.test(contactEmail)) throw new TecInputError("Enter a valid launch-contact email.");
  if (!FOUNDING_GOALS.has(primaryGoal)) throw new TecInputError("Choose a valid first-pilot goal.");
  if (pilotProduct.length < 2) throw new TecInputError("Name the product, ingredient, or program for the first pilot.");
  if (!estimatedReportCount) throw new TecInputError("Estimate how many existing reports belong in the first pilot.");
  if (targetLaunchDate && !/^\d{4}-\d{2}-\d{2}$/.test(targetLaunchDate)) {
    throw new TecInputError("Target launch date must use YYYY-MM-DD.");
  }

  const db = getDb();
  const timestamp = now();
  const id = `fnd_${crypto.randomUUID().replaceAll("-", "")}`;
  await db
    .insert(foundingOnboarding)
    .values({
      id,
      organizationId: membership.organization.id,
      contactName,
      contactEmail,
      primaryGoal,
      pilotProduct,
      estimatedReportCount,
      primaryLaboratories,
      targetLaunchDate,
      notes,
      status: "submitted",
      submittedAt: timestamp,
      updatedAt: timestamp,
    })
    .onConflictDoUpdate({
      target: foundingOnboarding.organizationId,
      set: {
        contactName,
        contactEmail,
        primaryGoal,
        pilotProduct,
        estimatedReportCount,
        primaryLaboratories,
        targetLaunchDate,
        notes,
        status: "submitted",
        updatedAt: timestamp,
      },
    });
  await db.insert(auditEvents).values({
    id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
    organizationId: membership.organization.id,
    actorUserId: user.userId,
    eventType: "billing.founding_launch_submitted",
    entityType: "founding_onboarding",
    entityId: membership.organization.id,
    payload: JSON.stringify({ primaryGoal, pilotProduct, estimatedReportCount }),
    createdAt: timestamp,
  });
  return getFoundingOnboardingForUser(user.userId);
}

export async function listFoundingOnboardingForAdmin(user: ChatGPTUser) {
  if (!isIcsAdmin(user)) throw new TecAuthorizationError("ICS administrator access is required.");
  const db = getDb();
  return db
    .select({ onboarding: foundingOnboarding, organization: organizations })
    .from(foundingOnboarding)
    .innerJoin(organizations, eq(foundingOnboarding.organizationId, organizations.id))
    .orderBy(desc(foundingOnboarding.updatedAt));
}

export async function onboardOrganization(
  user: ChatGPTUser,
  input: { name?: unknown; organizationType?: unknown; website?: unknown; role?: unknown },
) {
  const existing = await getOrganizationForUser(user.userId);
  if (existing) return existing;
  if (isIcsAdmin(user)) {
    throw new TecAuthorizationError("ICS administrators use the admin workspace. A role workspace is not created for this account.");
  }

  const selectedRole = parseRole(input.role);
  if (input.role !== undefined && !selectedRole) throw new TecInputError("Choose who you are.");
  const deferred = !!selectedRole && !normalizeText(input.name);
  const name = deferred ? (selectedRole === "public" ? "Your TECRID account" : `Your ${roles.find(role => role.id === selectedRole)?.label.toLowerCase()} workspace`) : normalizeText(input.name);
  const organizationType = selectedRole ? (selectedRole === "public" ? "other" : selectedRole) : normalizeText(input.organizationType, 32).toLowerCase();
  const website = normalizeText(input.website, 300) || null;

  if (name.length < 2) throw new TecInputError("Organization name is required.");
  if (!ORGANIZATION_TYPES.has(organizationType)) {
    throw new TecInputError("Choose a valid organization type.");
  }
  if (website) {
    try {
      const parsed = new URL(website);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
    } catch {
      throw new TecInputError("Website must be a complete http or https URL.");
    }
  }

  const db = getDb();
  const organizationId = `org_${crypto.randomUUID().replaceAll("-", "")}`;
  const createdAt = now();
  const issuerCode = deferred ? `SETUP_${randomCharacters(8)}` : issuerCodeFor(name);
  const slug = `${deferred ? "setup-" : slugify(name) || "organization"}-${crypto.randomUUID().slice(0, 8)}`;

  await db.insert(organizations).values({
    id: organizationId,
    name,
    slug,
    organizationType,
    website,
    ownerUserId: user.userId,
    ownerEmail: user.email.toLowerCase(),
    issuerCode,
    issuerStatus: organizationType === "laboratory" ? "pending" : "not_applicable",
    plan: "free",
    createdAt,
    updatedAt: createdAt,
  });
  await db.insert(organizationMembers).values({
    organizationId,
    userId: user.userId,
    email: user.email.toLowerCase(),
    role: "owner",
    createdAt,
  });
  await db.insert(auditEvents).values({
    id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
    organizationId,
    actorUserId: user.userId,
    eventType: "organization.created",
    entityType: "organization",
    entityId: organizationId,
    payload: JSON.stringify({ organizationType, issuerCode }),
    createdAt,
  });

  const [paidEvent] = await db
    .select()
    .from(billingEvents)
    .where(
      and(
        eq(billingEvents.customerEmail, user.email.toLowerCase()),
        eq(billingEvents.status, "pending"),
      ),
    )
    .orderBy(desc(billingEvents.createdAt))
    .limit(1);
  if (paidEvent) {
    await db
      .update(organizations)
      .set({
        plan: "founding",
        stripeCustomerId: paidEvent.customerId,
        stripeSubscriptionId: paidEvent.subscriptionId,
        updatedAt: now(),
      })
      .where(eq(organizations.id, organizationId));
    await db
      .update(billingEvents)
      .set({ status: "linked", organizationId, processedAt: now() })
      .where(eq(billingEvents.id, paidEvent.id));
  }

  return getOrganizationForUser(user.userId);
}

export async function getDashboardData(userId: string) {
  const membership = await getOrganizationForUser(userId);
  if (!membership) return null;

  const db = getDb();
  const records = await db
    .select()
    .from(credentials)
    .where(eq(credentials.organizationId, membership.organization.id))
    .orderBy(desc(credentials.createdAt))
    .limit(20);
  const keys = await db
    .select({
      id: apiKeys.id,
      label: apiKeys.label,
      scopes: apiKeys.scopes,
      keyPrefix: apiKeys.keyPrefix,
      lastFour: apiKeys.lastFour,
      createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt,
      revokedAt: apiKeys.revokedAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.organizationId, membership.organization.id))
    .orderBy(desc(apiKeys.createdAt));
  const [issuerApplication] = await db
    .select()
    .from(issuerApplications)
    .where(eq(issuerApplications.organizationId, membership.organization.id))
    .orderBy(desc(issuerApplications.submittedAt))
    .limit(1);
  const [foundingLaunch] = await db
    .select()
    .from(foundingOnboarding)
    .where(eq(foundingOnboarding.organizationId, membership.organization.id))
    .limit(1);
  const issuerDocuments = issuerApplication
    ? await db
        .select()
        .from(issuerApplicationDocuments)
        .where(eq(issuerApplicationDocuments.applicationId, issuerApplication.id))
        .orderBy(desc(issuerApplicationDocuments.createdAt))
    : [];
  const issuerChecks = issuerApplication
    ? await db
        .select()
        .from(issuerVerificationChecks)
        .where(eq(issuerVerificationChecks.applicationId, issuerApplication.id))
        .orderBy(asc(issuerVerificationChecks.checkType))
    : [];

  return {
    ...membership,
    records,
    keys,
    issuerApplication: issuerApplication ?? null,
    issuerDocuments,
    issuerChecks,
    foundingLaunch: foundingLaunch ?? null,
  };
}

function accreditationExpiry(value: unknown) {
  const text = normalizeText(typeof value === "string" ? value : "", 10);
  if (!text) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new TecInputError("Enter the ISO/IEC 17025 certificate expiry as YYYY-MM-DD.");
  }
  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new TecInputError("Enter a real ISO/IEC 17025 certificate expiry date.");
  }
  return text;
}

export async function submitIssuerApplication(
  user: ChatGPTUser,
  value: Record<string, unknown>,
  scopeDocument?: File,
) {
  const membership = await getOrganizationForUser(user.userId);
  if (!membership || membership.organization.organizationType !== "laboratory") {
    throw new TecAuthorizationError(
      "Only a laboratory organization can apply for TEC issuance authority.",
    );
  }

  assertOrganizationManager(membership.role, "apply for laboratory issuance authority");
  const legalName = normalizeText(value.legalName, 180);
  const laboratoryAddress = normalizeText(value.laboratoryAddress, 300);
  const laboratoryWebsite = normalizeText(value.laboratoryWebsite, 300);
  const authorityRole = normalizeText(value.authorityRole, 180);
  const accreditationStatus = normalizeText(value.accreditationStatus, 40);
  const accreditationBody = normalizeText(value.accreditationBody, 180) || null;
  const accreditationNumber = normalizeText(value.accreditationNumber, 120) || null;
  const accreditationUrl = normalizeText(value.accreditationUrl, 300) || null;
  const accreditationExpiresOn = accreditationExpiry(value.accreditationExpiresOn);
  const scopeSummary = normalizeText(value.scopeSummary, 1800);
  const accreditedSites = parseScopeList(value.accreditedSites);
  const accreditedAnalytes = parseScopeList(value.accreditedAnalytes);
  const methodFamilies = normalizeText(value.methodFamilies, 1000);
  const contactName = normalizeText(value.contactName, 180);
  const contactEmail = normalizeText(value.contactEmail, 254).toLowerCase();
  const keyId = normalizeText(value.keyId, 180) || null;
  const publicKeyJwk = normalizeText(value.publicKeyJwk, 2000) || null;
  const attested = value.attested === true;

  if (
    !legalName ||
    !laboratoryAddress ||
    !laboratoryWebsite ||
    !authorityRole ||
    !["accredited", "not_accredited", "in_process"].includes(accreditationStatus) ||
    !scopeSummary ||
    !methodFamilies ||
    !contactName ||
    !contactEmail ||
    !keyId ||
    !publicKeyJwk ||
    !attested
  ) {
    throw new TecInputError(
      "Legal identity, laboratory location, website, authority role, accreditation status, scope, methods, contact, public signing key, and attestation are required.",
    );
  }
  try {
    const url = new URL(laboratoryWebsite);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error();
  } catch {
    throw new TecInputError("Laboratory website must be a complete http or https URL.");
  }
  if (accreditationStatus !== "accredited" || !accreditationBody || !accreditationNumber || !accreditationUrl || !accreditationExpiresOn) {
    throw new TecInputError("ISO/IEC 17025 accreditation body, certificate number, expiry, and public register URL are required.");
  }
  await requireConfirmedLaboratoryMailbox(user, laboratoryWebsite, contactEmail);
  const scope = await scopePdf(scopeDocument);
  if (!/^\S+@\S+\.\S+$/.test(contactEmail)) {
    throw new TecInputError("Enter a valid laboratory contact email.");
  }
  if (accreditationUrl) {
    try {
      const url = new URL(accreditationUrl);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    } catch {
      throw new TecInputError("Accreditation URL must be a complete http or https URL.");
    }
  }

  let normalizedJwk: string | null = null;
  if (publicKeyJwk || keyId) {
    if (!publicKeyJwk || !keyId) {
      throw new TecInputError("Provide both an Ed25519 public JWK and its key ID.");
    }
    try {
      const jwk = JSON.parse(publicKeyJwk) as JsonWebKey;
      if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x || jwk.d) {
        throw new Error();
      }
      normalizedJwk = JSON.stringify({
        kty: "OKP",
        crv: "Ed25519",
        x: jwk.x,
        use: "sig",
      });
    } catch {
      throw new TecInputError(
        "The signing key must be a public Ed25519 JWK and must not contain private key material.",
      );
    }
  }

  const db = getDb();
  const submittedAt = now();
  const id = `issuer_app_${crypto.randomUUID().replaceAll("-", "")}`;
  const documentId = `issuer_doc_${crypto.randomUUID().replaceAll("-", "")}`;
  const objectKey = `issuer-evidence/${membership.organization.id}/${id}/${documentId}.pdf`;
  const bucket = (env as unknown as { DOCUMENTS?: { put(key: string, bytes: ArrayBuffer, options: { httpMetadata: { contentType: string } }): Promise<unknown>; delete(key: string): Promise<unknown> } }).DOCUMENTS;
  if (!bucket) throw new Error("Private evidence storage unavailable.");
  const applicationInsert = db.insert(issuerApplications).values({
    id,
    organizationId: membership.organization.id,
    legalName,
    laboratoryAddress,
    laboratoryWebsite,
    authorityRole,
    accreditationStatus,
    accreditationBody,
    accreditationNumber,
    accreditationUrl,
    accreditationExpiresOn,
    scopeSummary,
    accreditedSites: accreditedSites.length ? JSON.stringify(accreditedSites) : null,
    accreditedAnalytes: accreditedAnalytes.length ? JSON.stringify(accreditedAnalytes) : null,
    methodFamilies,
    contactName,
    contactEmail,
    publicKeyJwk: normalizedJwk,
    keyId,
    keyAlgorithm: normalizedJwk ? "Ed25519" : null,
    attested: true,
    status: "submitted",
    submittedAt,
  });
  const organizationUpdate = db
    .update(organizations)
    .set({ issuerStatus: "application_submitted", updatedAt: submittedAt, ...(membership.organization.slug.startsWith("setup--") ? { name: legalName, slug: `${slugify(legalName)}-${crypto.randomUUID().slice(0, 8)}`, issuerCode: issuerCodeFor(legalName), website: laboratoryWebsite } : {}) })
    .where(eq(organizations.id, membership.organization.id));
  const auditInsert = db.insert(auditEvents).values({
    id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
    organizationId: membership.organization.id,
    actorUserId: user.userId,
    eventType: "issuer.application_submitted",
    entityType: "issuer_application",
    entityId: id,
    payload: JSON.stringify({
      accreditationBody,
      accreditationNumber,
      accreditationExpiresOn,
      accreditationStatus,
      laboratoryWebsite,
      keyId,
      keySubmitted: Boolean(normalizedJwk),
      signupVerificationVersion: 1,
      workEmailConfirmed: true,
    }),
    createdAt: submittedAt,
  });
  await bucket.put(objectKey, scope.bytes, { httpMetadata: { contentType: "application/pdf" } });
  try {
    await db.batch([applicationInsert, organizationUpdate, auditInsert,
      db.insert(issuerApplicationDocuments).values({ id: documentId, applicationId: id, organizationId: membership.organization.id, documentType: "accreditation_scope", objectKey, filename: scope.filename, mimeType: "application/pdf", size: scope.size, sha256: scope.sha256, uploadedByUserId: user.userId, createdAt: submittedAt }),
      db.insert(organizationNotifications).values({ id: `notice_${id}_submitted`, organizationId: membership.organization.id, eventType: "issuer.application_submitted", entityType: "issuer_application", entityId: id, title: "Lab application submitted", body: "Your application is awaiting independent ICS review. Issuing remains locked.", actionPath: "/dashboard/laboratory", createdAt: submittedAt }),
    ]);
  } catch (error) { await bucket.delete(objectKey); throw error; }
  return { id, status: "submitted", submittedAt };
}

export async function listIssuerApplicationsForAdmin(user: ChatGPTUser) {
  if (!isIcsAdmin(user)) throw new TecAuthorizationError("ICS administrator access required.");
  const db = getDb();
  const applications = await db
    .select({
      application: issuerApplications,
      organizationName: organizations.name,
      organizationWebsite: organizations.website,
      issuerCode: organizations.issuerCode,
      issuerStatus: organizations.issuerStatus,
    })
    .from(issuerApplications)
    .innerJoin(
      organizations,
      eq(issuerApplications.organizationId, organizations.id),
    )
    .orderBy(desc(issuerApplications.submittedAt));
  return Promise.all(applications.map(async (record) => {
    const [documents, checks] = await Promise.all([
      db
        .select()
        .from(issuerApplicationDocuments)
        .where(eq(issuerApplicationDocuments.applicationId, record.application.id))
        .orderBy(desc(issuerApplicationDocuments.createdAt)),
      db
        .select()
        .from(issuerVerificationChecks)
        .where(eq(issuerVerificationChecks.applicationId, record.application.id))
        .orderBy(asc(issuerVerificationChecks.checkType)),
    ]);
    return { ...record, documents, checks };
  }));
}

export async function reviewIssuerApplication(
  user: ChatGPTUser,
  applicationIdValue: string,
  value: Record<string, unknown>,
) {
  if (!isIcsAdmin(user)) throw new TecAuthorizationError("ICS administrator access required.");
  const applicationId = normalizeText(applicationIdValue, 120);
  const decision = normalizeText(value.decision, 32);
  const reviewNote = normalizeText(value.reviewNote, 1200);
  if (!applicationId || !["approve", "needs_information", "reject"].includes(decision)) {
    throw new TecInputError("Choose approve, needs_information, or reject.");
  }
  if (!reviewNote) throw new TecInputError("A review note is required.");

  const db = getDb();
  const [record] = await db
    .select({ application: issuerApplications, organization: organizations })
    .from(issuerApplications)
    .innerJoin(
      organizations,
      eq(issuerApplications.organizationId, organizations.id),
    )
    .where(eq(issuerApplications.id, applicationId))
    .limit(1);
  if (!record) throw new TecInputError("Issuer application not found.");
  await requireIndependentLabReviewer(user, record.organization.id, record.application.contactEmail);
  if (decision === "approve") {
    requireOrganizationIdentity(record.organization);
    const [submission] = await db.select().from(auditEvents).where(and(eq(auditEvents.entityId, applicationId), eq(auditEvents.eventType, "issuer.application_submitted"))).limit(1);
    let currentSignup = false;
    try { currentSignup = JSON.parse(submission?.payload || "{}").signupVerificationVersion === 1; } catch { currentSignup = false; }
    if (!currentSignup) throw new TecInputError("Complete the current laboratory signup verification before approval. Request a replacement application.");
  }
  if (record.application.status !== "submitted") {
    throw new TecInputError("Only a submitted issuer application can receive a final review decision.");
  }
  if (decision === "approve" && (!record.application.publicKeyJwk || !record.application.keyId)) {
    throw new TecInputError(
      "Approval requires an Ed25519 public key and key ID in the application.",
    );
  }

  const verificationChecks = await db
    .select()
    .from(issuerVerificationChecks)
    .where(eq(issuerVerificationChecks.applicationId, applicationId));
  const requiredChecks = ["identity", "accreditation", "scope", "key_control", "conformance"];
  const checkMap = new Map(verificationChecks.map((check) => [check.checkType, check]));
  if (decision === "approve") {
    const incomplete = requiredChecks.filter((checkType) => checkMap.get(checkType)?.status !== "passed");
    const manualChecks = verificationChecks.filter(check => ["identity", "accreditation", "scope"].includes(check.checkType));
    for (const check of manualChecks) {
      if (!check.reviewedByUserId || !check.reviewedByEmail || check.reviewedByUserId === user.userId || check.reviewedByEmail.toLowerCase() === user.email.toLowerCase()) {
        throw new TecAuthorizationError("Two different independent ICS admins must review identity, accreditation and scope. A second admin must give final approval.");
      }
      await requireIndependentLabReviewer({ ...user, userId: check.reviewedByUserId, email: check.reviewedByEmail }, record.organization.id, record.application.contactEmail);
      if (!isIcsAdmin({ ...user, email: check.reviewedByEmail })) throw new TecAuthorizationError("The first reviewer must still be an ICS administrator.");
    }
    if (incomplete.length) {
      throw new TecInputError(
        `Approval is locked until these verification gates pass: ${incomplete.join(", ")}.`,
      );
    }
  }

  const reviewedAt = now();
  const applicationStatus =
    decision === "approve"
      ? "approved"
      : decision === "needs_information"
        ? "needs_information"
        : "rejected";
  const issuerStatus =
    decision === "approve"
      ? "verified"
      : decision === "needs_information"
        ? "needs_information"
        : "rejected";
  const applicationUpdate = db
    .update(issuerApplications)
    .set({
      status: applicationStatus,
      reviewedAt,
      reviewNote,
    })
    .where(eq(issuerApplications.id, applicationId));
  const organizationUpdate = db
    .update(organizations)
    .set({
      issuerStatus,
      issuerPublicKeyJwk:
        decision === "approve" ? record.application.publicKeyJwk : record.organization.issuerPublicKeyJwk,
      issuerKeyId:
        decision === "approve" ? record.application.keyId : record.organization.issuerKeyId,
      issuerKeyAlgorithm:
        decision === "approve" ? "Ed25519" : record.organization.issuerKeyAlgorithm,
      issuerKeyVerifiedAt:
        decision === "approve"
          ? checkMap.get("key_control")?.reviewedAt ?? reviewedAt
          : record.organization.issuerKeyVerifiedAt,
      updatedAt: reviewedAt,
    })
    .where(eq(organizations.id, record.organization.id));
  const auditInsert = db.insert(auditEvents).values({
    id: `evt_${applicationId}_${applicationStatus}`,
    organizationId: record.organization.id,
    actorUserId: user.userId,
    eventType: `issuer.application_${applicationStatus}`,
    entityType: "issuer_application",
    entityId: applicationId,
    payload: JSON.stringify({
      decision,
      reviewNote,
      issuerCode: record.organization.issuerCode,
      keyId: record.application.keyId,
      verificationChecks: Object.fromEntries(
        requiredChecks.map((checkType) => [checkType, checkMap.get(checkType)?.status ?? "missing"]),
      ),
    }),
    createdAt: reviewedAt,
  });
  await db.batch([applicationUpdate, organizationUpdate, auditInsert,
    db.insert(organizationNotifications).values({ id: `notice_${applicationId}_${applicationStatus}`, organizationId: record.organization.id, eventType: `issuer.application_${applicationStatus}`, entityType: "issuer_application", entityId: applicationId, title: decision === "approve" ? "Lab application approved" : decision === "reject" ? "Lab application rejected" : "More information needed", body: decision === "approve" ? "Two independent ICS admins have approved your laboratory. Issuing requires your registered signing key." : "Open your laboratory application to read the ICS decision and next steps.", actionPath: "/dashboard/laboratory", createdAt: reviewedAt }),
  ]);
  return {
    id: applicationId,
    status: applicationStatus,
    issuerStatus,
    reviewedAt,
  };
}

export async function setLaboratoryAuthority(
  user: ChatGPTUser,
  organizationIdValue: string,
  actionValue: unknown,
  reasonValue: unknown,
) {
  if (!isIcsAdmin(user)) throw new TecAuthorizationError("ICS administrator access required.");
  const organizationId = normalizeText(organizationIdValue, 120);
  const action = normalizeText(typeof actionValue === "string" ? actionValue : "", 32);
  const reason = normalizeText(typeof reasonValue === "string" ? reasonValue : "", 1200);
  if (!organizationId || !["suspend", "revoke", "reinstate"].includes(action)) {
    throw new TecInputError("Choose suspend, revoke, or reinstate.");
  }
  if (!reason) throw new TecInputError("A reason is required.");
  const db = getDb();
  const [organization] = await db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
  if (!organization || organization.organizationType !== "laboratory") {
    throw new TecInputError("Laboratory not found.");
  }
  await requireIndependentLabReviewer(user, organization.id, organization.ownerEmail);
  const from = organization.issuerStatus;
  const to = action === "suspend" ? "suspended" : action === "revoke" ? "revoked" : "verified";
  if (action === "suspend" && from !== "verified") throw new TecInputError("Only a verified laboratory can be suspended.");
  if (action === "revoke" && !["verified", "suspended"].includes(from)) throw new TecInputError("Only a verified or suspended laboratory can be revoked.");
  if (action === "reinstate" && from !== "suspended") throw new TecInputError("Only a suspended laboratory can be reinstated. Revocation is permanent.");
  const changedAt = now();
  const eventType = action === "suspend" ? "issuer.suspended" : action === "revoke" ? "issuer.revoked" : "issuer.reinstated";
  await db.batch([
    db.update(organizations).set({ issuerStatus: to, updatedAt: changedAt }).where(and(eq(organizations.id, organization.id), eq(organizations.issuerStatus, from))),
    db.insert(auditEvents).values({
      id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
      organizationId: organization.id,
      actorUserId: user.userId,
      eventType,
      entityType: "organization",
      entityId: organization.id,
      payload: JSON.stringify({ from, to, reason }),
      createdAt: changedAt,
    }),
    db.insert(organizationNotifications).values({
      id: `notice_${crypto.randomUUID().replaceAll("-", "")}`,
      organizationId: organization.id,
      eventType: `issuer.${action}`,
      entityType: "organization",
      entityId: organization.id,
      title: action === "suspend" ? "Laboratory suspended" : action === "revoke" ? "Laboratory revoked" : "Laboratory reinstated",
      body: reason,
      actionPath: "/dashboard/laboratory",
      createdAt: changedAt,
    }),
  ]);
  return { id: organization.id, issuerStatus: to, changedAt };
}

export async function createApiKey(user: ChatGPTUser, labelValue: unknown, scopesValue?: unknown) {
  const membership = await getOrganizationForUser(user.userId);
  if (!membership) throw new TecAuthorizationError("Complete organization setup first.");
  if (membership.organization.organizationType === "laboratory") {
    assertOrganizationManager(membership.role, "create laboratory API keys");
  }

  let scopes: string[];
  try { scopes = normalizeApiScopes(scopesValue); } catch { throw new TecInputError("Choose valid API permissions."); }
  if (scopes.some((scope) => scope !== "read") && (membership.organization.organizationType !== "laboratory" || membership.organization.issuerStatus !== "verified")) {
    throw new TecAuthorizationError("Production write permissions require an ICS-verified laboratory.");
  }
  const label = normalizeText(labelValue, 60) || "Default key";
  const secret = randomCharacters(42).toLowerCase();
  const plainTextKey = `tec_live_${secret}`;
  const keyHash = await sha256(plainTextKey);
  const createdAt = now();
  const id = `key_${crypto.randomUUID().replaceAll("-", "")}`;

  const db = getDb();
  await db.batch([
    db.insert(apiKeys).values({
      id,
      organizationId: membership.organization.id,
      label,
      scopes: JSON.stringify(scopes),
      keyPrefix: plainTextKey.slice(0, 13),
      keyHash,
      lastFour: plainTextKey.slice(-4),
      createdByUserId: user.userId,
      createdAt,
    }),
    db.insert(auditEvents).values({
      id: `api_key_created:${id}`,
      organizationId: membership.organization.id,
      actorUserId: user.userId,
      eventType: "api_key.created",
      entityType: "api_key",
      entityId: id,
      payload: JSON.stringify({ scopes }),
      createdAt,
    }),
  ]);

  return { id, plainTextKey, label, scopes, createdAt };
}

export async function revokeApiKey(user: ChatGPTUser, keyIdValue: unknown) {
  const membership = await getOrganizationForUser(user.userId);
  if (!membership) throw new TecAuthorizationError("Complete organization setup first.");
  if (membership.organization.organizationType === "laboratory") {
    assertOrganizationManager(membership.role, "revoke laboratory API keys");
  }
  const keyId = normalizeText(keyIdValue, 80);
  if (!keyId) throw new TecInputError("API key id is required.");

  const db = getDb();
  const [key] = await db
    .select()
    .from(apiKeys)
    .where(
      and(
        eq(apiKeys.id, keyId),
        eq(apiKeys.organizationId, membership.organization.id),
      ),
    )
    .limit(1);
  if (!key) throw new TecAuthorizationError("API key not found for this organization.");
  if (key.revokedAt) return { id: keyId, revokedAt: key.revokedAt };

  const revokedAt = now();
  await db.batch([
    db.update(apiKeys).set({ revokedAt }).where(and(eq(apiKeys.id, keyId), isNull(apiKeys.revokedAt))),
    db.insert(auditEvents).values({
      id: `api_key_revoked:${keyId}`,
      organizationId: membership.organization.id,
      actorUserId: user.userId,
      eventType: "api_key.revoked",
      entityType: "api_key",
      entityId: keyId,
      createdAt: revokedAt,
    }),
  ]);
  return { id: keyId, revokedAt };
}

export async function authenticateApiRequest(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const match = authorization.match(/^Bearer\s+(tec_live_[a-z0-9]+)$/i);
  if (!match) throw new TecAuthorizationError("A valid TEC API bearer key is required.");

  const keyHash = await sha256(match[1]);
  const db = getDb();
  const [record] = await db
    .select({ key: apiKeys, organization: organizations })
    .from(apiKeys)
    .innerJoin(organizations, eq(apiKeys.organizationId, organizations.id))
    .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
    .limit(1);
  if (!record) throw new TecAuthorizationError("The TEC API key is invalid or revoked.");

  const scopes: string[] = JSON.parse(record.key.scopes);
  const requiredScope = apiRequestScope(request);
  const write = requiredScope !== "read";
  const verifiedLaboratory = record.organization.organizationType === "laboratory" && record.organization.issuerStatus === "verified";
  if (!requiredScope || (write && !verifiedLaboratory) || (!scopes.includes("*") && !scopes.includes(requiredScope))) {
    throw new TecAuthorizationError("This API key does not permit this operation.");
  }

  await db
    .update(apiKeys)
    .set({ lastUsedAt: now() })
    .where(eq(apiKeys.id, record.key.id));
  return record;
}

function validateCredentialInput(value: unknown): CredentialInput {
  const input = (value ?? {}) as Partial<CredentialInput>;
  const sampleName = normalizeText(input.sampleName);
  if (!sampleName) throw new TecInputError("sampleName is required.");
  if (!Array.isArray(input.results) || input.results.length === 0) {
    throw new TecInputError("At least one analytical result is required.");
  }
  if (input.results.length > 100) {
    throw new TecInputError("A credential may contain at most 100 results.");
  }

  const results = input.results.map((row, index) => {
    const analyte = normalizeText(row?.analyte, 100);
    const resultText = normalizeText(row?.resultText, 80);
    const unit = normalizeText(row?.unit, 40);
    if (!analyte || !resultText || !unit) {
      throw new TecInputError(
        `Result ${index + 1} requires analyte, resultText, and unit.`,
      );
    }
    return {
      analyte,
      symbol: normalizeText(row.symbol, 12) || undefined,
      resultText,
      numericValue:
        typeof row.numericValue === "number" && Number.isFinite(row.numericValue)
          ? row.numericValue
          : null,
      unit,
      loqText: normalizeText(row.loqText, 80) || undefined,
      method: normalizeText(row.method, 120) || undefined,
    };
  });

  let sourceDocument: SourceDocumentInput | undefined;
  if (input.sourceDocument) {
    if (typeof input.sourceDocument !== "object") {
      throw new TecInputError("sourceDocument must be an object.");
    }
    const sha = normalizeText(input.sourceDocument.sha256, 64).toLowerCase();
    const filename = normalizeText(input.sourceDocument.filename, 240);
    if (!/^[a-f0-9]{64}$/.test(sha) || !filename) {
      throw new TecInputError(
        "sourceDocument requires a lowercase SHA-256 fingerprint and filename.",
      );
    }
    sourceDocument = {
      sha256: sha,
      filename,
      reportNumber: normalizeText(input.sourceDocument.reportNumber, 120) || undefined,
      orderNumber: normalizeText(input.sourceDocument.orderNumber, 120) || undefined,
      intakeId: normalizeText(input.sourceDocument.intakeId, 120) || undefined,
      issuanceBasis:
        normalizeText(input.sourceDocument.issuanceBasis, 80) || undefined,
    };
  }

  return {
    sampleName,
    productSku: normalizeText(input.productSku, 100).toUpperCase().replace(/\s+/g, "-") || undefined,
    lotNumber: normalizeText(input.lotNumber, 120) || undefined,
    matrix: normalizeText(input.matrix, 120) || undefined,
    method: normalizeText(input.method, 160) || undefined,
    submittingParty: normalizeText(input.submittingParty, 160) || undefined,
    collectedAt: normalizeText(input.collectedAt, 40) || undefined,
    receivedAt: normalizeText(input.receivedAt, 40) || undefined,
    testedAt: normalizeText(input.testedAt, 40) || undefined,
    releasedAt: normalizeText(input.releasedAt, 40) || undefined,
    visibility: input.visibility === "controlled" ? "controlled" : "public",
    publish: Boolean(input.publish),
    proof: normalizeProof(input.proof),
    sourceDocument,
    results,
  };
}

export function canonicalizeCredential(value: unknown) {
  const input = validateCredentialInput(value);
  const tecrid = normalizeText((value as { tecrid?: unknown } | null)?.tecrid, 120).toUpperCase();
  if (!tecrid) {
    throw new TecInputError("The canonical payload requires the TECRID identifier so the laboratory signature covers it.");
  }
  if (!input.sourceDocument) {
    throw new TecInputError("The canonical payload requires the SHA-256 of the source PDF.");
  }
  const signed = issuanceSignedPayload(tecrid, input);
  return {
    canonicalPayload: JSON.stringify(signed),
    normalizedCredential: signed,
  };
}

function readIssuanceAnnotation(value: unknown) {
  const input = (value ?? {}) as Record<string, unknown>;
  const originalReportDate = normalizeText(input.originalReportDate, 10) || null;
  return {
    reportId: normalizeText(input.reportId, 120) || null,
    sampleId: normalizeText(input.sampleId, 120) || null,
    laboratorySite: normalizeText(input.laboratorySite, 180) || null,
    backfill: input.backfill === true,
    originalReportDate,
    originalReportDateValid: !originalReportDate || /^\d{4}-\d{2}-\d{2}$/.test(originalReportDate),
  };
}

async function findCredentialReference(organizationId: string, reportId: string | null, sampleId: string | null) {
  if (!reportId && !sampleId) return null;
  const matches = [
    ...(reportId ? [eq(credentials.issuerReportId, reportId)] : []),
    ...(sampleId ? [eq(credentials.issuerSampleId, sampleId)] : []),
  ];
  const identity = matches.length === 1 ? matches[0] : or(...matches);
  const rows = await getDb()
    .select({ identifier: credentials.identifier })
    .from(credentials)
    .where(and(eq(credentials.organizationId, organizationId), identity));
  const identifiers = [...new Set(rows.map((row) => row.identifier))];
  if (identifiers.length > 1) {
    throw new TecInputError("The report ID and sample ID already belong to different TECRIDs.");
  }
  return identifiers[0] ?? null;
}

async function accreditationScopeFor(organizationId: string) {
  const [application] = await getDb()
    .select({
      sites: issuerApplications.accreditedSites,
      analytes: issuerApplications.accreditedAnalytes,
    })
    .from(issuerApplications)
    .where(eq(issuerApplications.organizationId, organizationId))
    .orderBy(desc(issuerApplications.submittedAt))
    .limit(1);
  const sites = storedScopeList(application?.sites);
  const analytes = storedScopeList(application?.analytes);
  return {
    sites: sites.length ? sites : null,
    analytes: analytes.length ? analytes : null,
  };
}

async function existingCredentialForPdf(hash: string) {
  const [row] = await getDb()
    .select({ identifier: credentials.identifier })
    .from(credentials)
    .where(eq(credentials.sourceDocumentHash, hash))
    .limit(1);
  return row ?? null;
}

function errorMessages(error: unknown) {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  const messages: string[] = [];
  while (pending.length) {
    const current = pending.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof Error || typeof current === "string") messages.push(String(current instanceof Error ? current.message : current));
    if (typeof current === "object" && current && "cause" in current) pending.push((current as { cause?: unknown }).cause);
  }
  return messages;
}

function isPdfHashConflict(error: unknown) {
  return errorMessages(error).some((message) => /unique/i.test(message) && message.includes("source_document_hash"));
}

function isReferenceConflict(error: unknown) {
  return errorMessages(error).some((message) => /unique/i.test(message) && /issuer_report_id|issuer_sample_id|idx_credentials_org_report_id|idx_credentials_org_sample_id/.test(message));
}

export async function createCredential(
  organization: typeof organizations.$inferSelect,
  actorUserId: string | null,
  value: unknown,
  options: CredentialCreationOptions = {},
) {
  requireOrganizationIdentity(organization);
  if (organization.issuerStatus === "suspended" || organization.issuerStatus === "revoked") {
    throw new TecAuthorizationError(`This laboratory is ${organization.issuerStatus} and cannot mint TECRiDs.`);
  }
  const annotation = readIssuanceAnnotation(value);
  const existingReference = await findCredentialReference(organization.id, annotation.reportId, annotation.sampleId);
  if (existingReference) throw new TecExistingReferenceError(existingReference);
  if (!annotation.originalReportDateValid) throw new TecInputError("originalReportDate must use YYYY-MM-DD.");
  const input = validateCredentialInput(value);
  if (annotation.backfill && !annotation.originalReportDate) {
    throw new TecInputError("A backfilled record requires the original report date as YYYY-MM-DD.");
  }
  if (annotation.originalReportDate && input.releasedAt && input.releasedAt !== annotation.originalReportDate) {
    throw new TecInputError("The original report date must match releasedAt.");
  }
  const scope = await accreditationScopeFor(organization.id);
  const evaluated = evaluateAccreditationScope({
    laboratorySite: annotation.laboratorySite,
    analytes: input.results.map((row) => row.analyte),
    sites: scope.sites,
    accreditedAnalytes: scope.analytes,
  });
  const canPublish =
    organization.organizationType === "laboratory" &&
    organization.issuerStatus === "verified";
  if (input.publish && !canPublish) {
    throw new TecAuthorizationError(
      "Only an ICS-verified laboratory issuer can publish a public TEC. This record can be saved as a draft.",
    );
  }
  if (input.publish && input.visibility === "controlled" && !options.controlledRoutingAuthorized) {
    throw new TecAuthorizationError(
      "Controlled-result issuance requires a current routing authorization from the brand or ingredient supplier.",
    );
  }
  if (input.publish && input.visibility === "controlled" && !input.productSku) {
    throw new TecInputError("Controlled-result issuance requires productSku so the signed record can be bound to the authorized SKU.");
  }

  const bodyTecrid = normalizeText((value as { tecrid?: unknown } | null)?.tecrid, 120).toUpperCase();
  const reserved = options.reservedIdentifier
    ? normalizeText(options.reservedIdentifier, 120).toUpperCase()
    : "";
  if (reserved && bodyTecrid && reserved !== bodyTecrid) {
    throw new TecInputError("The TECRID in the signed request does not match the reserved identifier.");
  }
  const identifier = reserved || bodyTecrid || (input.publish ? "" : generateTecridIdentifier(organization.issuerCode));
  if (input.publish && !input.sourceDocument) {
    throw new TecInputError("Published issuance requires the SHA-256 fingerprint of the source PDF.");
  }
  if (input.publish && !identifier) {
    throw new TecInputError("Published issuance requires the TECRID identifier inside the signed payload. Reserve an identifier, then sign the canonical payload.");
  }
  if (reserved || bodyTecrid) {
    const prefix = `TECRID·${organization.issuerCode.toUpperCase()}-`;
    if (!identifier.startsWith(prefix)) {
      throw new TecAuthorizationError("The TECRID does not belong to this laboratory issuer.");
    }
  }
  if (input.sourceDocument) {
    const existing = await existingCredentialForPdf(input.sourceDocument.sha256);
    if (existing) throw new TecDuplicateDocumentError(existing.identifier);
  }
  const issued = Boolean(input.publish && canPublish);
  const createdAt = now();
  const signedPayload = JSON.stringify(issuanceSignedPayload(identifier, input));
  const proofDetails = issued
    ? await verifyIssuerProof(organization, signedPayload, input.proof)
    : null;
  const canonical = JSON.stringify({
    tecrid: identifier,
    issuer: organization.id,
    version: 1,
    status: issued ? "issued" : "draft",
    credential: issuerPayload(input),
    proof: proofDetails,
  });
  const fingerprint = issued ? await sha256(canonical) : null;
  const db = getDb();

  const credentialInsert = db.insert(credentials).values({
    identifier,
    organizationId: organization.id,
    status: issued ? "issued" : "draft",
    sampleName: input.sampleName,
    productSku: input.productSku ?? null,
    lotNumber: input.lotNumber ?? null,
    matrix: input.matrix ?? null,
    method: input.method ?? null,
    submittingParty: input.submittingParty ?? null,
    collectedAt: input.collectedAt ?? null,
    receivedAt: input.receivedAt ?? null,
    testedAt: input.testedAt ?? null,
    releasedAt: input.releasedAt ?? null,
    issuedAt: issued ? createdAt : null,
    version: 1,
    fingerprint,
    issuerSignature: proofDetails?.issuerSignature ?? null,
    issuerKeyId: proofDetails?.issuerKeyId ?? null,
    issuerPublicKeyJwk: proofDetails?.issuerPublicKeyJwk ?? null,
    issuerKeyVerifiedAt: proofDetails?.issuerKeyVerifiedAt ?? null,
    signatureAlgorithm: proofDetails?.signatureAlgorithm ?? null,
    signedPayload: proofDetails?.signedPayload ?? null,
    signedPayloadHash: proofDetails?.signedPayloadHash ?? null,
    legacyReportId: options.legacyReportId ?? null,
    sourceDocumentHash: input.sourceDocument?.sha256 ?? null,
    sourceDocumentName: input.sourceDocument?.filename ?? null,
    issuanceBasis:
      options.issuanceBasis ?? (annotation.backfill ? "backfill" : input.sourceDocument?.issuanceBasis ?? null),
    laboratoryReportNumber: input.sourceDocument?.reportNumber ?? null,
    laboratoryOrderNumber: input.sourceDocument?.orderNumber ?? null,
    issuerReportId: annotation.reportId,
    issuerSampleId: annotation.sampleId,
    laboratorySite: annotation.laboratorySite,
    siteOnCertificate: evaluated.siteOnCertificate,
    accreditationLabel: evaluated.accreditationLabel,
    backfilled: annotation.backfill,
    originalReportDate: annotation.originalReportDate,
    publicRecord: issued,
    visibility: input.visibility ?? "public",
    createdByUserId: actorUserId,
    createdAt,
    updatedAt: createdAt,
  });
  const resultInserts = input.results.map((row, sequence) =>
    db.insert(credentialResults).values({
      credentialIdentifier: identifier,
      analyte: row.analyte,
      symbol: row.symbol ?? null,
      resultText: row.resultText,
      numericValue: row.numericValue ?? null,
      unit: row.unit,
      loqText: row.loqText ?? null,
      method: row.method ?? input.method ?? null,
      onAccreditedScope: evaluated.analyteOnScope[sequence],
      sequence,
    }),
  );
  const versionInserts = issued && fingerprint
    ? [db.insert(credentialVersions).values({
      credentialIdentifier: identifier,
      version: 1,
      status: "issued",
      canonicalPayload: canonical,
      fingerprint,
      issuerSignature: proofDetails?.issuerSignature ?? null,
      issuerKeyId: proofDetails?.issuerKeyId ?? null,
      issuerPublicKeyJwk: proofDetails?.issuerPublicKeyJwk ?? null,
      issuerKeyVerifiedAt: proofDetails?.issuerKeyVerifiedAt ?? null,
      signatureAlgorithm: proofDetails?.signatureAlgorithm ?? null,
      signedPayload: proofDetails?.signedPayload ?? null,
      signedPayloadHash: proofDetails?.signedPayloadHash ?? null,
      changeType: "issuance",
      changeReason: "Original issuance",
      createdByUserId: actorUserId,
      createdAt,
    })]
    : [];
  const auditInsert = db.insert(auditEvents).values({
    id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
    organizationId: organization.id,
    actorUserId,
    eventType: issued ? "credential.issued" : "credential.draft_created",
    entityType: "credential",
    entityId: identifier,
    payload: JSON.stringify({
      resultCount: input.results.length,
      fingerprint,
      issuerKeyId: proofDetails?.issuerKeyId ?? null,
      signatureVerified: Boolean(proofDetails),
    }),
    createdAt,
  });
  try {
  await db.batch([
    credentialInsert,
    ...resultInserts,
    ...versionInserts,
    auditInsert,
    ...(issued ? [db.insert(organizationNotifications).values({
      id: crypto.randomUUID(), organizationId: organization.id, eventType: "credential.issued",
      title: "New TECRID issued", body: `${identifier} has been signed and issued.`,
      actionPath: `/records/${encodeURIComponent(identifier)}`, entityType: "credential", entityId: identifier, createdAt,
    })] : []),
  ]);
  } catch (error) {
    if (input.sourceDocument && isPdfHashConflict(error)) {
      const existing = await existingCredentialForPdf(input.sourceDocument.sha256);
      if (existing) throw new TecDuplicateDocumentError(existing.identifier);
    }
    if (isReferenceConflict(error)) {
      const existing = await findCredentialReference(organization.id, annotation.reportId, annotation.sampleId);
      if (existing) throw new TecExistingReferenceError(existing);
    }
    throw error;
  }

  return {
    tecrid: identifier,
    identifier,
    status: issued ? "issued" : "draft",
    fingerprint,
    signatureVerified: Boolean(proofDetails),
    visibility: input.visibility ?? "public",
    productSku: input.productSku ?? null,
  };
}

export async function getCredential(identifierValue: string, includeDraft = false) {
  const [primaryIdentifier, compatibilityIdentifier] =
    identifierCandidates(identifierValue);
  const db = getDb();
  const identifierCondition = or(
    eq(credentials.identifier, primaryIdentifier),
    eq(credentials.identifier, compatibilityIdentifier),
  );
  const condition = includeDraft
    ? identifierCondition
    : and(
        identifierCondition,
        eq(credentials.publicRecord, true),
      );
  const [record] = await db
    .select({ credential: credentials, issuer: organizations })
    .from(credentials)
    .innerJoin(organizations, eq(credentials.organizationId, organizations.id))
    .where(condition)
    .limit(1);
  if (!record) return null;
  const identifier = record.credential.identifier;

  const results = await db
    .select()
    .from(credentialResults)
    .where(eq(credentialResults.credentialIdentifier, identifier))
    .orderBy(asc(credentialResults.sequence));
  const storedVersions = await db
    .select({
      version: credentialVersions.version,
      status: credentialVersions.status,
      fingerprint: credentialVersions.fingerprint,
      canonicalPayload: credentialVersions.canonicalPayload,
      issuerSignature: credentialVersions.issuerSignature,
      issuerKeyId: credentialVersions.issuerKeyId,
      issuerPublicKeyJwk: credentialVersions.issuerPublicKeyJwk,
      issuerKeyVerifiedAt: credentialVersions.issuerKeyVerifiedAt,
      signatureAlgorithm: credentialVersions.signatureAlgorithm,
      signedPayload: credentialVersions.signedPayload,
      signedPayloadHash: credentialVersions.signedPayloadHash,
      changeType: credentialVersions.changeType,
      changeReason: credentialVersions.changeReason,
      createdAt: credentialVersions.createdAt,
    })
    .from(credentialVersions)
    .where(eq(credentialVersions.credentialIdentifier, identifier))
    .orderBy(desc(credentialVersions.version));
  const versions = storedVersions.length
    ? storedVersions
    : record.credential.fingerprint
      ? [
          {
            version: record.credential.version,
            status: record.credential.status,
            fingerprint: record.credential.fingerprint,
            canonicalPayload: null,
            issuerSignature: record.credential.issuerSignature,
            issuerKeyId: record.credential.issuerKeyId,
            issuerPublicKeyJwk: record.credential.issuerPublicKeyJwk,
            issuerKeyVerifiedAt: record.credential.issuerKeyVerifiedAt,
            signatureAlgorithm: record.credential.signatureAlgorithm,
            signedPayload: record.credential.signedPayload,
            signedPayloadHash: record.credential.signedPayloadHash,
            changeType: "legacy_issuance",
            changeReason: "Issued before the version register was introduced",
            createdAt: record.credential.issuedAt ?? record.credential.createdAt,
          },
        ]
      : [];
  const currentVersion = storedVersions[0] ?? null;
  const fingerprintValid = Boolean(
    currentVersion &&
      (await sha256(currentVersion.canonicalPayload)) === currentVersion.fingerprint &&
      currentVersion.fingerprint === record.credential.fingerprint,
  );
  const currentVersionConsistent = Boolean(
    currentVersion &&
      currentVersion.version === record.credential.version &&
      currentVersion.status === record.credential.status,
  );
  const issuerSignatureVerified = currentVersion
    ? await verifyStoredProof(currentVersion, {
        identifier: record.credential.identifier,
        sourceDocumentHash: record.credential.sourceDocumentHash,
        lotNumber: record.credential.lotNumber,
      })
    : false;
  return {
    ...record,
    results,
    versions,
    integrity: {
      fingerprintRecorded: Boolean(record.credential.fingerprint),
      fingerprintValid,
      issuerSignatureVerified,
      versionHistoryRecorded: storedVersions.length > 0,
      currentVersionConsistent,
    },
  };
}

export function publicCredentialDocument(
  record: NonNullable<Awaited<ReturnType<typeof getCredential>>>,
  options: { includeControlledResults?: boolean } = {},
) {
  const { credential, issuer, results, versions, integrity } = record;
  const resultsControlled = credential.visibility === "controlled" && !options.includeControlledResults;
  const document = {
    schemaVersion: "tec-registry/1.0-draft",
    type: "TestEvidenceCredential",
    tecrid: credential.identifier,
    status: credential.status,
    version: credential.version,
    issuedAt: credential.issuedAt,
    updatedAt: credential.updatedAt,
    visibility: credential.visibility,
    resultsAccess: resultsControlled
      ? { state: "controlled", grantRequired: true }
      : { state: "included", grantRequired: false },
    issuer: {
      code: issuer.issuerCode,
      name: issuer.name,
      status: issuer.issuerStatus,
      registryPath: `/issuers/${encodeURIComponent(issuer.issuerCode)}`,
    },
    subject: {
      sampleName: credential.sampleName,
      productSku: credential.productSku,
      lotNumber: credential.lotNumber,
      matrix: credential.matrix,
      method: credential.method,
      collectedAt: credential.collectedAt,
      receivedAt: credential.receivedAt,
      testedAt: credential.testedAt,
      releasedAt: credential.releasedAt,
      submittingParty: credential.submittingParty,
    },
    sourceDocument: credential.sourceDocumentHash
      ? {
          sha256: credential.sourceDocumentHash,
          filename: credential.sourceDocumentName,
          reportNumber: credential.laboratoryReportNumber,
          orderNumber: credential.laboratoryOrderNumber,
          issuanceBasis: credential.issuanceBasis,
          publicDocument: false,
        }
      : null,
    accreditation: credential.accreditationLabel
      ? {
          label: credential.accreditationLabel,
          site: credential.laboratorySite,
          siteOnCertificate: credential.siteOnCertificate === true,
          note: credential.accreditationLabel === "accredited"
            ? "The laboratory site is covered by the recorded certificate."
            : "This record is not labeled accredited. The laboratory site is not covered by the recorded certificate.",
        }
      : null,
    backfill: credential.backfilled
      ? {
          backfilled: true,
          originalReportDate: credential.originalReportDate,
          recordedAt: credential.createdAt,
          note: "Backfilled from a laboratory report. The original report date is preserved. The TECRID signature was recorded later.",
        }
      : null,
    results: resultsControlled ? [] : results.map((row) => ({
      analyte: row.analyte,
      symbol: row.symbol,
      resultText: row.resultText,
      numericValue: row.numericValue,
      unit: row.unit,
      loqText: row.loqText,
      method: row.method,
      sequence: row.sequence,
      onAccreditedScope: row.onAccreditedScope,
      ...(row.onAccreditedScope === false ? { scopeNote: "Not on the accredited scope." } : {}),
    })),
    integrity: {
      ...integrity,
      fingerprintAlgorithm: credential.fingerprint ? "SHA-256" : null,
      fingerprint: credential.fingerprint,
      issuerProof:
        resultsControlled
          ? {
              algorithm: credential.signatureAlgorithm,
              keyId: credential.issuerKeyId,
              keyReviewedAt: credential.issuerKeyVerifiedAt,
              publicKeyJwk: credential.issuerPublicKeyJwk
                ? JSON.parse(credential.issuerPublicKeyJwk)
                : null,
              signature: credential.issuerSignature,
              signedPayload: null,
              signedPayloadHash: credential.signedPayloadHash,
              payloadWithheld: true,
            }
          :
        integrity.issuerSignatureVerified
          ? {
              algorithm: credential.signatureAlgorithm,
              keyId: credential.issuerKeyId,
              keyReviewedAt: credential.issuerKeyVerifiedAt,
              publicKeyJwk: credential.issuerPublicKeyJwk
                ? JSON.parse(credential.issuerPublicKeyJwk)
                : null,
              signature: credential.issuerSignature,
              signedPayload: credential.signedPayload,
              signedPayloadHash: credential.signedPayloadHash,
            }
          : null,
    },
    versions: resultsControlled
      ? versions.map((version) => ({
          version: version.version,
          status: version.status,
          fingerprint: version.fingerprint,
          canonicalPayload: null,
          issuerSignature: null,
          issuerKeyId: version.issuerKeyId,
          issuerPublicKeyJwk: null,
          issuerKeyVerifiedAt: version.issuerKeyVerifiedAt,
          signatureAlgorithm: version.signatureAlgorithm,
          signedPayload: null,
          signedPayloadHash: version.signedPayloadHash,
          changeType: version.changeType,
          changeReason: version.changeReason,
          createdAt: version.createdAt,
          payloadWithheld: true,
        }))
      : versions,
    links: {
      human: `/records/${encodeURIComponent(credential.identifier)}`,
      json: `/api/v1/credentials/${encodeURIComponent(credential.identifier)}`,
      issuer: `/issuers/${encodeURIComponent(issuer.issuerCode)}`,
    },
    interpretationBoundary:
      "This record establishes issuer attribution, content integrity, and status. It does not by itself establish representative sampling, method suitability, regulatory compliance, or product safety.",
  };
  return redactUnentitledCommitments(document);
}

export async function createCredentialForUser(user: ChatGPTUser, value: unknown) {
  const membership = await getOrganizationForUser(user.userId);
  if (!membership) throw new TecAuthorizationError("Complete organization setup first.");
  assertOrganizationManager(membership.role, "issue laboratory reports");
  return createCredential(membership.organization, user.userId, value);
}

async function prepareCredentialRevision(
  organization: typeof organizations.$inferSelect,
  identifierValue: string,
  value: unknown,
) {
  const current = await getCredential(identifierValue, true);
  if (!current || current.credential.organizationId !== organization.id) {
    throw new TecAuthorizationError("The TECRID does not belong to this organization.");
  }
  if (!current.credential.publicRecord || !current.credential.fingerprint) {
    throw new TecInputError("Only an issued public TECRID can be corrected or revoked.");
  }
  if (current.credential.status === "revoked") {
    throw new TecInputError("Revoked is permanent. A revoked TECRID cannot be corrected or returned to issued.");
  }
  if (current.credential.status !== "issued") {
    throw new TecInputError("Only an issued TECRID can be corrected or revoked.");
  }
  const revision = (value ?? {}) as CredentialRevisionInput;
  const action = revision.action === "revoke" ? "revoke" : "correct";
  const reason = normalizeText(revision.reason, 600);
  if (!reason) throw new TecInputError("Every correction or revocation requires a public reason.");

  const preservedSourceDocument = current.credential.sourceDocumentHash
    ? {
        sha256: current.credential.sourceDocumentHash,
        filename: current.credential.sourceDocumentName || "source-report.pdf",
        reportNumber: current.credential.laboratoryReportNumber ?? undefined,
        orderNumber: current.credential.laboratoryOrderNumber ?? undefined,
        intakeId: current.credential.legacyReportId ?? undefined,
        issuanceBasis: current.credential.issuanceBasis ?? undefined,
      }
    : undefined;

  const input =
    action === "revoke"
      ? ({
          sampleName: current.credential.sampleName,
          productSku: current.credential.productSku ?? undefined,
          lotNumber: current.credential.lotNumber ?? undefined,
          matrix: current.credential.matrix ?? undefined,
          method: current.credential.method ?? undefined,
          submittingParty: current.credential.submittingParty ?? undefined,
          collectedAt: current.credential.collectedAt ?? undefined,
          receivedAt: current.credential.receivedAt ?? undefined,
          testedAt: current.credential.testedAt ?? undefined,
          releasedAt: current.credential.releasedAt ?? undefined,
          visibility: current.credential.visibility === "controlled" ? "controlled" : "public",
          publish: true,
          proof: normalizeProof(revision.proof),
          sourceDocument: preservedSourceDocument,
          results: current.results.map((row) => ({
            analyte: row.analyte,
            symbol: row.symbol ?? undefined,
            resultText: row.resultText,
            numericValue: row.numericValue,
            unit: row.unit,
            loqText: row.loqText ?? undefined,
            method: row.method ?? undefined,
          })),
        } satisfies CredentialInput)
      : validateCredentialInput({
          ...revision,
          productSku: current.credential.productSku ?? revision.productSku,
          visibility: current.credential.visibility,
          publish: true,
          sourceDocument: preservedSourceDocument ?? revision.sourceDocument,
        });
  if ((input.lotNumber ?? null) !== (current.credential.lotNumber ?? null)) {
    throw new TecInputError("Each TECRID is bound to exactly one lot and cannot be reassigned.");
  }
  if (current.credential.sourceDocumentHash && input.sourceDocument?.sha256 !== current.credential.sourceDocumentHash) {
    throw new TecInputError("A TECRID stays bound to its original PDF fingerprint.");
  }
  const version = current.credential.version + 1;
  const canonicalPayload = JSON.stringify(
    revisionPayload(
      current.credential.identifier,
      version,
      current.credential.fingerprint,
      action,
      reason,
      input,
    ),
  );
  return { current, input, action, reason, version, canonicalPayload };
}

export async function canonicalizeCredentialRevision(
  organization: typeof organizations.$inferSelect,
  identifierValue: string,
  value: unknown,
) {
  const prepared = await prepareCredentialRevision(
    organization,
    identifierValue,
    value,
  );
  return {
    tecrid: prepared.current.credential.identifier,
    version: prepared.version,
    action: prepared.action,
    canonicalPayload: prepared.canonicalPayload,
    normalizedRevision: JSON.parse(prepared.canonicalPayload),
  };
}

export async function createCredentialRevision(
  organization: typeof organizations.$inferSelect,
  actorUserId: string | null,
  identifierValue: string,
  value: unknown,
) {
  if (
    organization.organizationType !== "laboratory" ||
    organization.issuerStatus !== "verified"
  ) {
    throw new TecAuthorizationError(
      "Only an ICS-verified laboratory issuer can revise a public TECRID.",
    );
  }
  const prepared = await prepareCredentialRevision(
    organization,
    identifierValue,
    value,
  );
  const proof = normalizeProof((value as CredentialRevisionInput | null)?.proof);
  const proofDetails = await verifyIssuerProof(
    organization,
    prepared.canonicalPayload,
    proof,
  );
  const status = prepared.action === "revoke" ? "revoked" : "issued";
  const createdAt = now();
  const registryPayload = JSON.stringify({
    revision: JSON.parse(prepared.canonicalPayload),
    status,
    proof: proofDetails,
  });
  const fingerprint = await sha256(registryPayload);
  const identifier = prepared.current.credential.identifier;
  const db = getDb();

  const versionInsert = db.insert(credentialVersions).values({
    credentialIdentifier: identifier,
    version: prepared.version,
    status,
    canonicalPayload: registryPayload,
    fingerprint,
    issuerSignature: proofDetails.issuerSignature,
    issuerKeyId: proofDetails.issuerKeyId,
    issuerPublicKeyJwk: proofDetails.issuerPublicKeyJwk,
    issuerKeyVerifiedAt: proofDetails.issuerKeyVerifiedAt,
    signatureAlgorithm: proofDetails.signatureAlgorithm,
    signedPayload: proofDetails.signedPayload,
    signedPayloadHash: proofDetails.signedPayloadHash,
    changeType: prepared.action === "revoke" ? "revocation" : "correction",
    changeReason: prepared.reason,
    createdByUserId: actorUserId,
    createdAt,
  });

  const credentialUpdate = db
    .update(credentials)
    .set({
      status,
      sampleName: prepared.input.sampleName,
      productSku: prepared.input.productSku ?? null,
      lotNumber: prepared.input.lotNumber ?? null,
      matrix: prepared.input.matrix ?? null,
      method: prepared.input.method ?? null,
      submittingParty: prepared.input.submittingParty ?? null,
      collectedAt: prepared.input.collectedAt ?? null,
      receivedAt: prepared.input.receivedAt ?? null,
      testedAt: prepared.input.testedAt ?? null,
      releasedAt: prepared.input.releasedAt ?? null,
      visibility: prepared.input.visibility ?? "public",
      version: prepared.version,
      fingerprint,
      issuerSignature: proofDetails.issuerSignature,
      issuerKeyId: proofDetails.issuerKeyId,
      issuerPublicKeyJwk: proofDetails.issuerPublicKeyJwk,
      issuerKeyVerifiedAt: proofDetails.issuerKeyVerifiedAt,
      signatureAlgorithm: proofDetails.signatureAlgorithm,
      signedPayload: proofDetails.signedPayload,
      signedPayloadHash: proofDetails.signedPayloadHash,
      updatedAt: createdAt,
    })
    .where(eq(credentials.identifier, identifier));

  const resultStatements = prepared.action === "correct"
    ? [
        db.delete(credentialResults).where(
          eq(credentialResults.credentialIdentifier, identifier),
        ),
        db.insert(credentialResults).values(
          prepared.input.results.map((row, sequence) => ({
        credentialIdentifier: identifier,
        analyte: row.analyte,
        symbol: row.symbol ?? null,
        resultText: row.resultText,
        numericValue: row.numericValue ?? null,
        unit: row.unit,
        loqText: row.loqText ?? null,
        method: row.method ?? prepared.input.method ?? null,
        sequence,
          })),
        ),
      ]
    : [];
  const auditInsert = db.insert(auditEvents).values({
    id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
    organizationId: organization.id,
    actorUserId,
    eventType:
      prepared.action === "revoke" ? "credential.revoked" : "credential.corrected",
    entityType: "credential",
    entityId: identifier,
    payload: JSON.stringify({
      version: prepared.version,
      reason: prepared.reason,
      previousFingerprint: prepared.current.credential.fingerprint,
      fingerprint,
      issuerKeyId: proofDetails.issuerKeyId,
    }),
    createdAt,
  });
  await db.batch([
    versionInsert,
    credentialUpdate,
    ...resultStatements,
    auditInsert,
  ]);
  await notifyRevisionAudience({
    identifier,
    action: prepared.action === "revoke" ? "revoke" : "correct",
    reason: prepared.reason,
    version: prepared.version,
  });
  return {
    tecrid: identifier,
    identifier,
    version: prepared.version,
    status,
    fingerprint,
    signatureVerified: true,
  };
}

export async function listCredentialsForApi(organizationId: string) {
  const db = getDb();
  return db
    .select({
      identifier: credentials.identifier,
      status: credentials.status,
      sampleName: credentials.sampleName,
      productSku: credentials.productSku,
      lotNumber: credentials.lotNumber,
      visibility: credentials.visibility,
      issuedAt: credentials.issuedAt,
      version: credentials.version,
      publicRecord: credentials.publicRecord,
      createdAt: credentials.createdAt,
    })
    .from(credentials)
    .where(eq(credentials.organizationId, organizationId))
    .orderBy(desc(credentials.createdAt))
    .limit(100);
}

export async function getIssuer(issuerCodeValue: string) {
  const issuerCode = normalizeText(issuerCodeValue, 32).toUpperCase();
  if (!issuerCode) return null;
  const db = getDb();
  const [organization] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.issuerCode, issuerCode))
    .limit(1);
  if (!organization || organization.organizationType !== "laboratory" || !["verified", "suspended", "revoked"].includes(organization.issuerStatus)) return null;
  const [application] = await db
    .select({
      legalName: issuerApplications.legalName,
      accreditationBody: issuerApplications.accreditationBody,
      accreditationNumber: issuerApplications.accreditationNumber,
      accreditationUrl: issuerApplications.accreditationUrl,
      accreditationExpiresOn: issuerApplications.accreditationExpiresOn,
      scopeSummary: issuerApplications.scopeSummary,
      methodFamilies: issuerApplications.methodFamilies,
      status: issuerApplications.status,
      submittedAt: issuerApplications.submittedAt,
      reviewedAt: issuerApplications.reviewedAt,
    })
    .from(issuerApplications)
    .where(eq(issuerApplications.organizationId, organization.id))
    .orderBy(desc(issuerApplications.submittedAt))
    .limit(1);
  return {
    issuerCode: organization.issuerCode,
    name: organization.name,
    legalName: application?.legalName ?? organization.name,
    website: organization.website,
    issuerStatus: organization.issuerStatus,
    accreditation: {
      body: application?.accreditationBody ?? null,
      number: application?.accreditationNumber ?? null,
      url: application?.accreditationUrl ?? null,
      expiresOn: application?.accreditationExpiresOn ?? null,
    },
    verifiedScope: {
      summary: application?.scopeSummary ?? null,
      methodFamilies: application?.methodFamilies ?? null,
    },
    signingKey:
      organization.issuerStatus === "verified" && organization.issuerKeyVerifiedAt
        ? {
            keyId: organization.issuerKeyId,
            algorithm: organization.issuerKeyAlgorithm,
            verifiedAt: organization.issuerKeyVerifiedAt,
            publicKeyJwk: organization.issuerPublicKeyJwk
              ? JSON.parse(organization.issuerPublicKeyJwk)
              : null,
          }
        : null,
  };
}

export async function listVerifiedIssuers() {
  const db = getDb();
  return db
    .select({
      issuerCode: organizations.issuerCode,
      name: organizations.name,
      website: organizations.website,
      issuerKeyId: organizations.issuerKeyId,
      issuerKeyAlgorithm: organizations.issuerKeyAlgorithm,
      issuerKeyVerifiedAt: organizations.issuerKeyVerifiedAt,
    })
    .from(organizations)
    .where(eq(organizations.issuerStatus, "verified"))
    .orderBy(asc(organizations.name));
}

export async function processStripeEvent(event: {
  id: string;
  type: string;
  created?: number;
  data?: { object?: Record<string, unknown> };
}) {
  const db = getDb();
  const object = event.data?.object ?? {};
  const existing = await db
    .select({ id: billingEvents.id })
    .from(billingEvents)
    .where(eq(billingEvents.id, event.id))
    .limit(1);
  if (existing.length) return { duplicate: true };

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const customerDetails = (object.customer_details ?? {}) as Record<string, unknown>;
    const customerEmail = normalizeText(customerDetails.email, 254).toLowerCase() || null;
    const customerId = typeof object.customer === "string" ? object.customer : null;
    const subscriptionId = typeof object.subscription === "string" ? object.subscription : null;
    const paymentLinkId = typeof object.payment_link === "string" ? object.payment_link : null;
    const clientReferenceId = normalizeText(object.client_reference_id, 180) || null;
    const paymentStatus = normalizeText(object.payment_status, 32).toLowerCase();
    const paymentConfirmed =
      paymentStatus === "paid" ||
      paymentStatus === "no_payment_required" ||
      event.type === "checkout.session.async_payment_succeeded";
    const [referencedOrganization] = clientReferenceId && customerEmail
      ? await db
          .select()
          .from(organizations)
          .where(
            and(
              eq(organizations.id, clientReferenceId),
              eq(organizations.ownerEmail, customerEmail),
            ),
          )
          .limit(1)
      : [];
    const [emailOrganization] = !referencedOrganization && customerEmail
      ? await db
          .select()
          .from(organizations)
          .where(eq(organizations.ownerEmail, customerEmail))
          .limit(1)
      : [];
    const organization = referencedOrganization ?? emailOrganization;
    const processedAt = now();

    await db.insert(billingEvents).values({
      id: event.id,
      eventType: event.type,
      paymentLinkId,
      customerEmail,
      customerId,
      subscriptionId,
      amountTotal: typeof object.amount_total === "number" ? object.amount_total : null,
      currency: typeof object.currency === "string" ? object.currency : null,
      status: paymentConfirmed ? (organization ? "linked" : "pending") : "pending_payment",
      organizationId: paymentConfirmed ? organization?.id ?? null : null,
      payload: JSON.stringify({
        mode: object.mode,
        payment_status: paymentStatus,
        client_reference_id: clientReferenceId,
      }),
      createdAt: event.created ? new Date(event.created * 1000).toISOString() : processedAt,
      processedAt,
    });
    if (organization && paymentConfirmed) {
      await db
        .update(organizations)
        .set({
          plan: "founding",
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
          updatedAt: processedAt,
        })
        .where(eq(organizations.id, organization.id));
      await db.insert(auditEvents).values({
        id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
        organizationId: organization.id,
        eventType: "billing.founding_membership_started",
        entityType: "subscription",
        entityId: subscriptionId ?? event.id,
        createdAt: processedAt,
      });
    }
    return {
      processed: true,
      linked: Boolean(organization && paymentConfirmed),
      paymentConfirmed,
    };
  }

  if (
    event.type === "customer.subscription.updated" ||
    event.type === "customer.subscription.deleted"
  ) {
    const subscriptionId = typeof object.id === "string" ? object.id : null;
    const subscriptionStatus = typeof object.status === "string" ? object.status : "unknown";
    const active = ["active", "trialing", "past_due"].includes(subscriptionStatus);
    const [organization] = subscriptionId
      ? await db
          .select()
          .from(organizations)
          .where(eq(organizations.stripeSubscriptionId, subscriptionId))
          .limit(1)
      : [];
    const processedAt = now();
    await db.insert(billingEvents).values({
      id: event.id,
      eventType: event.type,
      subscriptionId,
      status: organization ? "linked" : "unmatched",
      organizationId: organization?.id ?? null,
      payload: JSON.stringify({ subscription_status: subscriptionStatus }),
      createdAt: event.created ? new Date(event.created * 1000).toISOString() : processedAt,
      processedAt,
    });
    if (organization) {
      await db
        .update(organizations)
        .set({ plan: active ? "founding" : "free", updatedAt: processedAt })
        .where(eq(organizations.id, organization.id));
    }
    return { processed: true, linked: Boolean(organization) };
  }

  await db.insert(billingEvents).values({
    id: event.id,
    eventType: event.type,
    status: "ignored",
    payload: JSON.stringify({ object: object.object ?? null }),
    createdAt: event.created ? new Date(event.created * 1000).toISOString() : now(),
    processedAt: now(),
  });
  return { processed: false };
}

export async function completeWorkspaceDetails(user: ChatGPTUser, input: { name?: unknown; website?: unknown }) {
  const membership = await getOrganizationForUser(user.userId);
  if (!membership || membership.organization.ownerUserId !== user.userId) throw new TecAuthorizationError("Only the workspace owner can set these details.");
  if (!membership.organization.slug.startsWith("setup--") || membership.organization.issuerStatus === "verified") throw new TecInputError("These details are already set. Contact ICS for legal identity changes.");
  const name = normalizeText(input.name);
  const website = normalizeText(input.website, 300) || null;
  if (name.length < 2) throw new TecInputError("Enter your organization name.");
  if (website) { try { const url = new URL(website); if (!["http:", "https:"].includes(url.protocol)) throw new Error(); } catch { throw new TecInputError("Enter a complete http or https website address."); } }
  const db = getDb();
  const updatedAt = now();
  const slug = `${slugify(name) || "organization"}-${crypto.randomUUID().slice(0, 8)}`;
  const issuerCode = issuerCodeFor(name);
  await db.batch([
    db.update(organizations).set({ name, website, slug, issuerCode, updatedAt }).where(and(eq(organizations.id, membership.organization.id), eq(organizations.slug, membership.organization.slug))),
    db.insert(auditEvents).values({ id: `evt_${crypto.randomUUID().replaceAll("-", "")}`, organizationId: membership.organization.id, actorUserId: user.userId, eventType: "organization.details_completed", entityType: "organization", entityId: membership.organization.id, payload: JSON.stringify({ name, website }), createdAt: updatedAt }),
  ]);
  return getOrganizationForUser(user.userId);
}
