CREATE TABLE "environment_state_source" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"kind" "state_kind" NOT NULL,
	"key" text DEFAULT '' NOT NULL,
	"operation_id" uuid,
	"inputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"value_path" text DEFAULT '' NOT NULL,
	"success_value" text DEFAULT '' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "environment_state_source_environment_id_kind_key_unique" UNIQUE("environment_id","kind","key")
);
--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD COLUMN "business_days" date[];--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD COLUMN "planned_days" date[];--> statement-breakpoint
ALTER TABLE "wait_condition" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "environment_state_source" ADD CONSTRAINT "environment_state_source_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_state_source" ADD CONSTRAINT "environment_state_source_project_id_operation_id_operation_project_id_id_fk" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."operation"("project_id","id") ON DELETE no action ON UPDATE no action;