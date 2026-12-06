import { execSql, closeDb } from '../shared/db.js';
import { fileURLToPath } from 'node:url';

/**
 * Idempotent SQL schema migration.
 * Enforces database-level CHECK constraints and UNIQUE keys for core invariants:
 * - No double fee charge or double objection refund
 * - No centre-shift capacity or ground-floor overfill
 * - No duplicate notifications on the same channel
 */
export async function runMigrations(): Promise<void> {
  const ddl = `
    CREATE SCHEMA IF NOT EXISTS portal;
    CREATE SCHEMA IF NOT EXISTS exam_ops;
    CREATE SCHEMA IF NOT EXISTS results;
    CREATE SCHEMA IF NOT EXISTS notifications;

    -- 1. PORTAL SCHEMA
    CREATE TABLE IF NOT EXISTS portal.users (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      dob TEXT NOT NULL,
      phone TEXT NOT NULL,
      department_id INTEGER,
      passkey_credential_id TEXT,
      passkey_public_key TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS portal.applications (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL UNIQUE,
      roll_number TEXT NOT NULL UNIQUE,
      district_pref_1 TEXT NOT NULL,
      district_pref_2 TEXT NOT NULL,
      district_pref_3 TEXT NOT NULL,
      fee_waiver BOOLEAN NOT NULL DEFAULT FALSE,
      needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
      needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
      photo_key TEXT NOT NULL,
      photo_version INTEGER NOT NULL DEFAULT 1,
      fee_status TEXT NOT NULL DEFAULT 'UNPAID',
      status TEXT NOT NULL DEFAULT 'SUBMITTED',
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS portal.payments (
      id SERIAL PRIMARY KEY,
      application_id INTEGER NOT NULL,
      charge_type TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      refund_idempotency_key TEXT UNIQUE,
      amount_paise INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'INITIATED',
      gateway_txn_id TEXT,
      callback_status TEXT,
      query_status TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uniq_app_charge_ref UNIQUE (application_id, charge_type, reference_id)
    );

    CREATE TABLE IF NOT EXISTS portal.objections (
      id SERIAL PRIMARY KEY,
      application_id INTEGER NOT NULL,
      shift_code TEXT NOT NULL,
      question_no INTEGER NOT NULL,
      proposed_answer TEXT NOT NULL,
      rationale TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
      payment_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uniq_obj_app_q UNIQUE (application_id, shift_code, question_no)
    );

    CREATE TABLE IF NOT EXISTS portal.portal_outbox (
      id SERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 2,
      correlation_id TEXT NOT NULL,
      payload JSONB NOT NULL,
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- 2. EXAM_OPS SCHEMA
    CREATE TABLE IF NOT EXISTS exam_ops.districts (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS exam_ops.centres (
      id SERIAL PRIMARY KEY,
      district_code TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      total_capacity INTEGER NOT NULL,
      ground_floor_capacity INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE'
    );

    CREATE TABLE IF NOT EXISTS exam_ops.shifts (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      exam_date TEXT NOT NULL,
      question_count INTEGER NOT NULL DEFAULT 150
    );

    CREATE TABLE IF NOT EXISTS exam_ops.centre_shifts (
      id SERIAL PRIMARY KEY,
      centre_id INTEGER NOT NULL,
      shift_code TEXT NOT NULL,
      total_capacity INTEGER NOT NULL,
      ground_floor_capacity INTEGER NOT NULL,
      allocated_total INTEGER NOT NULL DEFAULT 0,
      allocated_ground_floor INTEGER NOT NULL DEFAULT 0,
      CONSTRAINT uniq_centre_shift UNIQUE (centre_id, shift_code),
      CONSTRAINT chk_total_capacity CHECK (allocated_total >= 0 AND allocated_total <= total_capacity),
      CONSTRAINT chk_gf_capacity CHECK (allocated_ground_floor >= 0 AND allocated_ground_floor <= ground_floor_capacity)
    );

    CREATE TABLE IF NOT EXISTS exam_ops.allocations (
      id SERIAL PRIMARY KEY,
      application_id INTEGER NOT NULL UNIQUE,
      roll_number TEXT NOT NULL UNIQUE,
      candidate_name TEXT NOT NULL,
      dob TEXT NOT NULL,
      district_code TEXT NOT NULL,
      centre_id INTEGER NOT NULL,
      centre_name TEXT NOT NULL,
      shift_code TEXT NOT NULL,
      seat_no INTEGER NOT NULL,
      is_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
      has_scribe BOOLEAN NOT NULL DEFAULT FALSE,
      allocation_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      allocated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_ops.admit_cards (
      id SERIAL PRIMARY KEY,
      application_id INTEGER NOT NULL,
      roll_number TEXT NOT NULL,
      allocation_version INTEGER NOT NULL,
      photo_version INTEGER NOT NULL,
      qr_token TEXT NOT NULL UNIQUE,
      pdf_object_key TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      generated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_ops.upload_batches (
      id SERIAL PRIMARY KEY,
      hub_code TEXT NOT NULL,
      batch_id TEXT NOT NULL UNIQUE,
      total_chunks INTEGER NOT NULL,
      received_chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_ops.answer_sheets (
      id SERIAL PRIMARY KEY,
      application_id INTEGER NOT NULL,
      roll_number TEXT NOT NULL UNIQUE,
      shift_code TEXT NOT NULL,
      hub_code TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      sheet_object_key TEXT NOT NULL,
      sheet_checksum TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'UPLOADED',
      responses JSONB,
      review_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_ops.attendance_records (
      id SERIAL PRIMARY KEY,
      centre_id INTEGER NOT NULL,
      shift_code TEXT NOT NULL,
      roll_number TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_ops.answer_keys (
      id SERIAL PRIMARY KEY,
      shift_code TEXT NOT NULL,
      version INTEGER NOT NULL,
      stage TEXT NOT NULL,
      answers JSONB NOT NULL,
      dropped_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
      changed_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uniq_key_shift_ver UNIQUE (shift_code, version)
    );

    CREATE TABLE IF NOT EXISTS exam_ops.normalisation_configs (
      id SERIAL PRIMARY KEY,
      version INTEGER NOT NULL UNIQUE,
      exam_revision INTEGER NOT NULL,
      shift_stats JSONB NOT NULL,
      overall_mean DOUBLE PRECISION NOT NULL,
      overall_sd DOUBLE PRECISION NOT NULL,
      reason TEXT NOT NULL,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_ops.scores (
      id SERIAL PRIMARY KEY,
      application_id INTEGER NOT NULL UNIQUE,
      roll_number TEXT NOT NULL UNIQUE,
      shift_code TEXT NOT NULL,
      answer_key_version INTEGER NOT NULL,
      normalisation_version INTEGER NOT NULL,
      raw_marks DOUBLE PRECISION NOT NULL,
      normalised_marks DOUBLE PRECISION NOT NULL,
      correct_count INTEGER NOT NULL,
      wrong_count INTEGER NOT NULL,
      blank_count INTEGER NOT NULL,
      breakdown JSONB NOT NULL,
      computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_ops.ops_outbox (
      id SERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 2,
      correlation_id TEXT NOT NULL,
      payload JSONB NOT NULL,
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- 3. RESULTS READ-MODEL SCHEMA
    CREATE TABLE IF NOT EXISTS results.system_clock (
      id INTEGER PRIMARY KEY,
      override_now_iso TEXT,
      results_publish_at_iso TEXT NOT NULL,
      active_revision INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS results.admit_read_model (
      roll_number TEXT PRIMARY KEY,
      application_id INTEGER NOT NULL,
      candidate_name TEXT NOT NULL,
      centre_name TEXT NOT NULL,
      district_code TEXT NOT NULL,
      shift_code TEXT NOT NULL,
      seat_no INTEGER NOT NULL,
      is_ground_floor BOOLEAN NOT NULL,
      has_scribe BOOLEAN NOT NULL,
      photo_version INTEGER NOT NULL,
      allocation_version INTEGER NOT NULL,
      qr_token TEXT NOT NULL,
      qr_status TEXT NOT NULL,
      pdf_object_key TEXT,
      card_status TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS results.qr_registry (
      qr_token TEXT PRIMARY KEY,
      roll_number TEXT NOT NULL,
      centre_name TEXT NOT NULL,
      shift_code TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS results.merit_snapshots (
      id SERIAL PRIMARY KEY,
      revision INTEGER NOT NULL UNIQUE,
      reason TEXT NOT NULL,
      total_candidates INTEGER NOT NULL,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS results.result_read_model (
      id SERIAL PRIMARY KEY,
      revision INTEGER NOT NULL,
      application_id INTEGER NOT NULL,
      roll_number TEXT NOT NULL,
      shift_code TEXT NOT NULL,
      dob TEXT NOT NULL,
      raw_marks DOUBLE PRECISION NOT NULL,
      normalised_marks DOUBLE PRECISION NOT NULL,
      wrong_count INTEGER NOT NULL,
      merit_rank INTEGER NOT NULL,
      selection_status TEXT NOT NULL,
      selected_department_code TEXT,
      selected_post TEXT,
      provisional_marks DOUBLE PRECISION,
      breakdown JSONB NOT NULL,
      sheet_object_key TEXT NOT NULL,
      answer_key_version INTEGER NOT NULL,
      normalisation_version INTEGER NOT NULL,
      revision_reason TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uniq_result_rev_app UNIQUE (revision, application_id)
    );
    CREATE INDEX IF NOT EXISTS idx_result_roll ON results.result_read_model (roll_number, revision);

    CREATE TABLE IF NOT EXISTS results.scoring_history_log (
      id SERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      correlation_id TEXT NOT NULL,
      application_id INTEGER NOT NULL,
      roll_number TEXT NOT NULL,
      shift_code TEXT NOT NULL,
      dob TEXT NOT NULL,
      raw_marks DOUBLE PRECISION NOT NULL,
      normalised_marks DOUBLE PRECISION NOT NULL,
      wrong_count INTEGER NOT NULL,
      provisional_marks DOUBLE PRECISION,
      breakdown JSONB NOT NULL,
      sheet_object_key TEXT NOT NULL,
      answer_key_version INTEGER NOT NULL,
      normalisation_version INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      reason TEXT NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- 4. NOTIFICATIONS SCHEMA
    CREATE TABLE IF NOT EXISTS notifications.departments (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      post_title TEXT NOT NULL,
      vacancies INTEGER NOT NULL,
      webhook_url TEXT NOT NULL,
      webhook_secret TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications.notification_deliveries (
      id SERIAL PRIMARY KEY,
      recipient_id TEXT NOT NULL,
      recipient_type TEXT NOT NULL,
      event_revision INTEGER NOT NULL,
      template_type TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'QUEUED',
      attempts INTEGER NOT NULL DEFAULT 0,
      external_message_id TEXT,
      payload JSONB NOT NULL,
      signature_header TEXT,
      last_error TEXT,
      sent_at TIMESTAMPTZ,
      delivered_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uniq_notify_dedup UNIQUE (recipient_id, event_revision, template_type, channel)
    );

    CREATE TABLE IF NOT EXISTS notifications.processed_events (
      consumer_name TEXT NOT NULL,
      event_id TEXT NOT NULL,
      processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (consumer_name, event_id)
    );
  `;

  await execSql(ddl);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runMigrations()
    .then(async () => {
      console.log('[Migrate] All 4 schemas and constraints applied successfully.');
      await closeDb();
    })
    .catch(async (err) => {
      console.error('[Migrate] Failed:', err);
      await closeDb();
      process.exit(1);
    });
}
