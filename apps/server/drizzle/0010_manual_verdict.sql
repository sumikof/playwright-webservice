ALTER TABLE "manual_review" ALTER COLUMN "verdict" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD COLUMN "manual_verdict" "verdict";