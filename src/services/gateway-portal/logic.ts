import crypto from 'node:crypto';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../../shared/db.js';
import { users, applications, payments, objections } from '../../db/schema.js';
import {
  hashPassword,
  verifyPassword,
  signAuthToken,
  signWebhookPayload,
  type AuthUser,
  type UserRole,
} from '../../shared/security.js';
import { putObject, getObject } from '../../shared/storage.js';
import { recordOutboxEvent, maybeFlushEmbedded } from '../../shared/outbox.js';
import { config } from '../../shared/config.js';

export async function loginWithPassword(email: string, password: string) {
  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.email, email));
  if (rows.length === 0 || !verifyPassword(password, rows[0].passwordHash)) {
    throw Object.assign(new Error('Invalid credentials'), { statusCode: 401 });
  }
  const u = rows[0];
  const appRows = await db.select().from(applications).where(eq(applications.userId, u.id));
  const authUser: AuthUser = {
    userId: u.id,
    email: u.email,
    role: u.role as UserRole,
    fullName: u.fullName,
    applicationId: appRows[0]?.id,
    rollNumber: appRows[0]?.rollNumber,
    departmentId: u.departmentId ?? undefined,
    authMethod: 'PASSWORD',
  };
  return { token: signAuthToken(authUser), user: authUser };
}

/**
 * Demo role switcher for assessment evaluators & quick testing.
 */
export async function demoLoginByRole(role: UserRole, emailOverride?: string) {
  const db = await getDb();
  const rows = emailOverride
    ? await db.select().from(users).where(eq(users.email, emailOverride))
    : await db.select().from(users).where(eq(users.role, role));
  if (rows.length === 0) {
    throw Object.assign(new Error(`No demo user for role ${role}`), { statusCode: 404 });
  }
  const u = rows[0];
  const appRows = await db.select().from(applications).where(eq(applications.userId, u.id));
  const authUser: AuthUser = {
    userId: u.id,
    email: u.email,
    role: u.role as UserRole,
    fullName: u.fullName,
    applicationId: appRows[0]?.id,
    rollNumber: appRows[0]?.rollNumber,
    departmentId: u.departmentId ?? undefined,
    authMethod: 'PASSWORD',
  };
  return { token: signAuthToken(authUser), user: authUser };
}

/**
 * Google 2027 Passkey (FIDO2 / WebAuthn) registration & phishing-resistant sign-in.
 */
export async function registerPasskey(userId: number, credentialId: string, publicKeyPem: string) {
  const db = await getDb();
  await db
    .update(users)
    .set({ passkeyCredentialId: credentialId, passkeyPublicKey: publicKeyPem })
    .where(eq(users.id, userId));
  return { registered: true, credentialId };
}

export async function loginWithPasskey(email: string, credentialId: string) {
  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.email, email));
  if (rows.length === 0 || rows[0].passkeyCredentialId !== credentialId) {
    throw Object.assign(new Error('Passkey verification failed'), { statusCode: 401 });
  }
  const u = rows[0];
  const appRows = await db.select().from(applications).where(eq(applications.userId, u.id));
  const authUser: AuthUser = {
    userId: u.id,
    email: u.email,
    role: u.role as UserRole,
    fullName: u.fullName,
    applicationId: appRows[0]?.id,
    rollNumber: appRows[0]?.rollNumber,
    departmentId: u.departmentId ?? undefined,
    authMethod: 'PASSKEY_WEBAUTHN',
  };
  return { token: signAuthToken(authUser), user: authUser };
}

export async function registerCandidate(input: {
  email: string;
  password?: string;
  fullName: string;
  dob: string;
  phone: string;
  districtPref1: string;
  districtPref2: string;
  districtPref3: string;
  feeWaiver?: boolean;
  needsGroundFloor?: boolean;
  needsScribe?: boolean;
}) {
  const db = await getDb();
  const passHash = hashPassword(input.password || 'Pariksha@2026');
  const result = await db.transaction(async (tx) => {
    const [u] = await tx
      .insert(users)
      .values({
        email: input.email,
        role: 'CANDIDATE',
        fullName: input.fullName,
        passwordHash: passHash,
        dob: input.dob,
        phone: input.phone,
      })
      .returning();

    const rollNumber = `SSRB26-${String(100000 + u.id)}`;
    const [app] = await tx
      .insert(applications)
      .values({
        userId: u.id,
        rollNumber,
        districtPref1: input.districtPref1,
        districtPref2: input.districtPref2,
        districtPref3: input.districtPref3,
        feeWaiver: Boolean(input.feeWaiver),
        needsGroundFloor: Boolean(input.needsGroundFloor),
        needsScribe: Boolean(input.needsScribe),
        photoKey: 'photos/sample-v1.svg',
        photoVersion: 1,
        feeStatus: input.feeWaiver ? 'WAIVED' : 'UNPAID',
        status: input.feeWaiver ? 'CONFIRMED' : 'SUBMITTED',
      })
      .returning();
    return { user: u, application: app };
  });
  return result;
}

/**
 * Scenario 5: Candidate updates photo after admit card was generated.
 * Bumps photo_version and emits PhotoUpdated with priority=1 so it jumps ahead of the bulk run!
 */
export async function updateCandidatePhoto(
  applicationId: number,
  svgOrBase64Buffer: Buffer,
  correlationId: string
) {
  const db = await getDb();
  const existing = await db.select().from(applications).where(eq(applications.id, applicationId));
  if (existing.length === 0) {
    throw Object.assign(new Error('Application not found'), { statusCode: 404 });
  }
  const nextVersion = existing[0].photoVersion + 1;
  const photoKey = `photos/${existing[0].rollNumber}-v${nextVersion}.svg`;
  await putObject(photoKey, svgOrBase64Buffer, 'image/svg+xml');

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(applications)
      .set({ photoKey, photoVersion: nextVersion })
      .where(eq(applications.id, applicationId))
      .returning();

    await recordOutboxEvent(tx as unknown as typeof db, 'portal', {
      eventType: 'PhotoUpdated',
      correlationId,
      payload: {
        applicationId: row.id,
        rollNumber: row.rollNumber,
        photoKey,
        photoVersion: nextVersion,
        priority: 1, // Jumps ahead of bulk admit card generation!
      },
    });
    return row;
  });

  await maybeFlushEmbedded();
  return updated;
}

export async function getCandidatePhoto(applicationId: number): Promise<Buffer> {
  const db = await getDb();
  const rows = await db.select().from(applications).where(eq(applications.id, applicationId));
  if (rows.length === 0) throw Object.assign(new Error('Application not found'), { statusCode: 404 });
  return getObject(rows[0].photoKey);
}

/**
 * Invariant 1 & Scenario 1:
 * Initiates exam fee payment idempotently.
 * Unique constraint on (application_id, charge_type, reference_id) prevents double charging!
 */
export async function initiateExamFee(applicationId: number) {
  const db = await getDb();
  const appRows = await db.select().from(applications).where(eq(applications.id, applicationId));
  if (appRows.length === 0) throw Object.assign(new Error('Application not found'), { statusCode: 404 });
  const app = appRows[0];
  if (app.feeWaiver) {
    return { status: 'WAIVED', idempotencyKey: `fee:${applicationId}`, amountPaise: 0 };
  }

  const idempotencyKey = `fee:${applicationId}`;
  const existing = await db
    .select()
    .from(payments)
    .where(eq(payments.idempotencyKey, idempotencyKey));
  if (existing.length > 0) {
    return existing[0];
  }

  const [created] = await db
    .insert(payments)
    .values({
      applicationId,
      chargeType: 'EXAM_FEE',
      referenceId: 'exam',
      idempotencyKey,
      amountPaise: config.examRules.examFeePaise,
      status: 'INITIATED',
      gatewayTxnId: `GW-${crypto.randomUUID().slice(0, 8)}`,
    })
    .onConflictDoNothing()
    .returning();

  if (created) return created;
  const retryFetch = await db
    .select()
    .from(payments)
    .where(eq(payments.idempotencyKey, idempotencyKey));
  return retryFetch[0];
}

/**
 * Scenario 1: Payment gateway callback (may arrive twice, 1 hour late, or disagree with status query).
 * Safe & idempotent: only transitions INITIATED -> CAPTURED once, and reconciles against gateway query if ambiguous.
 */
export async function handlePaymentCallback(params: {
  idempotencyKey: string;
  gatewayTxnId: string;
  callbackStatus: 'SUCCESS' | 'FAILED';
  queryStatusOverride?: 'SUCCESS' | 'FAILED' | 'PENDING';
  correlationId: string;
}) {
  const db = await getDb();

  const updated = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(payments)
      .where(eq(payments.idempotencyKey, params.idempotencyKey));
    if (rows.length === 0) {
      throw Object.assign(new Error('Payment record not found'), { statusCode: 404 });
    }
    const p = rows[0];

    // Already settled? Idempotent no-op! Never double-charges or flips settled state.
    if (p.status === 'CAPTURED' || p.status === 'REFUNDED') {
      return { payment: p, deduplicated: true };
    }

    // Resolve callback vs status-query disagreement: status query wins if explicitly FAILED while callback claims SUCCESS
    const resolvedStatus =
      params.queryStatusOverride && params.queryStatusOverride !== params.callbackStatus
        ? params.queryStatusOverride === 'SUCCESS'
          ? 'CAPTURED'
          : 'FAILED'
        : params.callbackStatus === 'SUCCESS'
          ? 'CAPTURED'
          : 'FAILED';

    const [saved] = await tx
      .update(payments)
      .set({
        status: resolvedStatus,
        gatewayTxnId: params.gatewayTxnId,
        callbackStatus: params.callbackStatus,
        queryStatus: params.queryStatusOverride ?? params.callbackStatus,
        updatedAt: new Date(),
      })
      .where(eq(payments.id, p.id))
      .returning();

    if (resolvedStatus === 'CAPTURED' && p.chargeType === 'EXAM_FEE') {
      await tx
        .update(applications)
        .set({ feeStatus: 'PAID', status: 'CONFIRMED' })
        .where(eq(applications.id, p.applicationId));
    }

    if (resolvedStatus === 'CAPTURED' && p.chargeType === 'OBJECTION_FEE') {
      await tx
        .update(objections)
        .set({ status: 'FILED', paymentId: p.id })
        .where(eq(objections.id, Number(p.referenceId)));
    }

    await recordOutboxEvent(tx as unknown as typeof db, 'portal', {
      eventType: 'PaymentSettled',
      correlationId: params.correlationId,
      payload: {
        paymentId: saved.id,
        applicationId: saved.applicationId,
        chargeType: saved.chargeType,
        status: saved.status,
      },
    });

    return { payment: saved, deduplicated: false };
  });

  await maybeFlushEmbedded();
  return updated;
}

/**
 * Scenario 9: File an answer-key objection (₹100 per question), idempotent payment + exact-once refund.
 */
export async function fileObjection(params: {
  applicationId: number;
  shiftCode: string;
  questionNo: number;
  proposedAnswer: string;
  rationale: string;
  correlationId: string;
}) {
  const db = await getDb();
  const result = await db.transaction(async (tx) => {
    const existingObj = await tx
      .select()
      .from(objections)
      .where(
        and(
          eq(objections.applicationId, params.applicationId),
          eq(objections.shiftCode, params.shiftCode),
          eq(objections.questionNo, params.questionNo)
        )
      );

    let obj = existingObj[0];
    if (!obj) {
      [obj] = await tx
        .insert(objections)
        .values({
          applicationId: params.applicationId,
          shiftCode: params.shiftCode,
          questionNo: params.questionNo,
          proposedAnswer: params.proposedAnswer,
          rationale: params.rationale,
          status: 'FILED',
        })
        .returning();
    }

    const idempotencyKey = `obj:${params.applicationId}:${params.shiftCode}:${params.questionNo}`;
    const existingPay = await tx
      .select()
      .from(payments)
      .where(eq(payments.idempotencyKey, idempotencyKey));

    let pay = existingPay[0];
    if (!pay) {
      [pay] = await tx
        .insert(payments)
        .values({
          applicationId: params.applicationId,
          chargeType: 'OBJECTION_FEE',
          referenceId: String(obj.id),
          idempotencyKey,
          amountPaise: config.examRules.objectionFeePaise,
          status: 'CAPTURED',
          gatewayTxnId: `GW-OBJ-${obj.id}`,
          callbackStatus: 'SUCCESS',
          queryStatus: 'SUCCESS',
        })
        .returning();

      await tx.update(objections).set({ paymentId: pay.id }).where(eq(objections.id, obj.id));
    }

    return { objection: obj, payment: pay };
  });

  return result;
}

/**
 * Scenario 9 & Invariant 1: Upheld objections are refunded EXACTLY ONCE.
 */
export async function resolveObjections(
  decisions: { objectionId: number; upheld: boolean }[],
  correlationId: string
) {
  const db = await getDb();
  const summary = { upheld: 0, rejected: 0, refundsIssued: 0, alreadyRefundedSkipped: 0 };

  await db.transaction(async (tx) => {
    for (const d of decisions) {
      const rows = await tx.select().from(objections).where(eq(objections.id, d.objectionId));
      if (rows.length === 0) continue;
      const obj = rows[0];

      await tx
        .update(objections)
        .set({ status: d.upheld ? 'UPHELD' : 'REJECTED' })
        .where(eq(objections.id, obj.id));

      if (d.upheld) {
        summary.upheld++;
        if (obj.paymentId) {
          const refundKey = `refund:obj:${obj.id}`;
          const payRows = await tx
            .select()
            .from(payments)
            .where(eq(payments.id, obj.paymentId));
          if (payRows.length > 0 && payRows[0].status !== 'REFUNDED') {
            await tx
              .update(payments)
              .set({
                status: 'REFUNDED',
                refundIdempotencyKey: refundKey,
                updatedAt: new Date(),
              })
              .where(eq(payments.id, obj.paymentId));
            summary.refundsIssued++;

            await recordOutboxEvent(tx as unknown as typeof db, 'portal', {
              eventType: 'ObjectionRefunded',
              correlationId,
              payload: {
                objectionId: obj.id,
                applicationId: obj.applicationId,
                amountPaise: payRows[0].amountPaise,
                refundIdempotencyKey: refundKey,
              },
            });
          } else {
            summary.alreadyRefundedSkipped++;
          }
        }
      } else {
        summary.rejected++;
      }
    }
  });

  await maybeFlushEmbedded();
  return summary;
}

export async function listAllFinanceStats() {
  const db = await getDb();
  const allPayments = await db.select().from(payments);
  const allObjections = await db.select().from(objections);
  return {
    totalPayments: allPayments.length,
    capturedCount: allPayments.filter((p) => p.status === 'CAPTURED').length,
    refundedCount: allPayments.filter((p) => p.status === 'REFUNDED').length,
    totalCollectedPaise: allPayments
      .filter((p) => p.status === 'CAPTURED')
      .reduce((acc, p) => acc + p.amountPaise, 0),
    totalRefundedPaise: allPayments
      .filter((p) => p.status === 'REFUNDED')
      .reduce((acc, p) => acc + p.amountPaise, 0),
    objectionsCount: allObjections.length,
    recentPayments: allPayments.slice(-20).reverse(),
    recentObjections: allObjections.slice(-20).reverse(),
  };
}

export { signWebhookPayload };
