CREATE TABLE exam_app.practice_records (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id uuid NOT NULL REFERENCES exam_app.users(id),
    request_id uuid NOT NULL,
    exam text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    status text NOT NULL DEFAULT 'running'
        CHECK (status IN ('running','completed','needs_clarification','cancelled','failed')),
    calls integer NOT NULL DEFAULT 0 CHECK (calls BETWEEN 0 AND 24),
    verdict text CHECK (verdict IN ('pass','fail','unknown')),
    image_bytes integer CHECK (image_bytes > 0),
    image_sha256 text CHECK (image_sha256 ~ '^[a-f0-9]{64}$'),
    question_text text,
    answer_text text,
    UNIQUE(student_id,request_id),
    CHECK ((image_bytes IS NULL) = (image_sha256 IS NULL)),
    CHECK ((status='running') = (finished_at IS NULL)),
    CHECK ((status='completed') = (answer_text IS NOT NULL)),
    CHECK (status <> 'completed' OR image_bytes IS NOT NULL)
);
CREATE INDEX practice_records_recent ON exam_app.practice_records (created_at DESC,id DESC);
