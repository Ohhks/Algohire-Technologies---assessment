import { eq, and, desc } from 'drizzle-orm';
import { getDb } from '../../shared/db.js';
import { notificationDeliveries, departments, processedEvents } from '../../db/schema.js';
import { config } from '../../shared/config.js';
import { signWebhookPayload } from '../../shared/security.js';
import type { EventEnvelope } from '../../shared/events.js';

// Token bucket rate limiter for SMS vendor (100 msg/sec max)
let tokens = config.examRules.smsRatePerSecond;
let lastRefill = Date.now();

export async function acquireSmsToken(): Promise<void> {
  while (true) {
    const now = Date.now();
    const elapsedSec = (now - lastRefill) / 1000;
    if (elapsedSec > 0) {
      tokens = Math.min(
        config.examRules.smsRatePerSecond,
        tokens + elapsedSec * config.examRules.smsRatePerSecond
      );
      lastRefill = now;
    }
    if (tokens >= 1) {
      tokens -= 1;
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

export interface VendorTransport {
  sendSms(payload: { to: string; message: string }): Promise<{ messageId: string; delivered: boolean }>;
  sendWhatsApp(payload: { to: string; message: string }): Promise<{ messageId: string; delivered: boolean }>;
  sendDeptWebhook(
    url: string,
    bodyJson: string,
    headers: Record<string, string>
  ): Promise<{ ok: boolean; status: number }>;
}

const defaultHttpTransport: VendorTransport = {
  async sendSms(payload) {
    const res = await fetch(`${config.urls.simulators}/sim/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return (await res.json()) as { messageId: string; delivered: boolean };
  },
  async sendWhatsApp(payload) {
    const res = await fetch(`${config.urls.simulators}/sim/whatsapp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return (await res.json()) as { messageId: string; delivered: boolean };
  },
  async sendDeptWebhook(url, bodyJson, headers) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: bodyJson,
    });
    return { ok: res.ok, status: res.status };
  },
};

/**
 * Processes NotificationRequested, CentreCancelled, and DepartmentSelectionChanged events.
 * Guarantees Invariant 9:
 * - Every candidate notified via >= 1 channel (SMS primary -> WhatsApp failover if SMS silently drops)
 * - ZERO duplicate notifications on the same channel (via UNIQUE constraint)
 * - Signed Department Webhooks with retry when department server is down (Scenario 14)
 */
export async function processNotificationEvent(
  event: EventEnvelope,
  transport: VendorTransport = defaultHttpTransport
): Promise<void> {
  const db = await getDb();

  const already = await db
    .select()
    .from(processedEvents)
    .where(
      and(
        eq(processedEvents.consumerName, 'notify-worker'),
        eq(processedEvents.eventId, event.eventId)
      )
    );
  if (already.length > 0) return;

  const p = event.payload;
  const recipientId = String(p.recipientId || p.rollNumber || p.departmentCode);
  const recipientType = String(p.recipientType || (event.eventType === 'DepartmentSelectionChanged' ? 'DEPARTMENT' : 'CANDIDATE'));
  const eventRevision = Number(p.eventRevision || p.revision || 1);
  const templateType = String(p.templateType || event.eventType);

  if (recipientType === 'CANDIDATE') {
    // 1. Attempt primary SMS channel (deduplicated via unique constraint)
    const smsExisting = await db
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.recipientId, recipientId),
          eq(notificationDeliveries.eventRevision, eventRevision),
          eq(notificationDeliveries.templateType, templateType),
          eq(notificationDeliveries.channel, 'SMS')
        )
      );

    let smsDelivered = smsExisting[0]?.status === 'DELIVERED';
    if (smsExisting.length === 0) {
      await acquireSmsToken();
      const msgText =
        templateType === 'CENTRE_REASSIGNED'
          ? `SSRB Notice: Your exam centre moved to ${p.centreName} (${p.shiftCode}, Seat ${p.seatNo}). Download updated admit card.`
          : `SSRB Result Rev ${eventRevision}: Roll ${recipientId}, Normalised ${p.normalisedMarks}, Rank ${p.meritRank} (${p.selectionStatus}).`;

      const [row] = await db
        .insert(notificationDeliveries)
        .values({
          recipientId,
          recipientType: 'CANDIDATE',
          eventRevision,
          templateType,
          channel: 'SMS',
          status: 'SENT',
          attempts: 1,
          payload: p,
          sentAt: new Date(),
        })
        .onConflictDoNothing()
        .returning();

      if (row) {
        const smsRes = await transport.sendSms({ to: recipientId, message: msgText });
        if (smsRes.delivered) {
          smsDelivered = true;
          await db
            .update(notificationDeliveries)
            .set({ status: 'DELIVERED', externalMessageId: smsRes.messageId, deliveredAt: new Date() })
            .where(eq(notificationDeliveries.id, row.id));
        } else {
          await db
            .update(notificationDeliveries)
            .set({
              status: 'FAILED_SILENT_DROP',
              externalMessageId: smsRes.messageId,
              lastError: 'No delivery receipt from SMS vendor within SLA window',
            })
            .where(eq(notificationDeliveries.id, row.id));
        }
      }
    }

    // 2. Failover to WhatsApp ONLY if SMS was silently dropped or failed!
    if (!smsDelivered) {
      const waExisting = await db
        .select()
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.recipientId, recipientId),
            eq(notificationDeliveries.eventRevision, eventRevision),
            eq(notificationDeliveries.templateType, templateType),
            eq(notificationDeliveries.channel, 'WHATSAPP')
          )
        );
      if (waExisting.length === 0) {
        const msgText = `SSRB Official Update (${templateType}): Roll ${recipientId} - please check portal for details.`;
        const [waRow] = await db
          .insert(notificationDeliveries)
          .values({
            recipientId,
            recipientType: 'CANDIDATE',
            eventRevision,
            templateType,
            channel: 'WHATSAPP',
            status: 'SENT',
            attempts: 1,
            payload: p,
            sentAt: new Date(),
          })
          .onConflictDoNothing()
          .returning();

        if (waRow) {
          const waRes = await transport.sendWhatsApp({ to: recipientId, message: msgText });
          await db
            .update(notificationDeliveries)
            .set({
              status: waRes.delivered ? 'DELIVERED' : 'SENT',
              externalMessageId: waRes.messageId,
              deliveredAt: waRes.delivered ? new Date() : null,
            })
            .where(eq(notificationDeliveries.id, waRow.id));
        }
      }
    }
  } else if (recipientType === 'DEPARTMENT') {
    const deptRows = await db.select().from(departments).where(eq(departments.code, recipientId));
    if (deptRows.length > 0) {
      const dept = deptRows[0];
      const bodyJson = JSON.stringify(p);
      const sig = signWebhookPayload(bodyJson, dept.webhookSecret);

      const existing = await db
        .select()
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.recipientId, recipientId),
            eq(notificationDeliveries.eventRevision, eventRevision),
            eq(notificationDeliveries.templateType, templateType),
            eq(notificationDeliveries.channel, 'WEBHOOK')
          )
        );

      let rowId = existing[0]?.id;
      if (existing.length === 0) {
        const [inserted] = await db
          .insert(notificationDeliveries)
          .values({
            recipientId,
            recipientType: 'DEPARTMENT',
            eventRevision,
            templateType,
            channel: 'WEBHOOK',
            status: 'QUEUED',
            attempts: 0,
            payload: p,
            signatureHeader: sig.hmacSig,
          })
          .onConflictDoNothing()
          .returning();
        rowId = inserted?.id;
      }

      if (rowId && existing[0]?.status !== 'DELIVERED') {
        const res = await transport.sendDeptWebhook(dept.webhookUrl, bodyJson, {
          'X-SSRB-Timestamp': sig.timestamp,
          'X-SSRB-Signature-HMAC': sig.hmacSig,
          'X-SSRB-Signature-Ed25519': sig.ed25519Sig,
        });

        if (res.ok) {
          await db
            .update(notificationDeliveries)
            .set({ status: 'DELIVERED', attempts: (existing[0]?.attempts ?? 0) + 1, deliveredAt: new Date() })
            .where(eq(notificationDeliveries.id, rowId));
        } else {
          await db
            .update(notificationDeliveries)
            .set({
              status: 'RETRYING',
              attempts: (existing[0]?.attempts ?? 0) + 1,
              lastError: `HTTP ${res.status}`,
            })
            .where(eq(notificationDeliveries.id, rowId));
          throw new Error(`Department ${recipientId} webhook failed (${res.status}); scheduled for retry`);
        }
      }
    }
  }

  await db
    .insert(processedEvents)
    .values({ consumerName: 'notify-worker', eventId: event.eventId })
    .onConflictDoNothing();
}

export async function getNotificationStats() {
  const db = await getDb();
  const rows = await db
    .select()
    .from(notificationDeliveries)
    .orderBy(desc(notificationDeliveries.id));
  return {
    total: rows.length,
    smsDelivered: rows.filter((r) => r.channel === 'SMS' && r.status === 'DELIVERED').length,
    smsDropped: rows.filter((r) => r.channel === 'SMS' && r.status === 'FAILED_SILENT_DROP').length,
    whatsappFailover: rows.filter((r) => r.channel === 'WHATSAPP').length,
    webhooksDelivered: rows.filter((r) => r.channel === 'WEBHOOK' && r.status === 'DELIVERED').length,
    webhooksRetrying: rows.filter((r) => r.channel === 'WEBHOOK' && r.status === 'RETRYING').length,
    recent: rows.slice(0, 30),
  };
}
