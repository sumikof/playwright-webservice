-- Phase 1 の手順は並び順に実行していた。依存として書き、これまでと同じ順に動くようにする
INSERT INTO "step_dependency" ("spec_id", "from_step_id", "to_step_id")
SELECT x."spec_id", x."prev", x."id"
FROM (SELECT "spec_id", "id", lag("id") OVER (PARTITION BY "spec_id" ORDER BY "position") AS "prev" FROM "test_step") x
WHERE x."prev" IS NOT NULL
ON CONFLICT DO NOTHING;
