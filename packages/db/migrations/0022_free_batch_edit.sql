-- Keep slot IDs, revisions, model usage and foreign keys for the historical record.
-- All existing readers and writers see only active slots through the updatable view.
ALTER TABLE exam_app.question_slots RENAME TO question_slot_records;
ALTER TABLE exam_app.question_slot_records
    ADD COLUMN removed_at timestamptz,
    ALTER COLUMN position DROP NOT NULL,
    ALTER COLUMN ordinal DROP NOT NULL,
    ADD CONSTRAINT slot_active_position CHECK (
        (removed_at IS NULL AND position IS NOT NULL AND ordinal IS NOT NULL)
        OR (removed_at IS NOT NULL AND position IS NULL AND ordinal IS NULL)
    );

CREATE VIEW exam_app.question_slots WITH (security_invoker = true) AS
    SELECT id, module_id, attempt_id, student_id, position, ordinal,
           current_revision_id, current_run_id, published_presentation_id,
           completed_once_at, version, created_at, deferred_at, published_review_id, skipped_at
    FROM exam_app.question_slot_records WHERE removed_at IS NULL
    WITH LOCAL CHECK OPTION;
