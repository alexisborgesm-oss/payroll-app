from pathlib import Path
import os

from sqlalchemy import create_engine, event
from sqlalchemy.engine import make_url
from sqlalchemy.orm import DeclarativeBase, sessionmaker


PAYROLL_SCHEMA = "payroll"
configured_database_url = os.environ.get("DATABASE_URL", "").strip()

if configured_database_url:
    database_url = make_url(configured_database_url)
    if database_url.get_backend_name() == "postgresql" and database_url.get_driver_name() != "psycopg":
        database_url = database_url.set(drivername="postgresql+psycopg")
    if database_url.get_backend_name() == "postgresql":
        engine = create_engine(
            database_url,
            pool_pre_ping=True,
        )

        @event.listens_for(engine, "connect")
        def prepare_payroll_schema(dbapi_connection, _connection_record):
            # Persist the path on the PostgreSQL session. Running SET inside
            # psycopg's default transaction can be undone when SQLAlchemy rolls
            # that transaction back while returning the connection to its pool.
            previous_autocommit = dbapi_connection.autocommit
            dbapi_connection.autocommit = True
            cursor = dbapi_connection.cursor()
            try:
                cursor.execute("SELECT 1 FROM pg_namespace WHERE nspname = %s", ("payroll",))
                if cursor.fetchone() is None:
                    raise RuntimeError("Payroll schema is missing. Run sql/001_payroll_schema.sql in Supabase first.")
                cursor.execute("SET SESSION search_path TO payroll, public")
            finally:
                cursor.close()
                dbapi_connection.autocommit = previous_autocommit
    else:
        engine = create_engine(database_url, pool_pre_ping=True)
else:
    DATABASE_PATH = Path(
        os.environ.get(
            "PAYROLL_DATABASE_PATH",
            str(Path(__file__).resolve().parents[1] / "payroll.db"),
        )
    ).expanduser()
    DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True)
    database_url = f"sqlite:///{DATABASE_PATH.as_posix()}"
    engine = create_engine(
        database_url,
        connect_args={"check_same_thread": False},
    )

SessionLocal = sessionmaker(
    bind=engine,
    autoflush=False,
    autocommit=False,
)


class Base(DeclarativeBase):
    pass


def get_db():
    database = SessionLocal()
    try:
        yield database
    finally:
        database.close()



