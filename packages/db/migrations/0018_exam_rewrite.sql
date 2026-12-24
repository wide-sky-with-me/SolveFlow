-- Kept outside the outcome, which is also used for review and detail projections.
ALTER TABLE exam_app.run_results
  ADD COLUMN private_draft jsonb
  CHECK (private_draft IS NULL OR
    (jsonb_typeof(private_draft) = 'object'
     AND private_draft @> '{"schemaVersion":1,"kind":"answer"}'::jsonb));
