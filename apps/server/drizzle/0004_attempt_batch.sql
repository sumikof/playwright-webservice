ALTER TABLE "execution" DROP CONSTRAINT "execution_project_id_batch_id_run_batch_project_id_id_fk";
--> statement-breakpoint
DROP INDEX "execution_batch_id_index";--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD COLUMN "batch_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD COLUMN "queue_no" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "execution_attempt_queue_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "step_submission" ADD COLUMN "external_steps" jsonb;--> statement-breakpoint
ALTER TABLE "step_submission" ADD COLUMN "deadline_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_project_id_batch_id_run_batch_project_id_id_fk" FOREIGN KEY ("project_id","batch_id") REFERENCES "public"."run_batch"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "execution_attempt_batch_id_index" ON "execution_attempt" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "step_execution_queue" ON "step_execution" USING btree ("endpoint_id") WHERE "step_execution"."status" = 'READY';--> statement-breakpoint
ALTER TABLE "execution" DROP COLUMN "batch_id";