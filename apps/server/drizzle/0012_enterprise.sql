CREATE TYPE "public"."token_scope" AS ENUM('notify', 'api');--> statement-breakpoint
CREATE TABLE "login_throttle" (
	"key" text PRIMARY KEY NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_identity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" "identity_provider" NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"name" text,
	"display_name" text NOT NULL,
	"email" text,
	"groups" text[] DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_identity_issuer_subject_unique" UNIQUE("issuer","subject")
);
--> statement-breakpoint
DROP INDEX "artifact_expires_at_index";--> statement-breakpoint
ALTER TABLE "api_token" ADD COLUMN "scope" "token_scope" DEFAULT 'notify' NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "evidence_days" integer;--> statement-breakpoint
ALTER TABLE "user_identity" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "user_identity" ADD COLUMN "groups" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD COLUMN "keep_evidence" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "artifact_available" ON "artifact" USING btree ("project_id") WHERE "artifact"."status" = 'available';--> statement-breakpoint
ALTER TABLE "artifact" DROP COLUMN "expires_at";--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_evidence_days" CHECK ("project"."evidence_days" between 1 and 3650);