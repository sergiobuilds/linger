-- +goose Up
ALTER TABLE memory_index.tracking_items
    ADD COLUMN due_window jsonb,
    ADD CONSTRAINT tracking_due_window_requires_period
    CHECK (due_window IS NULL OR (due_at IS NULL AND due_text IS NOT NULL));

-- +goose Down
ALTER TABLE memory_index.tracking_items DROP COLUMN due_window;
