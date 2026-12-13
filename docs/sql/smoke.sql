-- 仅供已加载 schema.sql 的空白测试库。以下时间为合成测试时刻。
BEGIN;
SET LOCAL search_path = shicai, pg_catalog;
CREATE TEMP TABLE checks (test_name text PRIMARY KEY) ON COMMIT DROP;

CREATE FUNCTION pg_temp.expect(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Failed: %', label; END IF;
    INSERT INTO checks VALUES (label);
END $$;

CREATE FUNCTION pg_temp.reject_stmt(sql_text text, expected_state text, label text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE sql_text;
    EXCEPTION WHEN OTHERS THEN
        IF SQLSTATE <> expected_state THEN RAISE; END IF;
        INSERT INTO checks VALUES (label);
        RETURN;
    END;
    RAISE EXCEPTION 'Unexpected success: %', label;
END $$;

DO $cases$
DECLARE
    u uuid := '00000000-0000-0000-0000-000000000001';
    other_user uuid := '00000000-0000-0000-0000-000000000002';
    item uuid := '10000000-0000-0000-0000-000000000001';
    t timestamptz := '2030-01-01 00:00:00+08';
    hits integer;
BEGIN
    INSERT INTO issue(code, sort_key, draw_date) VALUES ('2026139', 1, DATE '2026-01-01');
    INSERT INTO issue(code, sort_key, draw_date, selection_from, cutoff_at,
                      schedule_state, schedule_source, schedule_checked_at)
    VALUES ('2026142', 4, DATE '2030-01-01', t - interval '1 day', t, 'verified', 'fixture', t - interval '1 day');
    INSERT INTO issue(code, sort_key, previous_code, draw_date)
    VALUES ('2026143', 5, '2026142', DATE '2030-01-03');
    PERFORM pg_temp.expect((SELECT can_confirm(i, t - interval '1 microsecond') FROM issue i WHERE code='2026142'), 'open before cutoff');
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t) FROM issue i WHERE code='2026142'), 'closed exactly at cutoff');
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t + interval '1 second') FROM issue i WHERE code='2026142'), 'closed while waiting');
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t) FROM issue i WHERE code='2026143'), 'missing schedule stays closed');
    UPDATE issue SET schedule_source='fixture',schedule_checked_at=t,cutoff_at=t + interval '1 day'
        WHERE code='2026143';
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET schedule_state='verified' WHERE code='2026143' $s$, '23514', 'verified requires both bounds');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET schedule_state='verified',selection_from='2029-12-31 23:59:59+08'
        WHERE code='2026143' $s$, '23P01', 'overlapping periods');
    UPDATE issue SET schedule_state='verified',selection_from=t WHERE code='2026143';
    PERFORM pg_temp.expect((SELECT can_confirm(i, t) FROM issue i WHERE code='2026143'), 'next issue opens at boundary');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5,5]::red_six $s$, '23514', 'duplicate red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[2,1,3,4,5,6]::red_six $s$, '23514', 'unsorted red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5,34]::red_six $s$, '23514', 'red overflow');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5]::red_six $s$, '23514', 'missing red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5,NULL]::red_six $s$, '23514', 'null red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[[1,2,3],[4,5,6]]::red_six $s$, '23514', 'nested red');
    PERFORM pg_temp.reject_stmt($s$ SELECT '[0:5]={1,2,3,4,5,6}'::red_six $s$, '23514', 'wrong lower bound');
    PERFORM pg_temp.reject_stmt($s$ SELECT 17::blue_one $s$, '23514', 'blue overflow');

    INSERT INTO app_user(id, email_key) VALUES (u, 'a@example.invalid'), (other_user, 'b@example.invalid');
    PERFORM pg_temp.expect((SELECT NOT memory_enabled FROM app_user WHERE id=u), 'memory defaults off');
    INSERT INTO sheet(user_id,code) VALUES (u,'2026142');
    INSERT INTO pick(user_id,code,id,position,reds,blue,origin,accepted_at)
    VALUES (u,'2026142',item,1,ARRAY[1,5,8,15,23,30],8,'manual',t - interval '1 minute');
    PERFORM pg_temp.reject_stmt(format('UPDATE pick SET user_id=%L',other_user), '23503', 'missing sheet for other owner');
    INSERT INTO draft(user_id,id,code,reds,origin,updated_at)
    VALUES (u,item,'2026143',ARRAY[8,16],'manual',t);
    PERFORM pg_temp.expect((SELECT blue IS NULL AND cardinality(reds)=2 FROM draft), 'partial draft');
    PERFORM pg_temp.reject_stmt($s$ UPDATE draft SET reds=ARRAY[8,8] $s$, '23514', 'draft requires distinct red');
    INSERT INTO write_receipt VALUES (u,item,'x','sheet','2026142',1,t);
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO write_receipt SELECT * FROM write_receipt $s$, '23505', 'duplicate request');
    INSERT INTO favorite(user_id,id,label,reds,blue,updated_at)
    VALUES (u,item,'sample',ARRAY[1,5,8,15,23,30],8,t);

    UPDATE issue SET sealed_at=t WHERE code='2026142';
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t - interval '1 minute') FROM issue i WHERE code='2026142'), 'sealed despite old time');
    INSERT INTO draw_revision VALUES ('2026142',1,ARRAY[1,3,5,15,21,22],8,'fixture','v1',t,'initial');
    PERFORM pg_temp.reject_stmt($s$INSERT INTO draw_revision SELECT * FROM draw_revision$s$, '23505', 'same result key');
    PERFORM pg_temp.reject_stmt($s$UPDATE issue SET sealed_at=clock_timestamp(), active_version=1, result_state='verified' WHERE code='2026143'$s$, '23503', 'wrong issue result');
    UPDATE issue SET active_version=1, result_state='verified' WHERE code='2026142';
    SELECT count(*) INTO hits FROM pick p JOIN draw_revision r USING (code)
      CROSS JOIN LATERAL unnest(p.reds) n WHERE n=ANY(r.reds) AND p.blue=r.blue;
    PERFORM pg_temp.expect(hits=3, 'three red hits and matching blue');
    INSERT INTO draw_revision VALUES ('2026142',2,ARRAY[1,3,5,15,21,22],9,'fixture','v2',t,'synthetic correction');
    UPDATE issue SET active_version=2 WHERE code='2026142';
    PERFORM pg_temp.expect((SELECT p.blue=8 AND r.blue=9 AND p.reds=ARRAY[1,5,8,15,23,30]
        FROM pick p JOIN issue i USING(code) JOIN draw_revision r ON (r.code,r.version)=(i.code,i.active_version)), 'correction leaves pick intact');
    SELECT count(*) INTO hits FROM pick p JOIN issue i USING(code)
      JOIN draw_revision r ON (r.code,r.version)=(i.code,i.active_version)
      CROSS JOIN LATERAL unnest(p.reds) n WHERE n=ANY(r.reds) AND p.blue<>r.blue;
    PERFORM pg_temp.expect(hits=3, 'three red hits with different blue');

    INSERT INTO analysis(user_id,target,range_start,range_end,view_mode,updated_at)
    VALUES (u,'2026142','2026139','2026142','lines',t), (u,'2026143','2026139','2026143','lines',t);
    INSERT INTO mark(user_id,target,id,kind,a_issue,a_color,a_num)
    VALUES (u,'2026142',item,'circle','2026139','red',8),
           (u,'2026143',other_user,'circle','2026139','red',8);
    PERFORM pg_temp.reject_stmt($s$ UPDATE mark SET kind='line' $s$, '23514', 'missing endpoint');
    PERFORM pg_temp.reject_stmt($s$ UPDATE mark SET a_color='blue',a_num=17 $s$, '23514', 'invalid blue endpoint');
    UPDATE mark SET kind='line',b_issue='2026142',b_color='red',b_num=16 WHERE target='2026142';
    INSERT INTO import_receipt VALUES (u,item,'pick',item,'x',item,t);
    DELETE FROM pick WHERE user_id=u AND code='2026142';
    UPDATE sheet SET history_deleted_at=t WHERE user_id=u AND code='2026142';
    PERFORM pg_temp.expect((SELECT count(*)=2 FROM mark), 'delete picks keeps marks');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO import_receipt SELECT * FROM import_receipt $s$, '23505', 'deleted import stays deduplicated');
    DELETE FROM analysis WHERE user_id=u AND target='2026142';
    PERFORM pg_temp.expect((SELECT count(*)=1 AND min(target)='2026143' FROM mark), 'only targeted marks cascade');
    PERFORM pg_temp.expect((SELECT count(*)=1 FROM favorite) AND (SELECT count(*)=1 FROM draft), 'favorite and draft unaffected');

    UPDATE app_user SET memory_enabled=true WHERE id=u;
    INSERT INTO preference VALUES (u,'red',16,'keep',t);
    INSERT INTO conversation(user_id,id,title,updated_at) VALUES(u,item,'sample',t);
    INSERT INTO message(user_id,conversation_id,ordinal,role,body,created_at) VALUES (u,item,1,'user','sample',t);
    PERFORM pg_temp.reject_stmt(format('UPDATE message SET user_id=%L',other_user), '23503', 'other owner conversation');
    DELETE FROM conversation WHERE user_id=u AND id=item;
    PERFORM pg_temp.expect(NOT EXISTS(SELECT FROM message) AND EXISTS(SELECT FROM preference), 'conversation deletion keeps preferences');
END $cases$;
SELECT count(*) AS passed_checks FROM checks;
ROLLBACK;
