ALTER TABLE "execution" ADD COLUMN "first_judged_at" timestamp with time zone;--> statement-breakpoint
-- これまでの実行は、最初に判定の出た試行の終了時刻を使う
UPDATE "execution" e SET "first_judged_at" = (SELECT min(a."finished_at") FROM "execution_attempt" a WHERE a."execution_id" = e."id" AND a."verdict" <> 'PENDING') WHERE e."first_verdict" <> 'PENDING';