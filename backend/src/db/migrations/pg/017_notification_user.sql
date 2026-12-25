-- 017_notification_user.sql
ALTER TABLE notifications ADD COLUMN user_id TEXT;
CREATE INDEX idx_notifications_user ON notifications(user_id, created_at DESC);
