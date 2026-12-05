# Free deployment: Payroll + Class Settings

This setup keeps the two modules' records separate. Class Settings continues using its existing `public` tables. Payroll stores its own tables in the `payroll` PostgreSQL schema. The Payroll API checks the current Supabase session and requires the `super_admin` role before allowing access.

## Limitations of the free setup

- Render Free sleeps after 15 minutes without traffic; the next request can take about a minute to wake it.
- Render Free storage is temporary, so the Payroll database must live in Supabase PostgreSQL.
- Supabase Free has database and inactivity limits; check its current plan page before relying on it for important operations.
- Vercel Hobby is described for personal, non-commercial use. Use it only if your intended use fits Vercel's terms.
- This is suitable for development or light internal use, not a high-availability payroll service.

## 1. Keep a backup of the current SQLite database

The source file is `backend/payroll.db`. Make a separate copy before migration. Never add the database or its backup to GitHub; `.gitignore` excludes them.

## 2. Create the isolated Supabase schema

Use the Supabase SQL Editor and run `sql/001_payroll_schema.sql`. This creates only the `payroll` schema; it does not alter Class Settings tables. Leave `payroll` out of the Supabase Data API exposed-schema list. The Payroll API connects directly to PostgreSQL and selects this schema as its search path.

## 3. Copy existing Payroll records into PostgreSQL

From the PayrollApp folder, update local Python packages, then run the migration script:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe scripts\migrate_sqlite_to_postgres.py
```

The script asks for the PostgreSQL connection URL with hidden input. Copy it from the Supabase Dashboard's Connect panel. It only copies into empty Payroll tables, preserves record IDs and foreign-key order, and stops if it detects destination data. It never edits the SQLite source. Run it once, then keep a fresh backup of the local SQLite file.

## 4. Deploy the API on Render Free

Push the PayrollApp source to the private GitHub repository, then create a Render **Web Service** for that repository:

- Build command: `pip install -r requirements.txt`
- Start command: `uvicorn backend.app.main:app --host 0.0.0.0 --port $PORT`
- Instance: Free

Add these environment variables in Render. `DATABASE_URL` is the Supabase PostgreSQL URL; do not put it in Vercel or GitHub.

```text
DATABASE_URL=<Supabase PostgreSQL connection URL>
SUPABASE_URL=https://YOUR_PROJECT.supabase.co
SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
CLASS_SETUP_ALLOWED_ORIGINS=https://class-settings-1.vercel.app
```

Render's free service can sleep. The Postgres data stays in Supabase, so waking/redeploying Render does not erase payroll rows.

## 5. Point Vercel at the Render API

In Vercel → Class Settings project → Settings → Environment Variables, set `VITE_PAYROLL_APP_URL` for Production to:

```text
https://YOUR-RENDER-SERVICE.onrender.com/app/
```

Redeploy Class Settings from its own project folder:

```powershell
Set-Location "C:\Users\alexis.borges.CIVANA\Documents\ChatGPT\Sistema de clases\class-settings_11142026"
npm run build
npx vercel@latest deploy --prod
```

Then sign in to the production app as the real `super_admin`, open More → Payroll, and verify the module wakes and loads its data.
