-- One database and one login per service. A service's credentials cannot open any
-- other service's database: CONNECT is revoked from PUBLIC and granted to the owner only.
-- Passwords here are local-demo values, not secrets.
DO $$
DECLARE
  svc text;
BEGIN
  FOREACH svc IN ARRAY ARRAY['registration','payments','examops','admitcards','scanning','scoring','notifications','publicquery']
  LOOP
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', svc, svc || '_pw');
  END LOOP;
END $$;

CREATE DATABASE registration OWNER registration;
CREATE DATABASE payments OWNER payments;
CREATE DATABASE examops OWNER examops;
CREATE DATABASE admitcards OWNER admitcards;
CREATE DATABASE scanning OWNER scanning;
CREATE DATABASE scoring OWNER scoring;
CREATE DATABASE notifications OWNER notifications;
CREATE DATABASE publicquery OWNER publicquery;

REVOKE CONNECT ON DATABASE registration, payments, examops, admitcards, scanning, scoring, notifications, publicquery FROM PUBLIC;
GRANT CONNECT ON DATABASE registration TO registration;
GRANT CONNECT ON DATABASE payments TO payments;
GRANT CONNECT ON DATABASE examops TO examops;
GRANT CONNECT ON DATABASE admitcards TO admitcards;
GRANT CONNECT ON DATABASE scanning TO scanning;
GRANT CONNECT ON DATABASE scoring TO scoring;
GRANT CONNECT ON DATABASE notifications TO notifications;
GRANT CONNECT ON DATABASE publicquery TO publicquery;

-- Scratch database for the platform library's own tests.
CREATE ROLE platformtest LOGIN PASSWORD 'platformtest_pw';
CREATE DATABASE platformtest OWNER platformtest;
