-- +goose Up
ALTER TABLE memory_index.tracking_items
    ADD COLUMN due_inference jsonb,
    ADD CONSTRAINT tracking_due_inference_requires_time
    CHECK (due_inference IS NULL OR (due_at IS NOT NULL AND due_text IS NOT NULL));

-- +goose Down
-- Preserve the original wording without turning estimates into stated times.
UPDATE memory_index.tracking_items SET due_at = NULL, due_inference = NULL
WHERE due_inference IS NOT NULL;
ALTER TABLE memory_index.tracking_items DROP COLUMN due_inference;
