ALTER TABLE song_queue
ADD COLUMN public_id BINARY(16) NULL AFTER queue_id;

UPDATE song_queue
SET public_id = UNHEX(REPLACE(UUID(), '-', ''))
WHERE public_id IS NULL;

ALTER TABLE song_queue
MODIFY COLUMN public_id BINARY(16) NOT NULL;

CREATE UNIQUE INDEX unique_song_queue_public_id
ON song_queue (public_id);

UPDATE song_queue
SET queue_position = queue_id
WHERE queue_position IS NULL;

INSERT IGNORE INTO audit_actions (action_code)
VALUES
    ('queue.enqueue'),
    ('queue.allocate'),
    ('queue.start'),
    ('queue.complete'),
    ('queue.skip'),
    ('queue.remove'),
    ('queue.requeue');
