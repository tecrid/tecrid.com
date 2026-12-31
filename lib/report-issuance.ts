import historicalReports from "./historical-report-reservations.json";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "../db";
import {
  auditEvents,
  organizationNotifications,
  organizations,
  reportReservations,
} from "../db/schema";
import {
  canonicalizeCredential,
  createCredential,
  generateTecridIdentifier,
  getCredential,
  TecAuthorizationError,
  TecInputError,
  requireOrganizationIdentity,
} from "./tec";
import {
  authorizeRoutingAuthorizationId,
  authorizeRoutingToken,
  deliverCredentialWithAuthorization,
} from "./evidence-routing";

const SOURCE_SYSTEMS = new Set(["generic", "labware", "labvantage", "starlims"]);

function clean(value: unknown, maximum = 240) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function normalizeSku(value: unknown) {
  return clean(value, 100).toUpperCase().replace(/\s+/g, "-");
}

function reservationDocument(reservation: typeof reportReservations.$inferSelect) {
  const resolverUrl = `https://tecrid.com/records/${encodeURIComponent(reservation.identifier)}`;
  return {
    id: reservation.id,
    tecrid: reservation.identifier,
    status: reservation.status,
    productName: reservation.productName,
    productSku: reservation.productSku,
    laboratoryReportNumber: reservation.laboratoryReportNumber,
    sourceSystem: reservation.sourceSystem,
    createdAt: reservation.createdAt,
    expiresAt: reservation.expiresAt,
    finalizedAt: reservation.finalizedAt,
    finalizedCredentialIdentifier: reservation.finalizedCredentialIdentifier,
    reportMark: {
      humanReadable: reservation.identifier,
      resolverUrl,
      qrData: resolverUrl,
      templateFields: {
        tecrid_identifier: reservation.identifier,
        tecrid_resolver_url: resolverUrl,
      },
    },
    links: {
      resolver: resolverUrl,
      finalize: `/api/v1/report-reservations/${encodeURIComponent(reservation.id)}/finalize`,
    },
  };
}

export async function reserveReportTecrid(
  organization: typeof organizations.$inferSelect,
  input: Record<string, unknown>,
) {
  requireOrganizationIdentity(organization);
  if (organization.organizationType !== "laboratory" || organization.issuerStatus !== "verified") {
    throw new TecAuthorizationError("Only an ICS-verified laboratory can reserve a production TECRID for a report.");
  }
  const productName = clean(input.productName, 180);
  const productSku = normalizeSku(input.productSku);
  const laboratoryReportNumber = clean(input.laboratoryReportNumber, 120) || null;
  const sourceSystem = clean(input.sourceSystem, 40).toLowerCase() || "generic";
  if (!productName || !productSku) throw new TecInputError("productName and productSku are required.");
  if (!SOURCE_SYSTEMS.has(sourceSystem)) {
    throw new TecInputError("sourceSystem must be generic, labware, labvantage, or starlims.");
  }

  const routingToken = clean(input.routingToken, 120);
  const routing = routingToken ? await authorizeRoutingToken(routingToken, organization.id) : null;
  if (routing) {
    if (routing.authorization.productSku !== productSku) {
      throw new TecInputError("productSku must match the SKU bound to the brand-controlled routing token.");
    }
    if (routing.authorization.productName.toLowerCase() !== productName.toLowerCase()) {
      throw new TecInputError("productName must match the product bound to the routing token.");
    }
  }

  const idempotencyKey = clean(input.idempotencyKey, 160) || null;
  if (input.idempotencyKey && (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length > 160)) {
    throw new TecInputError("idempotencyKey must be a string of at most 160 characters.");
  }
  const requestHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({
    productName, productSku, laboratoryReportNumber, sourceSystem,
    routingAuthorizationId: routing?.authorization.id ?? null,
  })))), byte => byte.toString(16).padStart(2, "0")).join("");
  const db = getDb();
  async function replay() {
    if (!idempotencyKey) return null;
    const [prior] = await db.select().from(reportReservations).where(and(
      eq(reportReservations.laboratoryOrganizationId, organization.id),
      eq(reportReservations.idempotencyKey, idempotencyKey),
    )).limit(1);
    if (!prior) return null;
    if (prior.requestHash !== requestHash) throw new TecInputError("Idempotency key already belongs to a different report request.");
    return reservationDocument(prior);
  }
  const prior = await replay();
  if (prior) return prior;
  const requestedHours = Number(input.expiresInHours);
  const expiresInHours = Number.isFinite(requestedHours)
    ? Math.max(1, Math.min(168, Math.round(requestedHours)))
    : 48;
  const id = `reservation_${crypto.randomUUID().replaceAll("-", "")}`;
  const identifier = generateTecridIdentifier(organization.issuerCode);
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + expiresInHours * 3_600_000).toISOString();
  const reservation = {
    id,
    identifier,
    laboratoryOrganizationId: organization.id,
    controllerOrganizationId: routing?.authorization.controllerOrganizationId ?? null,
    routingAuthorizationId: routing?.authorization.id ?? null,
    productName,
    productSku,
    laboratoryReportNumber,
    sourceSystem,
    idempotencyKey,
    requestHash,
    status: "reserved",
    expiresAt,
    createdAt,
  };
  try {
  await db.batch([
    db.insert(reportReservations).values(reservation),
    db.insert(auditEvents).values({
      id: crypto.randomUUID(),
      organizationId: organization.id,
      actorUserId: null,
      eventType: "report_tecrid.reserved",
      entityType: "report_reservation",
      entityId: id,
      payload: JSON.stringify({ identifier, productSku, sourceSystem, controllerOrganizationId: reservation.controllerOrganizationId }),
      createdAt,
    }),
  ]);
  } catch (error) {
    const concurrent = await replay();
    if (concurrent) return concurrent;
    throw error;
  }
  if (reservation.controllerOrganizationId) {
    await db.insert(organizationNotifications).values({
      id: crypto.randomUUID(),
      organizationId: reservation.controllerOrganizationId,
      eventType: "laboratory_report.reserved",
      title: `Laboratory report in preparation for ${productSku}`,
      body: `${organization.name} reserved ${identifier}. It is not issued until the final report is fingerprinted and signed.`,
      actionPath: "/dashboard/evidence-routing#laboratory-reports",
      entityType: "report_reservation",
      entityId: id,
      createdAt,
    });
  }
  return reservationDocument({
    ...reservation,
    finalizedCredentialIdentifier: null,
    finalizedAt: null,
  });
}

export async function listReportReservations(laboratoryOrganizationId: string) {
  const rows = await getDb()
    .select()
    .from(reportReservations)
    .where(eq(reportReservations.laboratoryOrganizationId, laboratoryOrganizationId))
    .orderBy(desc(reportReservations.createdAt))
    .limit(100);
  return rows.map(reservationDocument);
}

// Held Order #25258 reservation for the Kasandrinos 500 mL bottle.
// The production reservation row is not currently resolvable, so the public
// reserved page is served from this held record until Light Labs signs.
// Lot amended in place on 31 Dec 2026 to the bottle lot KAS 118 K/B (Karen).
export const HELD_KASANDRINOS_RESERVATION_ID = "TECRID·LLTIE5A-26-X2WX3UHC";

function heldKasandrinosReservation(identifier: string) {
  const normalized = identifier.replace(/^TECRID[:-]/, "TECRID·");
  if (normalized !== HELD_KASANDRINOS_RESERVATION_ID) return null;
  return {
    tecrid: HELD_KASANDRINOS_RESERVATION_ID,
    status: "reserved",
    reservedAt: null as string | null,
    expiresAt: null as string | null,
    expired: false,
    laboratory: {
      name: "Light Labs",
      code: "LLTIE5A",
      status: "verified",
    },
    productionAuthority: false,
    lotCode: "KAS 118 K/B",
    productSku: "KAS-EVOO-2026-001",
    laboratoryReportNumber: "25258",
    pendingLabel: "Pending Light Labs signature",
    note: "This identifier was reserved for report rendering. No analytical credential has been issued yet. Pending Light Labs signature. Lot KAS 118 K/B.",
  };
}

export async function getPublicReportReservation(identifierValue: string) {
  let identifier = "";
  try {
    identifier = clean(decodeURIComponent(identifierValue), 120).toUpperCase();
  } catch {
    identifier = clean(identifierValue, 120).toUpperCase();
  }
  if (!identifier) return null;
  const held = heldKasandrinosReservation(identifier);
  try {
  const [record] = await getDb()
    .select({ reservation: reportReservations, laboratory: organizations })
    .from(reportReservations)
    .innerJoin(organizations, eq(reportReservations.laboratoryOrganizationId, organizations.id))
    .where(eq(reportReservations.identifier, identifier))
    .limit(1);
  if (!record) {
    const report = historicalReports.find(item => item.tecrid === identifier);
    if (!report) return held;
    return {
      tecrid: report.tecrid,
      status: "pending_signature" as const,
      reportNumber: report.reportNumber,
      laboratory: { name: report.laboratoryName, code: report.issuerCode, status: "pending" },
      productionAuthority: false,
      note: "Historical report identifier reserved. Laboratory signature pending.",
    };
  }
  return {
    tecrid: record.reservation.identifier,
    status: record.reservation.status,
    reservedAt: record.reservation.createdAt,
    expiresAt: record.reservation.expiresAt,
    expired: record.reservation.status === "expired" || new Date(record.reservation.expiresAt).getTime() <= Date.now(),
    laboratory: {
      name: record.laboratory.name,
      code: record.laboratory.issuerCode,
      status: record.laboratory.issuerStatus,
    },
    productionAuthority: false,
    note: "This identifier was reserved for report rendering. No analytical credential has been issued yet.",
  };
  } catch (error) {
    if (held) return held;
    throw error;
  }
}

export async function finalizeReportTecrid(
  organization: typeof organizations.$inferSelect,
  reservationIdValue: unknown,
  input: Record<string, unknown>,
) {
  if (organization.organizationType !== "laboratory" || organization.issuerStatus !== "verified") {
    throw new TecAuthorizationError("Only a currently verified laboratory can finalize a report.");
  }
  const reservationId = clean(reservationIdValue, 120);
  const db = getDb();
  const [reservation] = await db
    .select()
    .from(reportReservations)
    .where(and(
      eq(reportReservations.id, reservationId),
      eq(reportReservations.laboratoryOrganizationId, organization.id),
    ))
    .limit(1);
  if (!reservation) throw new TecAuthorizationError("Report reservation not found for this laboratory.");
  // Recover a Worker interruption after the atomic credential insert but before
  // the reservation marker update. Never create a second credential.
  const existing = await getCredential(reservation.identifier);
  if (existing) {
    if (existing.credential.organizationId !== organization.id ||
        existing.credential.signedPayload !== canonicalizeCredential({ ...input, tecrid: reservation.identifier }).canonicalPayload) {
      throw new TecInputError("This reservation was already issued with different content.");
    }
    if (reservation.status !== "finalized") {
      await db.update(reportReservations).set({status: "finalized", finalizedCredentialIdentifier: reservation.identifier, finalizedAt: existing.credential.issuedAt}).where(eq(reportReservations.id, reservation.id));
    }
    return {
      reservation: reservationDocument({...reservation, status: "finalized", finalizedCredentialIdentifier: reservation.identifier, finalizedAt: existing.credential.issuedAt}),
      credential: existing ? { tecrid: existing.credential.identifier, status: existing.credential.status, fingerprint: existing.credential.fingerprint } : null,
      idempotent: true,
    };
  }
  if (reservation.status !== "reserved") throw new TecInputError("This report reservation is already being finalized.");
  if (new Date(reservation.expiresAt).getTime() <= Date.now()) {
    await db.update(reportReservations).set({ status: "expired" }).where(eq(reportReservations.id, reservation.id));
    throw new TecInputError("This report reservation expired before finalization. Reserve a new TECRID and render the report again.");
  }

  const productSku = normalizeSku(input.productSku);
  if (productSku !== reservation.productSku) {
    throw new TecInputError("productSku must match the reserved report.");
  }
  const sourceDocument = input.sourceDocument as Record<string, unknown> | undefined;
  const sourceHash = clean(sourceDocument?.sha256, 64).toLowerCase();
  const sourceFilename = clean(sourceDocument?.filename, 240);
  if (!/^[a-f0-9]{64}$/.test(sourceHash) || !sourceFilename.toLowerCase().endsWith(".pdf")) {
    throw new TecInputError("Finalization requires the SHA-256 fingerprint and filename of the final TECRID-marked PDF.");
  }
  if (reservation.laboratoryReportNumber) {
    const reportNumber = clean(sourceDocument?.reportNumber, 120);
    if (reportNumber !== reservation.laboratoryReportNumber) {
      throw new TecInputError("sourceDocument.reportNumber must match the reserved laboratory report number.");
    }
  }
  if (input.publish !== true) throw new TecInputError("A report reservation can only be finalized as an issued credential.");

  const routing = reservation.routingAuthorizationId
    ? await authorizeRoutingAuthorizationId(reservation.routingAuthorizationId, organization.id)
    : null;
  if (input.visibility === "controlled" && !routing) {
    throw new TecAuthorizationError("Controlled findings require a current brand-controlled routing authorization.");
  }
  const [claimed] = await db
    .update(reportReservations)
    .set({ status: "finalizing" })
    .where(and(eq(reportReservations.id, reservation.id), eq(reportReservations.status, "reserved")))
    .returning({ id: reportReservations.id });
  if (!claimed) throw new TecInputError("This report reservation is already being finalized.");

  let credential;
  try {
    credential = await createCredential(organization, null, input, {
      reservedIdentifier: reservation.identifier,
      controlledRoutingAuthorized: Boolean(routing),
      issuanceBasis: "report_reservation",
    });
  } catch (error) {
    await db.update(reportReservations).set({ status: "reserved" }).where(and(
      eq(reportReservations.id, reservation.id),
      eq(reportReservations.status, "finalizing"),
    ));
    throw error;
  }

  const finalizedAt = new Date().toISOString();
  await db.batch([
    db.update(reportReservations).set({
      status: "finalized",
      finalizedCredentialIdentifier: credential.identifier,
      finalizedAt,
    }).where(eq(reportReservations.id, reservation.id)),
    db.insert(auditEvents).values({
      id: crypto.randomUUID(),
      organizationId: organization.id,
      actorUserId: null,
      eventType: "report_tecrid.finalized",
      entityType: "report_reservation",
      entityId: reservation.id,
      payload: JSON.stringify({ identifier: credential.identifier, sourceHash, productSku }),
      createdAt: finalizedAt,
    }),
  ]);

  let routingResult = null;
  let routingWarning = null;
  if (routing) {
    try {
      routingResult = await deliverCredentialWithAuthorization(routing, credential.identifier);
    } catch (error) {
      routingWarning = error instanceof Error ? error.message : "The TECRID was issued, but automatic delivery needs retry.";
    }
  }
  const finalizedReservation = {
    ...reservation,
    status: "finalized",
    finalizedCredentialIdentifier: credential.identifier,
    finalizedAt,
  };
  return {
    reservation: reservationDocument(finalizedReservation),
    credential,
    routing: routingResult,
    routingWarning,
    idempotent: false,
  };
}
