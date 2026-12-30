-- 確定版と履歴は書き換えない。保持期間を過ぎた行の削除だけ、専用の設定を付けたトランザクションで許す
CREATE FUNCTION pws_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('pws.retention', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON asset_revision FOR EACH ROW EXECUTE FUNCTION pws_append_only();--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON asset_change FOR EACH ROW EXECUTE FUNCTION pws_append_only();--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION pws_append_only();--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON manual_review FOR EACH ROW EXECUTE FUNCTION pws_append_only();--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON failure_note FOR EACH ROW EXECUTE FUNCTION pws_append_only();--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON environment_observation FOR EACH ROW EXECUTE FUNCTION pws_append_only();--> statement-breakpoint
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON run_variable FOR EACH ROW EXECUTE FUNCTION pws_append_only();
