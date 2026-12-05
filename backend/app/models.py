from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import Boolean, Date, DateTime, ForeignKey, Numeric, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from .database import Base


class Employee(Base):
    __tablename__ = "employees"

    id: Mapped[int] = mapped_column(primary_key=True)
    file_number: Mapped[str] = mapped_column(
        String(50),
        unique=True,
        index=True,
    )
    full_name: Mapped[str] = mapped_column(String(150), index=True)
    role: Mapped[str | None] = mapped_column(String(100), nullable=True)
    pay_type: Mapped[str] = mapped_column(
        String(50),
        default="independent_contractor",
    )
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    default_rate: Mapped[Decimal | None] = mapped_column(
        Numeric(10, 2),
        nullable=True,
    )
    earnings_code: Mapped[str | None] = mapped_column(
        String(20),
        nullable=True,
    )
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)


class PayPeriod(Base):
    __tablename__ = "pay_periods"

    id: Mapped[int] = mapped_column(primary_key=True)
    start_date: Mapped[date] = mapped_column(Date)
    end_date: Mapped[date] = mapped_column(Date)
    payroll_name: Mapped[str] = mapped_column(String(100))
    status: Mapped[str] = mapped_column(String(30), default="draft")
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
    )
    approved_at: Mapped[datetime | None] = mapped_column(
        DateTime,
        nullable=True,
    )


class PayrollSettings(Base):
    __tablename__ = "payroll_settings"

    id: Mapped[int] = mapped_column(primary_key=True, default=1)
    company_code: Mapped[str] = mapped_column(
        String(50),
        default="WN8",
    )
    batch_id: Mapped[str] = mapped_column(String(50), default="PRGPO")
    flsa_workweek: Mapped[int] = mapped_column(default=1)


class EarningsCode(Base):
    __tablename__ = "earnings_codes"

    code: Mapped[str] = mapped_column(String(20), primary_key=True)
    description: Mapped[str] = mapped_column(String(150))
    allowed_pay_methods: Mapped[str] = mapped_column(String(250))
    active: Mapped[bool] = mapped_column(Boolean, default=True)


class CompensationRule(Base):
    __tablename__ = "compensation_rules"

    id: Mapped[int] = mapped_column(primary_key=True)
    employee_id: Mapped[int] = mapped_column(
        ForeignKey("employees.id"),
        index=True,
    )
    work_area: Mapped[str] = mapped_column(String(100))
    activity: Mapped[str] = mapped_column(String(100))
    class_type: Mapped[str | None] = mapped_column(String(100), nullable=True)
    duration_minutes: Mapped[int | None] = mapped_column(nullable=True)
    pay_method: Mapped[str] = mapped_column(String(30))
    rate: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    percentage: Mapped[Decimal | None] = mapped_column(
        Numeric(7, 4),
        nullable=True,
    )
    earnings_code: Mapped[str] = mapped_column(String(20))
    effective_from: Mapped[date] = mapped_column(Date)
    effective_to: Mapped[date | None] = mapped_column(Date, nullable=True)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    exception_reason: Mapped[str | None] = mapped_column(
        Text,
        nullable=True,
    )


class GroupSalesEvent(Base):
    __tablename__ = "group_sales_events"

    id: Mapped[int] = mapped_column(primary_key=True)
    pay_period_id: Mapped[int] = mapped_column(ForeignKey("pay_periods.id"), index=True)
    event_date: Mapped[date] = mapped_column(Date)
    group_name: Mapped[str] = mapped_column(String(150))
    class_name: Mapped[str] = mapped_column(String(150))
    service_charge_total: Mapped[Decimal] = mapped_column(Numeric(12, 2))
    pool_percentage: Mapped[Decimal] = mapped_column(Numeric(7, 4), default=25)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    generated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class GroupSalesParticipant(Base):
    __tablename__ = "group_sales_participants"

    id: Mapped[int] = mapped_column(primary_key=True)
    event_id: Mapped[int] = mapped_column(ForeignKey("group_sales_events.id"), index=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), index=True)
    participant_role: Mapped[str] = mapped_column(String(100))
    hours: Mapped[Decimal] = mapped_column(Numeric(8, 2))

class PayrollEntry(Base):
    __tablename__ = "payroll_entries"

    id: Mapped[int] = mapped_column(primary_key=True)
    pay_period_id: Mapped[int] = mapped_column(
        ForeignKey("pay_periods.id"),
        index=True,
    )
    employee_id: Mapped[int] = mapped_column(
        ForeignKey("employees.id"),
        index=True,
    )
    compensation_rule_id: Mapped[int | None] = mapped_column(
        ForeignKey("compensation_rules.id"),
        nullable=True,
        index=True,
    )
    entry_date: Mapped[date] = mapped_column(Date)
    category: Mapped[str] = mapped_column(String(50))
    description: Mapped[str | None] = mapped_column(
        String(200),
        nullable=True,
    )
    quantity: Mapped[Decimal] = mapped_column(Numeric(10, 2))
    rate: Mapped[Decimal] = mapped_column(Numeric(10, 2))
    amount: Mapped[Decimal] = mapped_column(Numeric(12, 2))
    earnings_code: Mapped[str | None] = mapped_column(
        String(20),
        nullable=True,
    )
    source: Mapped[str] = mapped_column(String(30), default="manual")
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    work_area: Mapped[str | None] = mapped_column(String(100), nullable=True)
    activity: Mapped[str | None] = mapped_column(String(100), nullable=True)
    class_type: Mapped[str | None] = mapped_column(String(100), nullable=True)
    duration_minutes: Mapped[int | None] = mapped_column(nullable=True)
    pay_method: Mapped[str | None] = mapped_column(String(30), nullable=True)
    base_amount: Mapped[Decimal | None] = mapped_column(
        Numeric(12, 2),
        nullable=True,
    )
    percentage: Mapped[Decimal | None] = mapped_column(
        Numeric(7, 4),
        nullable=True,
    )


class PayrollEntryRevision(Base):
    __tablename__ = "payroll_entry_revisions"

    id: Mapped[int] = mapped_column(primary_key=True)
    payroll_entry_id: Mapped[int] = mapped_column(index=True)
    changed_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    previous_amount: Mapped[Decimal] = mapped_column(Numeric(12, 2))
    previous_quantity: Mapped[Decimal] = mapped_column(Numeric(10, 2))
    previous_rate: Mapped[Decimal | None] = mapped_column(Numeric(10, 2), nullable=True)
    previous_rule_id: Mapped[int | None] = mapped_column(nullable=True)
    previous_base_amount: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    previous_percentage: Mapped[Decimal | None] = mapped_column(Numeric(7, 4), nullable=True)


class OperaReportImport(Base):
    __tablename__ = "opera_report_imports"

    id: Mapped[int] = mapped_column(primary_key=True)
    pay_period_id: Mapped[int] = mapped_column(ForeignKey("pay_periods.id"), index=True)
    filename: Mapped[str] = mapped_column(String(255))
    file_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    imported_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class OperaTransaction(Base):
    __tablename__ = "opera_transactions"
    __table_args__ = (UniqueConstraint("fingerprint", name="uq_opera_transaction_fingerprint"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    import_id: Mapped[int] = mapped_column(ForeignKey("opera_report_imports.id"), index=True)
    pay_period_id: Mapped[int] = mapped_column(ForeignKey("pay_periods.id"), index=True)
    fingerprint: Mapped[str] = mapped_column(String(64), index=True)
    transaction_date: Mapped[date] = mapped_column(Date, index=True)
    transaction_time: Mapped[str] = mapped_column(String(20))
    room_number: Mapped[str | None] = mapped_column(String(30), nullable=True)
    guest_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    opera_code: Mapped[str] = mapped_column(String(30), index=True)
    opera_description: Mapped[str] = mapped_column(String(200))
    reference_name: Mapped[str | None] = mapped_column(String(300), nullable=True)
    detail_description: Mapped[str | None] = mapped_column(String(500), nullable=True)
    debit: Mapped[Decimal] = mapped_column(Numeric(12, 2), default=0)
    credit: Mapped[Decimal] = mapped_column(Numeric(12, 2), default=0)
    amount: Mapped[Decimal] = mapped_column(Numeric(12, 2))
    cash_id: Mapped[str | None] = mapped_column(String(100), nullable=True)
    status: Mapped[str] = mapped_column(String(30), default="pending", index=True)
    employee_id: Mapped[int | None] = mapped_column(ForeignKey("employees.id"), nullable=True)
    earnings_code: Mapped[str | None] = mapped_column(String(20), nullable=True)
    compensation_rule_id: Mapped[int | None] = mapped_column(ForeignKey("compensation_rules.id"), nullable=True)
    destination: Mapped[str | None] = mapped_column(String(30), nullable=True)
    payroll_entry_id: Mapped[int | None] = mapped_column(ForeignKey("payroll_entries.id"), nullable=True)
    group_sales_event_id: Mapped[int | None] = mapped_column(ForeignKey("group_sales_events.id"), nullable=True)
    processed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
