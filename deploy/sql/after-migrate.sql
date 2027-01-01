-- マイグレーションの後に、pws_owner で実行する(何度実行してもよい)。
-- 監査ログは追記だけにし、アプリが侵害されても、書き換えと削除をできなくする
revoke update, delete, truncate on audit_log from pws_app;
revoke insert, update, delete on all tables in schema drizzle from pws_app;
