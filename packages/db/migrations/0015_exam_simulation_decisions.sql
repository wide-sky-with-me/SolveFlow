-- NULL marks an older frozen plan. Do not reconstruct initial choices from
-- actions that may already have moved, or rewrite immutable presentations.
ALTER TABLE exam_app.answer_plan_items
  ADD COLUMN initial_action text CHECK (initial_action IN ('original','simulate_alternative'));
ALTER TABLE exam_app.answer_presentations
  ADD COLUMN simulation_decision text CHECK (simulation_decision IN
    ('difficulty','fallback','deadline','recovery','deferred','unavailable','regular','retained'));
