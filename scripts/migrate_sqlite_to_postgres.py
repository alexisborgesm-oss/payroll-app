from __future__ import annotations

import getpass
import os
from pathlib import Path
import sys

from sqlalchemy import Boolean, Integer, MetaData, create_engine, func, inspect, select, text
from sqlalchemy.engine import Engine


ROOT = Path(__file__).resolve().parents[1]
SOURCE_DB = ROOT / "backend" / "payroll.db"

if not os.environ.get("DATABASE_URL"):
    os.environ["DATABASE_URL"] = getpass.getpass(
        "Paste the Supabase PostgreSQL connection URL (input hidden): "
    ).strip()

sys.path.insert(0, str(ROOT))

from backend.app import models  # noqa: E402
from backend.app.database import Base, engine as target_engine  # noqa: E402


def source_engine_for(path: Path) -> Engine:
    if not path.is_file():
        raise FileNotFoundError(f"SQLite source database not found: {path}")
    return create_engine(f"sqlite:///{path.resolve().as_posix()}")


def ensure_empty_target(engine: Engine, tables) -> None:
    inspector = inspect(engine)
    existing = set(inspector.get_table_names(schema="payroll"))
    unexpected = existing.difference(table.name for table in tables)
    if unexpected:
        raise RuntimeError(
            "The target payroll schema contains tables unknown to this version: "
            + ", ".join(sorted(unexpected))
        )

    for table in tables:
        if table.name not in existing:
            continue
        with engine.connect() as connection:
            count = connection.execute(
                select(func.count()).select_from(table)
            ).scalar_one()
        if count:
            raise RuntimeError(
                f"Target table payroll.{table.name} is not empty; migration stopped "
                "to avoid overwriting or duplicating data."
            )


def copy_rows(source, target, source_table, target_table, batch_size: int = 500) -> int:
    target_columns = {column.name: column for column in target_table.columns}
    source_columns = {column.name for column in source_table.columns}
    missing_required = [
        column.name
        for column in target_table.columns
        if column.name not in source_columns
        and not column.nullable
        and column.default is None
        and column.server_default is None
        and not column.primary_key
    ]
    if missing_required:
        raise RuntimeError(
            f"Source table {source_table.name} lacks required columns: "
            + ", ".join(missing_required)
        )

    copied = 0
    result = source.execute(select(source_table))
    while rows := result.fetchmany(batch_size):
        records = []
        for row in rows:
            record = {name: row._mapping[name] for name in source_columns if name in target_columns}
            for name, value in tuple(record.items()):
                if value is not None and isinstance(target_columns[name].type, Boolean):
                    record[name] = bool(value)
            records.append(record)
        if records:
            target.execute(target_table.insert(), records)
            copied += len(records)
    return copied


def reset_postgres_sequences(connection, tables) -> None:
    for table in tables:
        primary_keys = list(table.primary_key.columns)
        if len(primary_keys) != 1:
            continue
        primary_key = primary_keys[0]
        if not isinstance(primary_key.type, Integer) or primary_key.autoincrement is False:
            continue

        max_id = connection.execute(select(func.max(primary_key))).scalar_one()
        if max_id is None:
            continue
        sequence_name = connection.execute(
            text("SELECT pg_get_serial_sequence(:table_name, :column_name)"),
            {"table_name": f"payroll.{table.name}", "column_name": primary_key.name},
        ).scalar_one_or_none()
        if sequence_name:
            connection.execute(
                text("SELECT setval(CAST(:sequence_name AS regclass), :last_id, true)"),
                {"sequence_name": sequence_name, "last_id": max_id},
            )


def migrate(path: Path) -> None:
    if target_engine.dialect.name != "postgresql":
        raise RuntimeError(
            "DATABASE_URL must point to the Supabase PostgreSQL database."
        )

    tables = Base.metadata.sorted_tables
    Base.metadata.create_all(bind=target_engine)
    ensure_empty_target(target_engine, tables)

    source_db = source_engine_for(path)
    source_metadata = MetaData()
    source_metadata.reflect(bind=source_db)

    copied_counts = {}
    with source_db.connect() as source_connection, target_engine.begin() as target_connection:
        for target_table in tables:
            source_table = source_metadata.tables.get(target_table.name)
            if source_table is None:
                copied_counts[target_table.name] = 0
                continue
            copied_counts[target_table.name] = copy_rows(
                source_connection,
                target_connection,
                source_table,
                target_table,
            )
        reset_postgres_sequences(target_connection, tables)

    print("SQLite to Supabase Payroll migration completed.")
    for table_name, count in copied_counts.items():
        print(f"  {table_name}: {count} rows")
    print("The SQLite source was opened read-only and left unchanged.")


if __name__ == "__main__":
    source_path = Path(sys.argv[1]).expanduser() if len(sys.argv) > 1 else SOURCE_DB
    migrate(source_path)


