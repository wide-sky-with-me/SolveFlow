-- Free batches can receive the first image before any question slot exists.
ALTER TABLE exam_app.upload_intents
    ADD COLUMN batch_attempt_id uuid,
    ALTER COLUMN slot_id DROP NOT NULL,
    ADD CONSTRAINT upload_destination CHECK ((slot_id IS NULL) <> (batch_attempt_id IS NULL)),
    ADD CONSTRAINT batch_attempt_owner FOREIGN KEY (batch_attempt_id,student_id)
        REFERENCES exam_app.exam_attempts(id,student_id);
CREATE INDEX upload_batch_attempt ON exam_app.upload_intents(batch_attempt_id,asset_id)
    WHERE batch_attempt_id IS NOT NULL;
