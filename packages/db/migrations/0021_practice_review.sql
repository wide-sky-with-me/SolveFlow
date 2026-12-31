-- Older records keep their original question, answer, image and timestamps.
ALTER TABLE exam_app.practice_records ADD COLUMN review jsonb
    CHECK (review IS NULL OR (jsonb_typeof(review) = 'object' AND review->>'schemaVersion' = '1'));
