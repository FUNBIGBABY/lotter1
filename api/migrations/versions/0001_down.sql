-- 迁移入口先锁表并确认所有业务表为空。保留任何不属于本次迁移的依赖。
DROP TABLE shicai.import_receipt, shicai.write_receipt, shicai.change_log;
DROP TABLE shicai.mark, shicai.analysis, shicai.favorite, shicai.draft, shicai.pick, shicai.sheet;
DROP TABLE shicai.auth_session, shicai.auth_challenge, shicai.app_user;
DROP FUNCTION shicai.can_confirm(shicai.issue, timestamptz);
ALTER TABLE shicai.issue DROP CONSTRAINT issue_active_result;
DROP TABLE shicai.draw_revision, shicai.issue, shicai.publication;
DROP FUNCTION shicai.guard_revision(), shicai.guard_issue_update();
DROP DOMAIN shicai.blue_one, shicai.red_six, shicai.ball_color, shicai.issue_code;
DROP FUNCTION shicai.valid_numbers(integer[], integer, integer);
DROP SCHEMA shicai RESTRICT;
