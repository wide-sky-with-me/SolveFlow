-- Existing attempts keep their scoring and draft policy through the last revision.
ALTER TABLE exam_app.answer_plans
  ADD COLUMN simulation_version smallint NOT NULL DEFAULT 1 CHECK (simulation_version IN (1, 2));

-- The pre-verification exchange and publication are one transaction. The
-- marker survives a separate worker finalizing this draft, never a retake.
ALTER TABLE exam_app.answer_drafts
  ADD COLUMN simulation_deferred boolean NOT NULL DEFAULT false;
