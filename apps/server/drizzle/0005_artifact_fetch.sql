ALTER TYPE "public"."artifact_status" ADD VALUE 'pending' BEFORE 'available';--> statement-breakpoint
ALTER TABLE "artifact" ADD COLUMN "fetch_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "artifact" ADD COLUMN "fetch_after" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "artifact_fetch_queue" ON "artifact" USING btree ("fetch_after") WHERE "artifact"."fetch_after" is not null;