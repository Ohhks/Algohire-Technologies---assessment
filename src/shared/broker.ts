import amqp, { type ChannelModel, type Channel } from 'amqplib';
import { config } from './config.js';
import { upcastEvent, type EventEnvelope } from './events.js';

export const EXCHANGE_NAME = 'pariksha.events';

export const QUEUES = {
  ADMIT_CARDS: 'q.admit-cards',
  ADMIT_DLQ: 'q.admit-cards.dlq',
  SCORING: 'q.scoring',
  SCORING_DLQ: 'q.scoring.dlq',
  RESULTS_PROJECTION: 'q.results-projection',
  RESULTS_DLQ: 'q.results-projection.dlq',
  NOTIFICATIONS: 'q.notifications',
  NOTIFICATIONS_RETRY: 'q.notifications.retry',
  NOTIFICATIONS_DLQ: 'q.notifications.dlq',
} as const;

type MessageHandler = (event: EventEnvelope) => Promise<void>;

// In-process embedded queue fallback ONLY when USE_EMBEDDED_INFRA=1
const embeddedHandlers = new Map<string, MessageHandler[]>();
const embeddedDeadLetters: { queue: string; event: EventEnvelope; error: string }[] = [];

export function getEmbeddedDeadLetters() {
  return embeddedDeadLetters;
}

let connection: ChannelModel | null = null;
let channel: Channel | null = null;

async function getChannel(): Promise<Channel> {
  if (channel) return channel;
  const conn = await amqp.connect(config.rabbitmqUrl);
  connection = conn;
  conn.on('close', () => {
    connection = null;
    channel = null;
  });
  const ch = await conn.createChannel();
  channel = ch;

  await ch.assertExchange(EXCHANGE_NAME, 'topic', { durable: true });

  // Assert DLQs
  await ch.assertQueue(QUEUES.ADMIT_DLQ, { durable: true });
  await ch.assertQueue(QUEUES.SCORING_DLQ, { durable: true });
  await ch.assertQueue(QUEUES.RESULTS_DLQ, { durable: true });
  await ch.assertQueue(QUEUES.NOTIFICATIONS_DLQ, { durable: true });

  // Priority queue for Admit Cards (1 = High Priority Photo/Cancel, 10 = Bulk)
  await ch.assertQueue(QUEUES.ADMIT_CARDS, {
    durable: true,
    arguments: {
      'x-max-priority': 10,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': QUEUES.ADMIT_DLQ,
    },
  });
  await ch.bindQueue(QUEUES.ADMIT_CARDS, EXCHANGE_NAME, 'admit.*');
  await ch.bindQueue(QUEUES.ADMIT_CARDS, EXCHANGE_NAME, 'application.photo_updated');

  // Scoring queue with DLQ for corrupt OMR sheets (Scenario 16)
  await ch.assertQueue(QUEUES.SCORING, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': QUEUES.SCORING_DLQ,
    },
  });
  await ch.bindQueue(QUEUES.SCORING, EXCHANGE_NAME, 'scan.*');
  await ch.bindQueue(QUEUES.SCORING, EXCHANGE_NAME, 'key.*');
  await ch.bindQueue(QUEUES.SCORING, EXCHANGE_NAME, 'attendance.*');

  // Results Read Model projection queue (receives scoring & allocation & admit updates)
  await ch.assertQueue(QUEUES.RESULTS_PROJECTION, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': QUEUES.RESULTS_DLQ,
    },
  });
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_NAME, 'admit.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_NAME, 'allocation.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_NAME, 'scoring.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_NAME, 'result.*');

  // Notifications queue + delayed retry queue (for 24h down department webhooks!)
  await ch.assertQueue(QUEUES.NOTIFICATIONS, {
    durable: true,
    arguments: {
      'x-max-priority': 10,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': QUEUES.NOTIFICATIONS_DLQ,
    },
  });
  await ch.assertQueue(QUEUES.NOTIFICATIONS_RETRY, {
    durable: true,
    arguments: {
      'x-message-ttl': 2000,
      'x-dead-letter-exchange': EXCHANGE_NAME,
      'x-dead-letter-routing-key': 'notify.retry',
    },
  });
  await ch.bindQueue(QUEUES.NOTIFICATIONS, EXCHANGE_NAME, 'notify.*');
  await ch.bindQueue(QUEUES.NOTIFICATIONS, EXCHANGE_NAME, 'result.published');
  await ch.bindQueue(QUEUES.NOTIFICATIONS, EXCHANGE_NAME, 'allocation.reassigned');

  return ch;
}

/**
 * Maps an eventType to a RabbitMQ topic routing key.
 */
export function eventTypeToRoutingKey(eventType: string): string {
  switch (eventType) {
    case 'AdmitCardRequested':
      return 'admit.requested';
    case 'AdmitCardGenerated':
      return 'admit.generated';
    case 'AdmitCardInvalidated':
      return 'admit.invalidated';
    case 'PhotoUpdated':
      return 'application.photo_updated';
    case 'CentreCancelled':
      return 'allocation.reassigned';
    case 'CandidateAllocated':
      return 'allocation.assigned';
    case 'SheetUploaded':
      return 'scan.uploaded';
    case 'KeyRevised':
      return 'key.revised';
    case 'AttendanceRecorded':
      return 'attendance.recorded';
    case 'SheetScored':
      return 'scoring.computed';
    case 'ResultPublished':
      return 'result.published';
    case 'DepartmentSelectionChanged':
      return 'notify.department';
    case 'NotificationRequested':
      return 'notify.candidate';
    default:
      return `misc.${eventType.toLowerCase()}`;
  }
}

function matchingQueuesForEmbedded(routingKey: string): string[] {
  const qs: string[] = [];
  if (routingKey.startsWith('admit.') || routingKey === 'application.photo_updated')
    qs.push(QUEUES.ADMIT_CARDS);
  if (
    routingKey.startsWith('scan.') ||
    routingKey.startsWith('key.') ||
    routingKey.startsWith('attendance.')
  )
    qs.push(QUEUES.SCORING);
  if (
    routingKey.startsWith('admit.') ||
    routingKey.startsWith('allocation.') ||
    routingKey.startsWith('scoring.') ||
    routingKey.startsWith('result.')
  )
    qs.push(QUEUES.RESULTS_PROJECTION);
  if (
    routingKey.startsWith('notify.') ||
    routingKey === 'result.published' ||
    routingKey === 'allocation.reassigned'
  )
    qs.push(QUEUES.NOTIFICATIONS);
  return qs;
}

export async function publishEvent(event: EventEnvelope, priority = 5): Promise<void> {
  const routingKey = eventTypeToRoutingKey(event.eventType);

  if (config.useEmbeddedInfra) {
    const qs = matchingQueuesForEmbedded(routingKey);
    for (const q of qs) {
      const handlers = embeddedHandlers.get(q) || [];
      for (const h of handlers) {
        try {
          await h(upcastEvent(event));
        } catch (err) {
          embeddedDeadLetters.push({
            queue: q,
            event,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return;
  }

  const ch = await getChannel();
  const payload = Buffer.from(JSON.stringify(event));
  ch.publish(EXCHANGE_NAME, routingKey, payload, {
    persistent: true,
    priority: Math.min(10, Math.max(1, priority)),
    messageId: event.eventId,
    correlationId: event.correlationId,
    contentType: 'application/json',
  });
}

export async function consumeQueue(
  queueName: string,
  handler: MessageHandler,
  prefetch = 5
): Promise<void> {
  if (config.useEmbeddedInfra) {
    const existing = embeddedHandlers.get(queueName) || [];
    existing.push(handler);
    embeddedHandlers.set(queueName, existing);
    return;
  }

  const ch = await getChannel();
  await ch.prefetch(prefetch);
  await ch.consume(queueName, async (msg) => {
    if (!msg) return;
    try {
      const parsed = JSON.parse(msg.content.toString()) as EventEnvelope;
      const upcasted = upcastEvent(parsed);
      await handler(upcasted);
      ch.ack(msg);
    } catch (err) {
      const retries = Number(msg.properties.headers?.['x-retry-count'] || 0);
      console.error(`[Broker] Error processing ${queueName} (attempt ${retries + 1}):`, err);
      if (retries < 2 && queueName === QUEUES.NOTIFICATIONS) {
        ch.sendToQueue(QUEUES.NOTIFICATIONS_RETRY, msg.content, {
          persistent: true,
          headers: { 'x-retry-count': retries + 1 },
        });
        ch.ack(msg);
      } else {
        // Nack with requeue=false sends message straight to the Dead Letter Queue (DLQ)
        ch.nack(msg, false, false);
      }
    }
  });
}

export async function closeBroker(): Promise<void> {
  if (channel) {
    await channel.close();
    channel = null;
  }
  if (connection) {
    await connection.close();
    connection = null;
  }
}
