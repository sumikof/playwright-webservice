CREATE TABLE "environment_state_check" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"date" text DEFAULT '' NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"api_base_url" text NOT NULL,
	"auth_secret_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"submitted_at" timestamp with time zone,
	"run_id" text,
	"turn" boolean DEFAULT false NOT NULL,
	"touched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "environment_state_check_source_id_date_unique" UNIQUE("source_id","date")
);
--> statement-breakpoint
ALTER TABLE "environment_state_source" ADD COLUMN "configured_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "system_endpoint" ADD COLUMN "state_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "environment_state_check" ADD CONSTRAINT "environment_state_check_source_id_environment_state_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."environment_state_source"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_state_check" ADD CONSTRAINT "environment_state_check_endpoint_id_system_endpoint_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."system_endpoint"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "environment_state_check_endpoint_id_index" ON "environment_state_check" USING btree ("endpoint_id");