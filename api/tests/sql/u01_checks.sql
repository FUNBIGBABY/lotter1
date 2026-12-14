-- Run as the migration owner on an empty batch 3 database. The caller rolls
-- back the transaction, including every temporary helper and synthetic row.
SET LOCAL search_path = shicai, pg_catalog;
SET LOCAL TIME ZONE 'UTC';
CREATE TEMP TABLE checks (test_name text PRIMARY KEY) ON COMMIT DROP;

CREATE FUNCTION pg_temp.expect(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Failed: %', label; END IF;
    INSERT INTO checks VALUES (label);
END $$;

-- The exception block rolls back only the failing statement. An unrelated
-- failure (e.g. bad syntax instead of a constraint) must fail the whole run.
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
    mac bytea := decode(repeat('ab',32), 'hex');
    t timestamptz := '2030-01-01 00:00:00+08';
    hits integer;
BEGIN
    INSERT INTO publication(revision,published_at) VALUES (1,t);
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO publication SELECT * FROM publication $s$, '23505', 'single publication');
    PERFORM pg_temp.reject_stmt($s$ SELECT '20-01'::issue_code $s$, '23514', 'numeric issue code');
    PERFORM pg_temp.expect('0001'::issue_code='0001', 'leading zeros preserved');

    INSERT INTO issue(code,sort_key,draw_date) VALUES ('2026139',1,DATE '2029-12-29');
    INSERT INTO issue(code,sort_key,draw_date,selection_from,cutoff_at,
                      schedule_state,schedule_source,schedule_checked_at)
    VALUES ('2026142',4,DATE '2030-01-01',t - interval '1 day',t,'verified','fixture',t - interval '1 day');
    INSERT INTO issue(code,sort_key,previous_code,draw_date)
    VALUES ('2026143',5,'2026142',DATE '2030-01-03');
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t - interval '25 hours') FROM issue i WHERE code='2026142'), 'before opening');
    PERFORM pg_temp.expect((SELECT can_confirm(i, t - interval '1 day') FROM issue i WHERE code='2026142'), 'open at start');
    PERFORM pg_temp.expect((SELECT can_confirm(i, t - interval '1 microsecond') FROM issue i WHERE code='2026142'), 'open before cutoff');
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t) FROM issue i WHERE code='2026142'), 'closed exactly at cutoff');
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t + interval '1 second') FROM issue i WHERE code='2026142'), 'closed while waiting');
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t) FROM issue i WHERE code='2026143'), 'missing schedule stays closed');
    UPDATE issue SET schedule_source='fixture',schedule_checked_at=t,cutoff_at=t + interval '48 hours'
        WHERE code='2026143';
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET schedule_state='verified' WHERE code='2026143' $s$, '23514', 'verified requires both bounds');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET schedule_state='verified',selection_from='2029-12-31 23:59:59+08'
        WHERE code='2026143' $s$, '23P01', 'overlapping periods');
    UPDATE issue SET schedule_state='verified',selection_from=t WHERE code='2026143';
    PERFORM pg_temp.expect((SELECT can_confirm(i, t) FROM issue i WHERE code='2026143'), 'next issue opens at boundary');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET sealed_at=cutoff_at - interval '1 second'
        WHERE code='2026142' $s$, '23514', 'no early sealing');

    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5,5]::red_six $s$, '23514', 'duplicate red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[2,1,3,4,5,6]::red_six $s$, '23514', 'unsorted red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5,34]::red_six $s$, '23514', 'red overflow');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5]::red_six $s$, '23514', 'missing red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[1,2,3,4,5,NULL]::red_six $s$, '23514', 'null red');
    PERFORM pg_temp.reject_stmt($s$ SELECT ARRAY[[1,2,3],[4,5,6]]::red_six $s$, '23514', 'nested red');
    PERFORM pg_temp.reject_stmt($s$ SELECT '[0:5]={1,2,3,4,5,6}'::red_six $s$, '23514', 'wrong lower bound');
    PERFORM pg_temp.reject_stmt($s$ SELECT 17::blue_one $s$, '23514', 'blue overflow');

    INSERT INTO app_user(id,email_key) VALUES (u,'a@example.invalid'), (other_user,'b@example.invalid');
    PERFORM pg_temp.reject_stmt($s$ UPDATE app_user SET email_key='a@example.invalid'
        WHERE email_key='b@example.invalid' $s$, '23505', 'email key unique');
    PERFORM pg_temp.reject_stmt($s$ UPDATE app_user SET email_key=' ' $s$, '23514', 'empty email key');
    PERFORM pg_temp.reject_stmt($s$ UPDATE app_user SET sync_floor=sync_version+1 $s$, '23514', 'sync floor above cursor');
    INSERT INTO auth_challenge(id,email_key,code_mac,issued_at,expires_at)
    VALUES (item,'a@example.invalid',mac,t,t + interval '5 minutes');
    PERFORM pg_temp.reject_stmt($s$ UPDATE auth_challenge SET expires_at=issued_at $s$, '23514', 'challenge lifetime');
    PERFORM pg_temp.reject_stmt($s$ UPDATE auth_challenge SET code_mac='' $s$, '23514', 'empty challenge MAC');
    PERFORM pg_temp.reject_stmt($s$ UPDATE auth_challenge SET attempts=-1 $s$, '23514', 'negative challenge attempts');
    INSERT INTO auth_session(token_hash,user_id,issued_at,expires_at) VALUES (mac,u,t,t + interval '1 day');
    PERFORM pg_temp.reject_stmt($s$ UPDATE auth_session SET expires_at=issued_at $s$, '23514', 'session lifetime');
    PERFORM pg_temp.reject_stmt($s$ UPDATE auth_session SET token_hash='' $s$, '23514', 'empty token hash');
    PERFORM pg_temp.reject_stmt(format('UPDATE auth_session SET user_id=%L',item), '23503', 'session requires account');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO auth_session SELECT * FROM auth_session $s$, '23505', 'duplicate token hash');

    INSERT INTO sheet(user_id,code) VALUES (u,'2026142');
    INSERT INTO pick(user_id,code,id,position,reds,blue,origin,accepted_at)
    VALUES (u,'2026142',item,1,ARRAY[1,5,8,15,23,30],8,'manual',t - interval '1 minute');
    PERFORM pg_temp.reject_stmt(format('UPDATE pick SET user_id=%L',other_user), '23503', 'missing sheet for other owner');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO pick(user_id,code,id,position,reds,blue,origin,accepted_at)
        SELECT user_id,code,gen_random_uuid(),position,reds,9,origin,accepted_at FROM pick $s$, '23505', 'position unique per sheet');
    INSERT INTO draft(user_id,id,code,reds,origin,updated_at)
    VALUES (u,item,'2026143',ARRAY[8,16],'manual',t);
    PERFORM pg_temp.expect((SELECT blue IS NULL AND cardinality(reds)=2 FROM draft), 'partial draft');
    PERFORM pg_temp.reject_stmt($s$ UPDATE draft SET reds=ARRAY[8,8] $s$, '23514', 'draft requires distinct red');
    PERFORM pg_temp.reject_stmt($s$ UPDATE draft SET rules='[]' $s$, '23514', 'draft rules must be object');
    INSERT INTO write_receipt VALUES (u,item,mac,'sheet','2026142',1,t);
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO write_receipt SELECT * FROM write_receipt $s$, '23505', 'duplicate request');
    INSERT INTO favorite(user_id,id,label,reds,blue,updated_at)
    VALUES (u,item,'sample',ARRAY[1,5,8,15,23,30],8,t);
    INSERT INTO change_log(user_id,revision,entity,entity_key,removed)
    VALUES (u,1,'sheet','2026142',false), (u,1,'draft',item::text,true);
    PERFORM pg_temp.expect((SELECT count(*)=2 FROM change_log WHERE revision=1), 'multi-object sync revision');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO change_log SELECT * FROM change_log $s$, '23505', 'duplicate change pointer');

    UPDATE issue SET sealed_at=t WHERE code='2026142';
    PERFORM pg_temp.expect((SELECT NOT can_confirm(i, t - interval '1 minute') FROM issue i WHERE code='2026142'), 'sealed despite old time');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET sealed_at=NULL WHERE code='2026142' $s$, '23514', 'sealed issue cannot reopen');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET selection_from=selection_from + interval '1 hour'
        WHERE code='2026142' $s$, '23514', 'sealed schedule immutable');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO draw_revision
        SELECT code,1,ARRAY[1,3,5,15,21,22],8,'fixture',NULL,sealed_at - interval '1 second',NULL
        FROM issue WHERE code='2026142' $s$, '23514', 'revision cannot predate seal');
    INSERT INTO draw_revision VALUES ('2026142',1,ARRAY[1,3,5,15,21,22],8,'fixture',repeat('a',64),t,'initial');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO draw_revision SELECT * FROM draw_revision $s$, '23505', 'same result key');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET sealed_at=cutoff_at,active_version=1,result_state='verified'
        WHERE code='2026143' $s$, '23503', 'wrong issue result');
    UPDATE issue SET active_version=1,result_state='verified' WHERE code='2026142';
    SELECT count(*) INTO hits FROM pick p JOIN draw_revision r USING (code)
      CROSS JOIN LATERAL unnest(p.reds) n WHERE n=ANY(r.reds) AND p.blue=r.blue;
    PERFORM pg_temp.expect(hits=3, 'three red hits and matching blue');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO draw_revision
        SELECT code,3,reds,9,source_ref,source_digest,checked_at,reason FROM draw_revision
        WHERE code='2026142' AND version=1 $s$, '23514', 'revision gap');
    INSERT INTO draw_revision VALUES ('2026142',2,ARRAY[1,3,5,15,21,22],9,'fixture',repeat('b',64),t + interval '1 minute','synthetic correction');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO draw_revision
        SELECT code,3,reds,10,source_ref,source_digest,checked_at - interval '1 second',reason FROM draw_revision
        WHERE code='2026142' AND version=2 $s$, '23514', 'revision timestamp regression');
    UPDATE issue SET active_version=2 WHERE code='2026142';
    PERFORM pg_temp.expect((SELECT p.blue=8 AND r.blue=9 AND p.reds=ARRAY[1,5,8,15,23,30]
        FROM pick p JOIN issue i USING(code) JOIN draw_revision r ON (r.code,r.version)=(i.code,i.active_version)), 'correction leaves pick intact');
    SELECT count(*) INTO hits FROM pick p JOIN issue i USING(code)
      JOIN draw_revision r ON (r.code,r.version)=(i.code,i.active_version)
      CROSS JOIN LATERAL unnest(p.reds) n WHERE n=ANY(r.reds) AND p.blue<>r.blue;
    PERFORM pg_temp.expect(hits=3, 'three red hits with different blue');
    -- Version 1 is no longer referenced. Its immutability cannot rely on the active FK.
    PERFORM pg_temp.reject_stmt($s$ UPDATE draw_revision SET blue=10 WHERE version=1 $s$, '23514', 'old result immutable');
    PERFORM pg_temp.reject_stmt($s$ DELETE FROM draw_revision WHERE version=1 $s$, '23514', 'old result retained');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET active_version=1 WHERE code='2026142' $s$, '23514', 'no rollback of active result');
    UPDATE issue SET result_state='review',review_reason='conflict' WHERE code='2026142';
    PERFORM pg_temp.expect((SELECT active_version=2 FROM issue WHERE code='2026142'), 'review retains latest result pointer');
    PERFORM pg_temp.reject_stmt($s$ UPDATE issue SET result_state='verified' WHERE code='2026142' $s$,
        '23514', 'review reason only during review');

    -- Importing historical results does not require inventing a missing cutoff,
    -- a digest or a reason. The timestamp is still on the draw day in Beijing.
    UPDATE issue SET sealed_at='2029-12-29 00:00:00+08' WHERE code='2026139';
    INSERT INTO draw_revision VALUES ('2026139',1,ARRAY[1,3,5,15,21,22],6,'fixture',NULL,'2029-12-28 16:00:00+00',NULL);
    UPDATE issue SET active_version=1,result_state='verified' WHERE code='2026139';
    PERFORM pg_temp.expect((SELECT schedule_state='pending' AND cutoff_at IS NULL AND NOT can_confirm(i,t)
        FROM issue i WHERE code='2026139'), 'historical result without schedule');

    INSERT INTO analysis(user_id,target,range_start,range_end,view_mode,updated_at)
    VALUES (u,'2026142','2026139','2026142','lines',t), (u,'2026143','2026139','2026143','lines',t);
    INSERT INTO mark(user_id,target,id,kind,a_issue,a_color,a_num)
    VALUES (u,'2026142',item,'circle','2026139','red',8),
           (u,'2026143',other_user,'circle','2026139','red',8);
    PERFORM pg_temp.reject_stmt($s$ UPDATE mark SET kind='line' $s$, '23514', 'missing endpoint');
    PERFORM pg_temp.reject_stmt($s$ UPDATE mark SET a_color='blue',a_num=17 $s$, '23514', 'invalid blue endpoint');
    PERFORM pg_temp.reject_stmt(format('UPDATE mark SET user_id=%L',other_user), '23503', 'mark requires own analysis');
    UPDATE mark SET kind='line',b_issue='2026142',b_color='red',b_num=16 WHERE target='2026142';
    INSERT INTO import_receipt VALUES (u,item,'pick',item,mac,item,t);
    DELETE FROM pick WHERE user_id=u AND code='2026142';
    UPDATE sheet SET history_deleted_at=t WHERE user_id=u AND code='2026142';
    PERFORM pg_temp.expect((SELECT count(*)=2 FROM mark), 'delete picks keeps marks');
    PERFORM pg_temp.reject_stmt($s$ INSERT INTO import_receipt SELECT * FROM import_receipt $s$, '23505', 'deleted import stays deduplicated');
    DELETE FROM analysis WHERE user_id=u AND target='2026142';
    PERFORM pg_temp.expect((SELECT count(*)=1 AND min(target)='2026143' FROM mark), 'only targeted marks cascade');
    PERFORM pg_temp.expect((SELECT count(*)=1 FROM favorite) AND (SELECT count(*)=1 FROM draft), 'favorite and draft unaffected');
END $cases$;
SELECT count(*) AS passed_checks FROM checks;
