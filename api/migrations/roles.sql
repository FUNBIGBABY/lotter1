-- Run once as the role administrator on a dedicated cluster. Never reuse
-- existing roles implicitly. No login or password is provisioned here.
BEGIN;
CREATE ROLE shicai_owner NOLOGIN;
CREATE ROLE shicai_reader NOLOGIN;
CREATE ROLE shicai_sync NOLOGIN;
CREATE ROLE shicai_auth NOLOGIN;
CREATE ROLE shicai_app NOLOGIN;
COMMIT;
