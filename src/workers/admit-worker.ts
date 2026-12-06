import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../shared/db.js';
import { admitCards, allocations, applications, users } from '../db/schema.js';
import { putObject } from '../shared/storage.js';
import { signQrToken } from '../shared/security.js';
import { consumeQueue, publishEvent, QUEUES } from '../shared/broker.js';
import type { EventEnvelope } from '../shared/events.js';
import { runMigrations } from '../db/migrate.js';

/**
 * Generates an official PDF admit card buffer with QR code using PDFKit + QRCode.
 */
export async function buildAdmitCardPdf(data: {
  rollNumber: string;
  candidateName: string;
  dob: string;
  centreName: string;
  districtCode: string;
  shiftCode: string;
  seatNo: number;
  isGroundFloor: boolean;
  hasScribe: boolean;
  photoVersion: number;
  allocationVersion: number;
  qrToken: string;
}): Promise<Buffer> {
  const qrPngBuffer = await QRCode.toBuffer(
    JSON.stringify({ qrToken: data.qrToken, roll: data.rollNumber }),
    { width: 140, margin: 1 }
  );

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(11).fillColor('#555555').text('SAPTAGIRI STATE RECRUITMENT BOARD — OFFICIAL ADMIT CARD', { align: 'left' });
    doc.moveDown(0.3);
    doc.fontSize(20).fillColor('#1d1917').text(`Roll Number: ${data.rollNumber}`);
    doc.moveDown(0.5);
    doc.fontSize(12).fillColor('#1d1917');
    doc.text(`Candidate Name: ${data.candidateName}`);
    doc.text(`Date of Birth: ${data.dob}`);
    doc.text(`Exam Centre: ${data.centreName} (${data.districtCode})`);
    doc.text(`Shift: ${data.shiftCode} | Seat No: ${data.seatNo}`);
    doc.text(`Accessibility: Ground Floor=${data.isGroundFloor ? 'YES' : 'NO'} | Scribe=${data.hasScribe ? 'YES' : 'NO'}`);
    doc.text(`Versions: Allocation v${data.allocationVersion} · Photo v${data.photoVersion}`);
    doc.moveDown(0.6);
    doc.fontSize(10).fillColor('#8f3428').text(`Cryptographic QR Token: ${data.qrToken}`);
    doc.moveDown(0.6);
    doc.image(qrPngBuffer, { width: 130, height: 130 });
    doc.end();
  });
}

/**
 * Handles AdmitCardRequested & PhotoUpdated events idempotently.
 */
export async function handleAdmitCardEvent(event: EventEnvelope): Promise<void> {
  const db = await getDb();
  const p = event.payload;

  if (event.eventType === 'PhotoUpdated') {
    const applicationId = Number(p.applicationId);
    const photoVersion = Number(p.photoVersion);
    const allocRows = await db
      .select()
      .from(allocations)
      .where(and(eq(allocations.applicationId, applicationId), eq(allocations.status, 'ACTIVE')));
    if (allocRows.length === 0) return; // Not allocated yet
    const alloc = allocRows[0];

    // Invalidate previous active card(s)
    const prevCards = await db
      .select()
      .from(admitCards)
      .where(and(eq(admitCards.applicationId, applicationId), eq(admitCards.status, 'ACTIVE')));
    await db
      .update(admitCards)
      .set({ status: 'INVALIDATED' })
      .where(eq(admitCards.applicationId, applicationId));

    for (const old of prevCards) {
      await publishEvent({
        eventId: `inv-photo-${old.id}-${photoVersion}`,
        eventType: 'AdmitCardInvalidated',
        schemaVersion: 2,
        correlationId: event.correlationId,
        occurredAt: new Date().toISOString(),
        payload: {
          rollNumber: alloc.rollNumber,
          qrToken: old.qrToken,
          reason: `Superseded by photo v${photoVersion}`,
        },
      });
    }

    const newQr = signQrToken(alloc.rollNumber, alloc.allocationVersion, photoVersion);
    await db
      .insert(admitCards)
      .values({
        applicationId,
        rollNumber: alloc.rollNumber,
        allocationVersion: alloc.allocationVersion,
        photoVersion,
        qrToken: newQr,
        status: 'PENDING',
      })
      .onConflictDoNothing();

    // Continue immediately to render PDF
    await renderAndActivateCard(alloc.rollNumber, newQr, alloc.allocationVersion, photoVersion, event.correlationId);
    return;
  }

  if (event.eventType === 'AdmitCardRequested') {
    const rollNumber = String(p.rollNumber);
    const qrToken = String(p.qrToken);
    const allocationVersion = Number(p.allocationVersion);
    const photoVersion = Number(p.photoVersion);
    await renderAndActivateCard(rollNumber, qrToken, allocationVersion, photoVersion, event.correlationId);
  }
}

async function renderAndActivateCard(
  rollNumber: string,
  qrToken: string,
  allocationVersion: number,
  photoVersion: number,
  correlationId: string
) {
  const db = await getDb();
  const cardRows = await db.select().from(admitCards).where(eq(admitCards.qrToken, qrToken));
  if (cardRows.length === 0) return;
  const card = cardRows[0];

  // Idempotent guard: already ACTIVE or INVALIDATED? Skip!
  if (card.status === 'ACTIVE' || card.status === 'INVALIDATED') return;

  const allocRows = await db.select().from(allocations).where(eq(allocations.rollNumber, rollNumber));
  if (allocRows.length === 0) return;
  const alloc = allocRows[0];

  // Always check latest photoVersion from portal if available
  const appRows = await db.select().from(applications).where(eq(applications.id, alloc.applicationId));
  const userRows = appRows[0] ? await db.select().from(users).where(eq(users.id, appRows[0].userId)) : [];

  const pdfBuffer = await buildAdmitCardPdf({
    rollNumber: alloc.rollNumber,
    candidateName: userRows[0]?.fullName ?? alloc.candidateName,
    dob: alloc.dob,
    centreName: alloc.centreName,
    districtCode: alloc.districtCode,
    shiftCode: alloc.shiftCode,
    seatNo: alloc.seatNo,
    isGroundFloor: alloc.isGroundFloor,
    hasScribe: alloc.hasScribe,
    photoVersion,
    allocationVersion,
    qrToken,
  });

  const pdfObjectKey = `admit-cards/${rollNumber}-a${allocationVersion}-p${photoVersion}.pdf`;
  await putObject(pdfObjectKey, pdfBuffer, 'application/pdf');

  await db
    .update(admitCards)
    .set({ pdfObjectKey, status: 'ACTIVE', generatedAt: new Date() })
    .where(and(eq(admitCards.id, card.id), eq(admitCards.status, 'PENDING')));

  await publishEvent({
    eventId: `admit-gen-${rollNumber}-a${allocationVersion}-p${photoVersion}`,
    eventType: 'AdmitCardGenerated',
    schemaVersion: 2,
    correlationId,
    occurredAt: new Date().toISOString(),
    payload: {
      rollNumber,
      applicationId: alloc.applicationId,
      centreName: alloc.centreName,
      shiftCode: alloc.shiftCode,
      qrToken,
      pdfObjectKey,
      allocationVersion,
      photoVersion,
    },
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  (async () => {
    await runMigrations();
    await consumeQueue(QUEUES.ADMIT_CARDS, handleAdmitCardEvent, 3);
    console.log('[admit-worker] Consuming q.admit-cards (priority-enabled)...');
  })();
}
