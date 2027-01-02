ALTER TABLE "project" ALTER COLUMN "evidence_days" SET DEFAULT 14;--> statement-breakpoint
ALTER TABLE "system_endpoint" ADD COLUMN "health_ok" boolean;--> statement-breakpoint
ALTER TABLE "system_endpoint" ADD COLUMN "health_message" text;--> statement-breakpoint
ALTER TABLE "system_endpoint" ADD COLUMN "health_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "test_plan" ADD COLUMN "max_concurrency" integer;--> statement-breakpoint
ALTER TABLE "step_execution" ADD COLUMN "builds" jsonb;--> statement-breakpoint
CREATE INDEX "external_signal_project_id_received_at_index" ON "external_signal" USING btree ("project_id","received_at");--> statement-breakpoint
ALTER TABLE "step_submission" DROP COLUMN "api_build";--> statement-breakpoint
ALTER TABLE "test_plan" ADD CONSTRAINT "test_plan_concurrency" CHECK ("test_plan"."max_concurrency" between 1 and 100);--> statement-breakpoint
-- 環境の観測は、書き換えは拒むが、古いものの整理は許す(service/retention.ts)
DROP TRIGGER append_only ON environment_observation;--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE ON environment_observation FOR EACH ROW EXECUTE FUNCTION pws_append_only();--> statement-breakpoint
CREATE TRIGGER append_only_recent BEFORE DELETE ON environment_observation FOR EACH ROW WHEN (OLD.observed_at > now() - interval '30 days') EXECUTE FUNCTION pws_append_only();
