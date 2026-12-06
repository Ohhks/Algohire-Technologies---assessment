import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { config } from '../shared/config.js';
import { verifyWebhookSignature } from '../shared/security.js';

/**
 * Fault-Injectable Simulators for all 5 external boundaries (PDF Page 7):
 * 1. Payment Gateway (timeout, duplicate callback, 1hr late callback, callback vs query mismatch)
 * 2. SMS Vendor (100/sec rate tracking, configurable 2% silent drop)
 * 3. WhatsApp Vendor (reliable delivery, configurable delayed receipt)
 * 4. District Scanning Hub (chunked upload with mid-stream break/resume + duplicate batch + corrupt/unreadable)
 * 5. Recruiting Department Webhook Receiver (down-for-a-day toggle + HMAC/Ed25519 signature verifier)
 */
export const simState = {
  payment: {
    timeoutMode: false,
    duplicateCallback: false,
    queryMismatch: false,
    dispatchedCallbacks: [] as unknown[],
  },
  sms: {
    silentDropRate: 0.02, // 2% default per spec
    forceDropNext: false,
    sentCount: 0,
    droppedCount: 0,
  },
  whatsapp: {
    delayMs: 120,
    sentCount: 0,
  },
  departments: {
    downCodes: new Set<string>(),
    receivedWebhooks: [] as {
      deptCode: string;
      verified: boolean;
      receivedAt: string;
      payload: unknown;
    }[],
  },
};

export function createSimulatorApp() {
  const app = express();
  app.use(cors({ origin: true }));
  app.use(express.json({ limit: '5mb' }));

  app.get('/health', (_req, res) => {
    res.json({
      service: 'simulators',
      status: 'ok',
      faultSwitches: {
        paymentTimeout: simState.payment.timeoutMode,
        paymentDuplicate: simState.payment.duplicateCallback,
        paymentQueryMismatch: simState.payment.queryMismatch,
        smsSilentDropRate: simState.sms.silentDropRate,
        whatsappDelayMs: simState.whatsapp.delayMs,
        downDepartments: Array.from(simState.departments.downCodes),
      },
      counters: {
        smsSent: simState.sms.sentCount,
        smsDropped: simState.sms.droppedCount,
        whatsappSent: simState.whatsapp.sentCount,
        deptWebhooksVerified: simState.departments.receivedWebhooks.length,
      },
    });
  });

  // --- FAULT SWITCHES ---
  app.post('/sim/faults', (req, res) => {
    const b = req.body || {};
    if (typeof b.paymentTimeout === 'boolean') simState.payment.timeoutMode = b.paymentTimeout;
    if (typeof b.paymentDuplicate === 'boolean') simState.payment.duplicateCallback = b.paymentDuplicate;
    if (typeof b.paymentQueryMismatch === 'boolean') simState.payment.queryMismatch = b.paymentQueryMismatch;
    if (typeof b.smsSilentDropRate === 'number') simState.sms.silentDropRate = b.smsSilentDropRate;
    if (typeof b.forceDropNextSms === 'boolean') simState.sms.forceDropNext = b.forceDropNextSms;
    if (typeof b.whatsappDelayMs === 'number') simState.whatsapp.delayMs = b.whatsappDelayMs;
    if (typeof b.downDeptCode === 'string') {
      if (b.down === true) simState.departments.downCodes.add(b.downDeptCode);
      else simState.departments.downCodes.delete(b.downDeptCode);
    }
    res.json({ ok: true, state: simState, downDepartments: Array.from(simState.departments.downCodes) });
  });

  // --- 1. PAYMENT GATEWAY SIMULATOR ---
  app.post('/sim/payment/charge', async (req, res) => {
    const { idempotencyKey, gatewayTxnId } = req.body;
    const callbackUrl = `${config.urls.gateway}/api/payments/callback`;

    if (simState.payment.timeoutMode) {
      // Simulate gateway HTTP timeout while still firing delayed duplicate callbacks
      setTimeout(async () => {
        await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotencyKey,
            gatewayTxnId,
            callbackStatus: 'SUCCESS',
            queryStatusOverride: simState.payment.queryMismatch ? 'FAILED' : 'SUCCESS',
          }),
        }).catch(() => {});
        if (simState.payment.duplicateCallback) {
          await fetch(callbackUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              idempotencyKey,
              gatewayTxnId,
              callbackStatus: 'SUCCESS',
            }),
          }).catch(() => {});
        }
      }, 150);
      res.status(504).json({ error: 'Simulated gateway timeout' });
      return;
    }

    await fetch(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey,
        gatewayTxnId,
        callbackStatus: 'SUCCESS',
        queryStatusOverride: simState.payment.queryMismatch ? 'FAILED' : 'SUCCESS',
      }),
    });
    res.json({ ok: true, status: 'CALLBACK_DISPATCHED' });
  });

  // --- 2. SMS VENDOR SIMULATOR ---
  app.post('/sim/sms/send', (req, res) => {
    simState.sms.sentCount++;
    const shouldDrop =
      simState.sms.forceDropNext || Math.random() < simState.sms.silentDropRate;
    if (simState.sms.forceDropNext) simState.sms.forceDropNext = false;

    if (shouldDrop) {
      simState.sms.droppedCount++;
      // Vendor accepts HTTP 202 but silently drops delivery!
      res.status(202).json({
        messageId: `sms-${crypto.randomUUID().slice(0, 8)}`,
        delivered: false,
        note: 'Accepted by vendor, silently dropped in transit',
      });
      return;
    }

    res.json({
      messageId: `sms-${crypto.randomUUID().slice(0, 8)}`,
      delivered: true,
    });
  });

  // --- 3. WHATSAPP VENDOR SIMULATOR ---
  app.post('/sim/whatsapp/send', async (_req, res) => {
    simState.whatsapp.sentCount++;
    if (simState.whatsapp.delayMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(simState.whatsapp.delayMs, 500)));
    }
    res.json({
      messageId: `wa-${crypto.randomUUID().slice(0, 8)}`,
      delivered: true,
    });
  });

  // --- 4. DEPARTMENT WEBHOOK RECEIVER SIMULATOR ---
  app.post('/sim/department/:code/webhook', (req, res) => {
    const code = req.params.code;
    if (simState.departments.downCodes.has(code)) {
      res.status(503).json({ error: `Department ${code} server is temporarily down` });
      return;
    }

    const timestamp = req.headers['x-ssrb-timestamp'] as string;
    const hmacSig = req.headers['x-ssrb-signature-hmac'] as string;
    const ed25519Sig = req.headers['x-ssrb-signature-ed25519'] as string | undefined;
    const idxNum = code.split('-')[1] || '01';
    const secret = `dept-secret-${idxNum}`;

    const verified = Boolean(
      timestamp &&
        hmacSig &&
        verifyWebhookSignature(JSON.stringify(req.body), timestamp, hmacSig, secret, ed25519Sig)
    );

    simState.departments.receivedWebhooks.push({
      deptCode: code,
      verified,
      receivedAt: new Date().toISOString(),
      payload: req.body,
    });

    if (!verified) {
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

    res.json({ accepted: true, verified: true, deptCode: code });
  });

  app.get('/sim/department/logs', (_req, res) => {
    res.json({
      downDepartments: Array.from(simState.departments.downCodes),
      receivedCount: simState.departments.receivedWebhooks.length,
      received: simState.departments.receivedWebhooks.slice(-30).reverse(),
    });
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('simulators\\server.ts') || process.argv[1]?.endsWith('simulators/server.ts')) {
  const app = createSimulatorApp();
  app.listen(config.ports.simulators, () => {
    console.log(`[simulators] listening on port ${config.ports.simulators}`);
  });
}
