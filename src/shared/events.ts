/**
 * Event Envelope & Schema Upcasting (Scenario 17).
 * Supports v1 and v2 producers/consumers running side-by-side without breaking.
 */
export interface EventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  correlationId: string;
  occurredAt: string;
  payload: T;
}

/**
 * Upcasts any legacy v1 event shape into the canonical v2 shape expected by modern consumers.
 * Example (Scenario 17):
 * - v1 `ResultPublished` carried `{ applicationId, rollNumber, marks, revision }`
 * - v2 `ResultPublished` carries `{ applicationId, rollNumber, rawMarks, normalisedMarks, revision, reason, channelPreference }`
 */
export function upcastEvent(raw: EventEnvelope): EventEnvelope {
  if (raw.schemaVersion >= 2) return raw;

  if (raw.eventType === 'ResultPublished') {
    const p = raw.payload as Record<string, unknown>;
    return {
      ...raw,
      schemaVersion: 2,
      payload: {
        ...p,
        rawMarks: p.rawMarks ?? p.marks ?? 0,
        normalisedMarks: p.normalisedMarks ?? p.marks ?? 0,
        reason: p.reason ?? 'Upcasted from v1 schema',
        channelPreference: p.channelPreference ?? 'SMS_THEN_WHATSAPP',
      },
    };
  }

  if (raw.eventType === 'AdmitCardRequested') {
    const p = raw.payload as Record<string, unknown>;
    return {
      ...raw,
      schemaVersion: 2,
      payload: {
        ...p,
        priority: p.priority ?? 10,
        photoVersion: p.photoVersion ?? 1,
        allocationVersion: p.allocationVersion ?? 1,
      },
    };
  }

  return { ...raw, schemaVersion: 2 };
}
