-- An open commit says which sides of settled conflicts wait for a commit. `convert`
-- finds those of the sessions there are, which it tries at each start.
CREATE TABLE sessions_without_settled (
    session_id uuid PRIMARY KEY REFERENCES edit_sessions ON DELETE CASCADE
);
INSERT INTO sessions_without_settled SELECT id FROM edit_sessions;
