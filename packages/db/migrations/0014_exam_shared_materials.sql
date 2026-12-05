-- Pre-attached shared materials for unphotographed slots in managed exams.
CREATE TABLE exam_app.slot_pending_materials (
  slot_id uuid NOT NULL,
  attempt_id uuid NOT NULL REFERENCES exam_app.exam_attempts(id) ON DELETE CASCADE,
  student_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  position integer NOT NULL CHECK(position BETWEEN 1 AND 7),
  attached_by uuid NOT NULL REFERENCES exam_app.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (slot_id, asset_id),
  FOREIGN KEY (slot_id, student_id) REFERENCES exam_app.question_slots(id, student_id) ON DELETE CASCADE,
  FOREIGN KEY (asset_id, student_id) REFERENCES exam_app.media_assets(id, owner_user_id)
);
CREATE INDEX slot_pending_materials_attempt_idx ON exam_app.slot_pending_materials(attempt_id, slot_id, position);
CREATE INDEX slot_pending_materials_asset_idx ON exam_app.slot_pending_materials(asset_id);
