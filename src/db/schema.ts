import {
  pgSchema,
  serial,
  text,
  integer,
  boolean,
  timestamp,
  doublePrecision,
  jsonb,
  uniqueIndex,
  primaryKey,
} from 'drizzle-orm/pg-core';

// Separate PostgreSQL schemas enforce service data ownership:
// No service queries another service's schema directly.
export const portalSchema = pgSchema('portal');
export const examOpsSchema = pgSchema('exam_ops');
export const resultsSchema = pgSchema('results');
export const notificationsSchema = pgSchema('notifications');

// ============================================================================
// 1. PORTAL SERVICE SCHEMA (Auth, Applications, Payments, Objections)
// ============================================================================

export const users = portalSchema.table('users', {
  id: serial('id').primaryKey(),
  email: text('email').notNull().unique(),
  role: text('role').notNull(), // CANDIDATE | CONTROLLER | FINANCE | SCANNER | EXPERT | HELPDESK | DEPARTMENT
  fullName: text('full_name').notNull(),
  passwordHash: text('password_hash').notNull(),
  dob: text('dob').notNull(), // YYYY-MM-DD (used for tie-breaking)
  phone: text('phone').notNull(),
  departmentId: integer('department_id'),
  passkeyCredentialId: text('passkey_credential_id'),
  passkeyPublicKey: text('passkey_public_key'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const applications = portalSchema.table('applications', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().unique(),
  rollNumber: text('roll_number').notNull().unique(),
  districtPref1: text('district_pref_1').notNull(),
  districtPref2: text('district_pref_2').notNull(),
  districtPref3: text('district_pref_3').notNull(),
  feeWaiver: boolean('fee_waiver').default(false).notNull(),
  needsGroundFloor: boolean('needs_ground_floor').default(false).notNull(),
  needsScribe: boolean('needs_scribe').default(false).notNull(),
  photoKey: text('photo_key').notNull(),
  photoVersion: integer('photo_version').default(1).notNull(),
  feeStatus: text('fee_status').default('UNPAID').notNull(), // UNPAID | PAID | WAIVED
  status: text('status').default('SUBMITTED').notNull(), // SUBMITTED | CONFIRMED
  appliedAt: timestamp('applied_at').defaultNow().notNull(),
});

export const payments = portalSchema.table(
  'payments',
  {
    id: serial('id').primaryKey(),
    applicationId: integer('application_id').notNull(),
    chargeType: text('charge_type').notNull(), // EXAM_FEE | OBJECTION_FEE
    referenceId: text('reference_id').notNull(), // 'exam' or objectionId
    idempotencyKey: text('idempotency_key').notNull().unique(),
    refundIdempotencyKey: text('refund_idempotency_key').unique(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').default('INITIATED').notNull(), // INITIATED | CAPTURED | FAILED | REFUNDED
    gatewayTxnId: text('gateway_txn_id'),
    callbackStatus: text('callback_status'),
    queryStatus: text('query_status'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uniq_app_charge_ref').on(t.applicationId, t.chargeType, t.referenceId)]
);

export const objections = portalSchema.table(
  'objections',
  {
    id: serial('id').primaryKey(),
    applicationId: integer('application_id').notNull(),
    shiftCode: text('shift_code').notNull(),
    questionNo: integer('question_no').notNull(),
    proposedAnswer: text('proposed_answer').notNull(),
    rationale: text('rationale').notNull(),
    status: text('status').default('PENDING_PAYMENT').notNull(), // PENDING_PAYMENT | FILED | UPHELD | REJECTED
    paymentId: integer('payment_id'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uniq_obj_app_q').on(t.applicationId, t.shiftCode, t.questionNo)]
);

export const portalOutbox = portalSchema.table('portal_outbox', {
  id: serial('id').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  eventType: text('event_type').notNull(),
  schemaVersion: integer('schema_version').default(2).notNull(),
  correlationId: text('correlation_id').notNull(),
  payload: jsonb('payload').notNull(),
  publishedAt: timestamp('published_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ============================================================================
// 2. EXAM-OPS SERVICE SCHEMA (Allocation, Admit Cards, Scanning, Scoring)
// ============================================================================

export const districts = examOpsSchema.table('districts', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
});

export const centres = examOpsSchema.table('centres', {
  id: serial('id').primaryKey(),
  districtCode: text('district_code').notNull(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  totalCapacity: integer('total_capacity').notNull(),
  groundFloorCapacity: integer('ground_floor_capacity').notNull(),
  status: text('status').default('ACTIVE').notNull(), // ACTIVE | CANCELLED
});

export const shifts = examOpsSchema.table('shifts', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(), // SHIFT_1 | SHIFT_2 | SHIFT_3
  name: text('name').notNull(),
  examDate: text('exam_date').notNull(),
  questionCount: integer('question_count').default(150).notNull(),
});

export const centreShifts = examOpsSchema.table(
  'centre_shifts',
  {
    id: serial('id').primaryKey(),
    centreId: integer('centre_id').notNull(),
    shiftCode: text('shift_code').notNull(),
    totalCapacity: integer('total_capacity').notNull(),
    groundFloorCapacity: integer('ground_floor_capacity').notNull(),
    allocatedTotal: integer('allocated_total').default(0).notNull(),
    allocatedGroundFloor: integer('allocated_ground_floor').default(0).notNull(),
  },
  (t) => [uniqueIndex('uniq_centre_shift').on(t.centreId, t.shiftCode)]
);

export const allocations = examOpsSchema.table('allocations', {
  id: serial('id').primaryKey(),
  applicationId: integer('application_id').notNull().unique(),
  rollNumber: text('roll_number').notNull().unique(),
  candidateName: text('candidate_name').notNull(),
  dob: text('dob').notNull(),
  districtCode: text('district_code').notNull(),
  centreId: integer('centre_id').notNull(),
  centreName: text('centre_name').notNull(),
  shiftCode: text('shift_code').notNull(),
  seatNo: integer('seat_no').notNull(),
  isGroundFloor: boolean('is_ground_floor').default(false).notNull(),
  hasScribe: boolean('has_scribe').default(false).notNull(),
  allocationVersion: integer('allocation_version').default(1).notNull(),
  status: text('status').default('ACTIVE').notNull(), // ACTIVE | DISPLACED
  allocatedAt: timestamp('allocated_at').defaultNow().notNull(),
});

export const admitCards = examOpsSchema.table('admit_cards', {
  id: serial('id').primaryKey(),
  applicationId: integer('application_id').notNull(),
  rollNumber: text('roll_number').notNull(),
  allocationVersion: integer('allocation_version').notNull(),
  photoVersion: integer('photo_version').notNull(),
  qrToken: text('qr_token').notNull().unique(),
  pdfObjectKey: text('pdf_object_key'),
  status: text('status').default('PENDING').notNull(), // PENDING | ACTIVE | INVALIDATED
  generatedAt: timestamp('generated_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const uploadBatches = examOpsSchema.table('upload_batches', {
  id: serial('id').primaryKey(),
  hubCode: text('hub_code').notNull(),
  batchId: text('batch_id').notNull().unique(),
  totalChunks: integer('total_chunks').notNull(),
  receivedChunks: jsonb('received_chunks').$type<number[]>().default([]).notNull(),
  status: text('status').default('IN_PROGRESS').notNull(), // IN_PROGRESS | COMPLETED
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const answerSheets = examOpsSchema.table(
  'answer_sheets',
  {
    id: serial('id').primaryKey(),
    applicationId: integer('application_id').notNull(),
    rollNumber: text('roll_number').notNull().unique(),
    shiftCode: text('shift_code').notNull(),
    hubCode: text('hub_code').notNull(),
    batchId: text('batch_id').notNull(),
    sheetObjectKey: text('sheet_object_key').notNull(),
    sheetChecksum: text('sheet_checksum').notNull(),
    status: text('status').default('UPLOADED').notNull(), // UPLOADED | SCORED_PROVISIONAL | SCORED_FINAL | MANUAL_REVIEW | CORRUPT_QUARANTINED | ABSENT_FLAGGED
    responses: jsonb('responses').$type<Record<string, string>>(), // {"1":"A", "2":"C", ...}
    reviewReason: text('review_reason'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  }
);

export const attendanceRecords = examOpsSchema.table('attendance_records', {
  id: serial('id').primaryKey(),
  centreId: integer('centre_id').notNull(),
  shiftCode: text('shift_code').notNull(),
  rollNumber: text('roll_number').notNull().unique(),
  status: text('status').notNull(), // PRESENT | ABSENT
  recordedAt: timestamp('recorded_at').defaultNow().notNull(),
});

export const answerKeys = examOpsSchema.table(
  'answer_keys',
  {
    id: serial('id').primaryKey(),
    shiftCode: text('shift_code').notNull(),
    version: integer('version').notNull(),
    stage: text('stage').notNull(), // PROVISIONAL | FINAL
    answers: jsonb('answers').$type<Record<string, string[]>>().notNull(), // {"1": ["A"], "42": ["B", "D"]}
    droppedQuestions: jsonb('dropped_questions').$type<number[]>().default([]).notNull(),
    changedQuestions: jsonb('changed_questions').$type<number[]>().default([]).notNull(),
    publishedAt: timestamp('published_at').defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uniq_key_shift_ver').on(t.shiftCode, t.version)]
);

export const normalisationConfigs = examOpsSchema.table('normalisation_configs', {
  id: serial('id').primaryKey(),
  version: integer('version').notNull().unique(),
  examRevision: integer('exam_revision').notNull(),
  shiftStats: jsonb('shift_stats')
    .$type<Record<string, { mean: number; sd: number }>>()
    .notNull(),
  overallMean: doublePrecision('overall_mean').notNull(),
  overallSd: doublePrecision('overall_sd').notNull(),
  reason: text('reason').notNull(),
  publishedAt: timestamp('published_at').defaultNow().notNull(),
});

export const scores = examOpsSchema.table('scores', {
  id: serial('id').primaryKey(),
  applicationId: integer('application_id').notNull().unique(),
  rollNumber: text('roll_number').notNull().unique(),
  shiftCode: text('shift_code').notNull(),
  answerKeyVersion: integer('answer_key_version').notNull(),
  normalisationVersion: integer('normalisation_version').notNull(),
  rawMarks: doublePrecision('raw_marks').notNull(),
  normalisedMarks: doublePrecision('normalised_marks').notNull(),
  correctCount: integer('correct_count').notNull(),
  wrongCount: integer('wrong_count').notNull(),
  blankCount: integer('blank_count').notNull(),
  breakdown: jsonb('breakdown').notNull(),
  computedAt: timestamp('computed_at').defaultNow().notNull(),
});

export const opsOutbox = examOpsSchema.table('ops_outbox', {
  id: serial('id').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  eventType: text('event_type').notNull(),
  schemaVersion: integer('schema_version').default(2).notNull(),
  correlationId: text('correlation_id').notNull(),
  payload: jsonb('payload').notNull(),
  publishedAt: timestamp('published_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ============================================================================
// 3. RESULTS SERVICE READ-MODEL SCHEMA (Zero Runtime Dependency on Scoring!)
// ============================================================================

export const systemClock = resultsSchema.table('system_clock', {
  id: integer('id').primaryKey(), // always 1
  overrideNowIso: text('override_now_iso'),
  resultsPublishAtIso: text('results_publish_at_iso').notNull(),
  activeRevision: integer('active_revision').default(0).notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const admitReadModel = resultsSchema.table('admit_read_model', {
  rollNumber: text('roll_number').primaryKey(),
  applicationId: integer('application_id').notNull(),
  candidateName: text('candidate_name').notNull(),
  centreName: text('centre_name').notNull(),
  districtCode: text('district_code').notNull(),
  shiftCode: text('shift_code').notNull(),
  seatNo: integer('seat_no').notNull(),
  isGroundFloor: boolean('is_ground_floor').notNull(),
  hasScribe: boolean('has_scribe').notNull(),
  photoVersion: integer('photo_version').notNull(),
  allocationVersion: integer('allocation_version').notNull(),
  qrToken: text('qr_token').notNull(),
  qrStatus: text('qr_status').notNull(), // VALID | INVALIDATED
  pdfObjectKey: text('pdf_object_key'),
  cardStatus: text('card_status').notNull(), // QUEUED | READY | INVALIDATED
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const qrRegistry = resultsSchema.table('qr_registry', {
  qrToken: text('qr_token').primaryKey(),
  rollNumber: text('roll_number').notNull(),
  centreName: text('centre_name').notNull(),
  shiftCode: text('shift_code').notNull(),
  status: text('status').notNull(), // VALID | INVALIDATED
  reason: text('reason'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const meritSnapshots = resultsSchema.table('merit_snapshots', {
  id: serial('id').primaryKey(),
  revision: integer('revision').notNull().unique(),
  reason: text('reason').notNull(),
  totalCandidates: integer('total_candidates').notNull(),
  publishedAt: timestamp('published_at').defaultNow().notNull(),
});

export const resultReadModel = resultsSchema.table(
  'result_read_model',
  {
    id: serial('id').primaryKey(),
    revision: integer('revision').notNull(),
    applicationId: integer('application_id').notNull(),
    rollNumber: text('roll_number').notNull(),
    shiftCode: text('shift_code').notNull(),
    dob: text('dob').notNull(),
    rawMarks: doublePrecision('raw_marks').notNull(),
    normalisedMarks: doublePrecision('normalised_marks').notNull(),
    wrongCount: integer('wrong_count').notNull(),
    meritRank: integer('merit_rank').notNull(),
    selectionStatus: text('selection_status').notNull(), // SELECTED | WAITLIST | NOT_SELECTED | WITHDRAWN
    selectedDepartmentCode: text('selected_department_code'),
    selectedPost: text('selected_post'),
    provisionalMarks: doublePrecision('provisional_marks'),
    breakdown: jsonb('breakdown').notNull(),
    sheetObjectKey: text('sheet_object_key').notNull(),
    answerKeyVersion: integer('answer_key_version').notNull(),
    normalisationVersion: integer('normalisation_version').notNull(),
    revisionReason: text('revision_reason').notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uniq_result_rev_app').on(t.revision, t.applicationId)]
);

export const scoringHistoryLog = resultsSchema.table('scoring_history_log', {
  id: serial('id').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  correlationId: text('correlation_id').notNull(),
  applicationId: integer('application_id').notNull(),
  rollNumber: text('roll_number').notNull(),
  shiftCode: text('shift_code').notNull(),
  dob: text('dob').notNull(),
  rawMarks: doublePrecision('raw_marks').notNull(),
  normalisedMarks: doublePrecision('normalised_marks').notNull(),
  wrongCount: integer('wrong_count').notNull(),
  provisionalMarks: doublePrecision('provisional_marks'),
  breakdown: jsonb('breakdown').notNull(),
  sheetObjectKey: text('sheet_object_key').notNull(),
  answerKeyVersion: integer('answer_key_version').notNull(),
  normalisationVersion: integer('normalisation_version').notNull(),
  revision: integer('revision').notNull(),
  reason: text('reason').notNull(),
  recordedAt: timestamp('recorded_at').defaultNow().notNull(),
});

// ============================================================================
// 4. NOTIFICATION SERVICE SCHEMA (Deduplicated Multi-Channel + Dept Webhooks)
// ============================================================================

export const departments = notificationsSchema.table('departments', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  postTitle: text('post_title').notNull(),
  vacancies: integer('vacancies').notNull(),
  webhookUrl: text('webhook_url').notNull(),
  webhookSecret: text('webhook_secret').notNull(),
});

export const notificationDeliveries = notificationsSchema.table(
  'notification_deliveries',
  {
    id: serial('id').primaryKey(),
    recipientId: text('recipient_id').notNull(),
    recipientType: text('recipient_type').notNull(), // CANDIDATE | DEPARTMENT
    eventRevision: integer('event_revision').notNull(),
    templateType: text('template_type').notNull(), // CENTRE_REASSIGNED | RESULT_PUBLISHED | SELECTION_CHANGED
    channel: text('channel').notNull(), // SMS | WHATSAPP | WEBHOOK
    status: text('status').default('QUEUED').notNull(), // QUEUED | SENT | DELIVERED | RETRYING | DEAD_LETTER
    attempts: integer('attempts').default(0).notNull(),
    externalMessageId: text('external_message_id'),
    payload: jsonb('payload').notNull(),
    signatureHeader: text('signature_header'),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at'),
    deliveredAt: timestamp('delivered_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uniq_notify_dedup').on(
      t.recipientId,
      t.eventRevision,
      t.templateType,
      t.channel
    ),
  ]
);

export const processedEvents = notificationsSchema.table(
  'processed_events',
  {
    consumerName: text('consumer_name').notNull(),
    eventId: text('event_id').notNull(),
    processedAt: timestamp('processed_at').defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.consumerName, t.eventId] })]
);
