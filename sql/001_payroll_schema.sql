-- Keeps Payroll data in an isolated schema in the Supabase Postgres database.
-- Do not add this schema to Supabase Data API's exposed schemas.
CREATE SCHEMA IF NOT EXISTS payroll AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA payroll FROM PUBLIC;
