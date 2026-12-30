ALTER TABLE "test_case" ADD COLUMN "content_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "test_spec" ADD COLUMN "content_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "step_execution" ADD COLUMN "endpoint_id" uuid;--> statement-breakpoint
ALTER TABLE "step_execution" ADD CONSTRAINT "step_execution_project_id_endpoint_id_system_endpoint_project_id_id_fk" FOREIGN KEY ("project_id","endpoint_id") REFERENCES "public"."system_endpoint"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "step_execution_in_flight" ON "step_execution" USING btree ("endpoint_id") WHERE "step_execution"."status" in ('SUBMITTING', 'RUNNING');