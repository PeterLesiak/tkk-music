CREATE TABLE IF NOT EXISTS voting_settings (
    voting_settings_id TINYINT UNSIGNED NOT NULL,
    max_ranked_songs TINYINT UNSIGNED NOT NULL DEFAULT 5,
    show_live_results BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by_user_id INT UNSIGNED NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (voting_settings_id),
    CONSTRAINT check_voting_settings_singleton CHECK (voting_settings_id = 1),
    CONSTRAINT check_voting_max_ranked_songs CHECK (max_ranked_songs BETWEEN 1 AND 20),
    CONSTRAINT foreign_key_voting_settings_updated_by FOREIGN KEY (updated_by_user_id) REFERENCES users (user_id)
);

INSERT IGNORE INTO voting_settings (voting_settings_id, max_ranked_songs, show_live_results)
VALUES (1, 5, FALSE);

CREATE TABLE IF NOT EXISTS daily_voting_polls (
    daily_voting_poll_id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    target_date DATE NOT NULL,
    state_code VARCHAR(32) NOT NULL,
    max_ranked_songs TINYINT UNSIGNED NOT NULL,
    generation_error VARCHAR(255) NULL,
    opened_at DATETIME(6) NULL,
    ballot_cutoff_at DATETIME(6) NOT NULL,
    closed_at DATETIME(6) NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (daily_voting_poll_id),
    UNIQUE KEY unique_daily_voting_poll_date (target_date),
    KEY index_daily_voting_poll_state_cutoff (state_code, ballot_cutoff_at),
    CONSTRAINT check_daily_voting_poll_max_rank CHECK (max_ranked_songs BETWEEN 1 AND 20)
);

CREATE TABLE IF NOT EXISTS daily_voting_ballots (
    daily_voting_poll_id INT UNSIGNED NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    submitted_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (daily_voting_poll_id, user_id),
    CONSTRAINT foreign_key_daily_voting_ballots_poll FOREIGN KEY (daily_voting_poll_id) REFERENCES daily_voting_polls (daily_voting_poll_id) ON DELETE CASCADE,
    CONSTRAINT foreign_key_daily_voting_ballots_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS daily_voting_ballot_items (
    daily_voting_poll_id INT UNSIGNED NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    song_id INT UNSIGNED NOT NULL,
    rank_position TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (daily_voting_poll_id, user_id, rank_position),
    UNIQUE KEY unique_daily_voting_ballot_song (daily_voting_poll_id, user_id, song_id),
    KEY index_daily_voting_ballot_song (daily_voting_poll_id, song_id),
    CONSTRAINT foreign_key_daily_voting_ballot_items_ballot FOREIGN KEY (daily_voting_poll_id, user_id) REFERENCES daily_voting_ballots (daily_voting_poll_id, user_id) ON DELETE CASCADE,
    CONSTRAINT foreign_key_daily_voting_ballot_items_song FOREIGN KEY (song_id) REFERENCES songs (song_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS daily_voting_results (
    daily_voting_poll_id INT UNSIGNED NOT NULL,
    song_id INT UNSIGNED NOT NULL,
    final_rank INT UNSIGNED NOT NULL,
    total_points INT UNSIGNED NOT NULL,
    first_place_votes INT UNSIGNED NOT NULL,
    selected_for_queue BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (daily_voting_poll_id, song_id),
    UNIQUE KEY unique_daily_voting_result_rank (daily_voting_poll_id, final_rank),
    CONSTRAINT foreign_key_daily_voting_results_poll FOREIGN KEY (daily_voting_poll_id) REFERENCES daily_voting_polls (daily_voting_poll_id) ON DELETE CASCADE,
    CONSTRAINT foreign_key_daily_voting_results_song FOREIGN KEY (song_id) REFERENCES songs (song_id) ON DELETE CASCADE
);

ALTER TABLE song_queue
ADD COLUMN voting_poll_id INT UNSIGNED NULL AFTER added_by_actor_type_id;

ALTER TABLE song_queue
ADD CONSTRAINT foreign_key_song_queue_voting_poll FOREIGN KEY (voting_poll_id) REFERENCES daily_voting_polls (daily_voting_poll_id);

INSERT IGNORE INTO audit_actions (action_code)
VALUES
    ('voting.settings.update'),
    ('voting.ballot.submit'),
    ('voting.poll.close');

INSERT INTO permission_categories (category_code)
VALUES ('voting')
ON DUPLICATE KEY UPDATE category_code = VALUES(category_code);

INSERT INTO permissions (permission_code, permission_category_id, description)
SELECT 'voting.manage', permission_category_id, 'Zarządzanie ustawieniami głosowania i harmonogramem głosowania'
FROM permission_categories
WHERE category_code = 'voting'
ON DUPLICATE KEY UPDATE description = VALUES(description);

INSERT INTO role_permissions (role_id, permission_id)
SELECT roles.role_id, permissions.permission_id
FROM roles
JOIN permissions ON permissions.permission_code = 'voting.manage'
WHERE roles.role_code = 'admin'
ON DUPLICATE KEY UPDATE role_id = VALUES(role_id);
