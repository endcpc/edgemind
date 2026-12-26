ALTER TABLE "conversations" ADD COLUMN "active_skills" jsonb;--> statement-breakpoint
ALTER TABLE "skills" ADD COLUMN "always_load" boolean DEFAULT false NOT NULL;