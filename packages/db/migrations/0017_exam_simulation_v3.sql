-- Keep the original default and every frozen plan. Only new attempts write v3.
ALTER TABLE exam_app.answer_plans
  DROP CONSTRAINT answer_plans_simulation_version_check,
  ADD CONSTRAINT answer_plans_simulation_version_check CHECK (simulation_version IN (1, 2, 3));
