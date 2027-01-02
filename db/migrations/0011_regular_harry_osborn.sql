ALTER TABLE "line_sessions" ADD COLUMN "answer_message_ids" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "answer_message_ids" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "submissions_line_user_id_idx" ON "submissions" USING btree ("line_user_id");