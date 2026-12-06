from collections import Counter
from datetime import datetime
from decimal import Decimal
from difflib import SequenceMatcher
from io import BytesIO, StringIO
from pathlib import Path
import csv
import hashlib
import json
import logging
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import func, inspect, select, text
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from pypdf import PdfReader
from starlette.concurrency import run_in_threadpool

from . import models, schemas
from .database import Base, engine, get_db


Base.metadata.create_all(bind=engine)


def ensure_payroll_entry_calculation_columns():
    columns = {
        column["name"]
        for column in inspect(engine).get_columns("payroll_entries")
    }
    additions = {
        "compensation_rule_id": "INTEGER",
        "work_area": "VARCHAR(100)",
        "activity": "VARCHAR(100)",
        "class_type": "VARCHAR(100)",
        "duration_minutes": "INTEGER",
        "pay_method": "VARCHAR(30)",
        "base_amount": "NUMERIC(12, 2)",
        "percentage": "NUMERIC(7, 4)",
    }

    with engine.begin() as connection:
        for column_name, column_type in additions.items():
            if column_name not in columns:
                connection.execute(
                    text(
                        f"ALTER TABLE payroll_entries "
                        f"ADD COLUMN {column_name} {column_type}"
                    )
                )


ensure_payroll_entry_calculation_columns()


def ensure_compensation_rule_columns_and_employee_types():
    rule_columns = {
        column["name"]
        for column in inspect(engine).get_columns("compensation_rules")
    }
    with engine.begin() as connection:
        if "exception_reason" not in rule_columns:
            connection.execute(
                text(
                    "ALTER TABLE compensation_rules "
                    "ADD COLUMN exception_reason TEXT"
                )
            )
        connection.execute(
            text(
                "UPDATE employees SET pay_type = 'independent_contractor' "
                "WHERE pay_type = 'per_class'"
            )
        )


ensure_compensation_rule_columns_and_employee_types()


def ensure_payroll_settings_columns():
    columns = {
        column["name"]
        for column in inspect(engine).get_columns("payroll_settings")
    }
    with engine.begin() as connection:
        if "flsa_workweek" not in columns:
            connection.execute(
                text(
                    "ALTER TABLE payroll_settings "
                    "ADD COLUMN flsa_workweek INTEGER NOT NULL DEFAULT 1"
                )
            )
        connection.execute(
            text(
                "UPDATE payroll_settings "
                "SET company_code = 'WN8', batch_id = 'PRGPO' "
                "WHERE company_code = 'EPIWN844' AND batch_id = '844'"
            )
        )


ensure_payroll_settings_columns()


def seed_earnings_codes():
    defaults = [
        ("P04", "Per Class Rate", "per_class,fixed_amount"),
        ("P05", "Private Program Class", "per_class,fixed_amount"),
        ("P06", "Private Commission", "percentage,fixed_amount"),
        ("P07", "Private Program Gratuity", "fixed_amount"),
        ("P09", "PA Service Charge", "shared_commission,fixed_amount"),
    ]
    with engine.begin() as connection:
        insert_for_dialect = (
            postgres_insert if engine.dialect.name == "postgresql" else sqlite_insert
        )
        earnings_codes = models.EarningsCode.__table__
        for code, description, methods in defaults:
            statement = insert_for_dialect(earnings_codes).values(
                code=code,
                description=description,
                allowed_pay_methods=methods,
                active=True,
            )
            statement = statement.on_conflict_do_nothing(
                index_elements=[earnings_codes.c.code]
            )
            connection.execute(statement)


seed_earnings_codes()

app = FastAPI(
    title="Payroll API",
    version="0.1.0",
)


@app.get("/")
def read_root():
    return {
        "application": "Payroll API",
        "status": "running",
    }


def get_or_create_payroll_settings(database: Session):
    payroll_settings = database.get(models.PayrollSettings, 1)

    if payroll_settings is None:
        payroll_settings = models.PayrollSettings(id=1)
        database.add(payroll_settings)
        database.commit()
        database.refresh(payroll_settings)

    return payroll_settings


@app.get(
    "/settings",
    response_model=schemas.PayrollSettingsRead,
)
def get_payroll_settings(database: Session = Depends(get_db)):
    return get_or_create_payroll_settings(database)


@app.put(
    "/settings",
    response_model=schemas.PayrollSettingsRead,
)
def update_payroll_settings(
    changes: schemas.PayrollSettingsUpdate,
    database: Session = Depends(get_db),
):
    payroll_settings = get_or_create_payroll_settings(database)
    payroll_settings.company_code = changes.company_code.strip()
    payroll_settings.batch_id = changes.batch_id.strip()
    payroll_settings.flsa_workweek = changes.flsa_workweek
    database.commit()
    database.refresh(payroll_settings)
    return payroll_settings


@app.get(
    "/earnings-codes",
    response_model=list[schemas.EarningsCodeRead],
)
def list_earnings_codes(database: Session = Depends(get_db)):
    statement = select(models.EarningsCode).order_by(models.EarningsCode.code)
    return database.scalars(statement).all()


def validate_earnings_code(
    code: str | None,
    database: Session,
    pay_method: str | None = None,
):
    if not code:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Earnings Code is required.",
        )
    earnings_code = database.get(models.EarningsCode, code.strip().upper())
    if earnings_code is None or not earnings_code.active:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Earnings Code {code} is not active or does not exist.",
        )
    allowed_methods = set(earnings_code.allowed_pay_methods.split(","))
    if pay_method and pay_method not in allowed_methods:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                f"Earnings Code {earnings_code.code} is not allowed for "
                f"the {pay_method} pay method."
            ),
        )
    return earnings_code.code


def validate_employee_earnings_eligibility(
    employee: models.Employee,
    earnings_code: str,
    exception_reason: str | None,
):
    role = (employee.role or "").strip().lower()
    unusual = False

    if employee.pay_type == "salary" and earnings_code in {"P04", "P05"}:
        unusual = True
    elif employee.pay_type == "hourly" and earnings_code in {"P04", "P05", "P06"}:
        unusual = True

    if "program attendant" in role or role in {"pa", "p.a."}:
        unusual = earnings_code != "P09"

    if unusual and not (exception_reason or "").strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                f"{earnings_code} is unusual for this employee classification "
                "or role. Add an exception reason to continue."
            ),
        )


def is_program_attendant(employee: models.Employee) -> bool:
    role = (employee.role or "").strip().lower()
    return "program attendant" in role or role in {"pa", "p.a."}


def validate_program_attendant_rule(
    employee: models.Employee,
    earnings_code: str,
    pay_method: str,
):
    if not is_program_attendant(employee):
        return
    if pay_method == "hourly":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "A Program Attendant's base hourly rate is processed by HR and "
                "should not be configured as a rule in PayrollApp."
            ),
        )


def validate_supported_compensation_rule(
    pay_method: str,
    earnings_code: str,
):
    if pay_method not in {"per_class", "percentage", "fixed_amount"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "PayrollApp only accepts per-class, percentage, or fixed "
                "amount compensation rules. Base salary and hourly wages "
                "are processed by HR."
            ),
        )
    if earnings_code.strip().upper() in {"P07", "P09"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "P07 must be entered as the actual gratuity amount and P09 "
                "must be generated from Group Sales; neither uses a rule."
            ),
        )
@app.post(
    "/employees",
    response_model=schemas.EmployeeRead,
    status_code=status.HTTP_201_CREATED,
)
def create_employee(
    employee: schemas.EmployeeCreate,
    database: Session = Depends(get_db),
):
    employee_data = employee.model_dump()
    if employee.earnings_code:
        employee_data["earnings_code"] = validate_earnings_code(
            employee.earnings_code,
            database,
        )
    database_employee = models.Employee(**employee_data)
    database.add(database_employee)

    try:
        database.commit()
    except IntegrityError:
        database.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An employee with this file number already exists.",
        )

    database.refresh(database_employee)
    return database_employee


@app.get(
    "/employees",
    response_model=list[schemas.EmployeeRead],
)
def list_employees(database: Session = Depends(get_db)):
    statement = select(models.Employee).order_by(models.Employee.full_name)
    return database.scalars(statement).all()


def compensation_rules_overlap(
    existing: models.CompensationRule,
    candidate: schemas.CompensationRuleCreate,
) -> bool:
    existing_end = existing.effective_to or datetime.max.date()
    candidate_end = candidate.effective_to or datetime.max.date()
    return (
        existing.effective_from <= candidate_end
        and candidate.effective_from <= existing_end
    )


def validate_compensation_rule_conflicts(
    candidate: schemas.CompensationRuleCreate,
    database: Session,
    exclude_rule_id: int | None = None,
):
    if not candidate.active:
        return

    statement = select(models.CompensationRule).where(
        models.CompensationRule.employee_id == candidate.employee_id,
        models.CompensationRule.work_area == candidate.work_area,
        models.CompensationRule.activity == candidate.activity,
        models.CompensationRule.pay_method == candidate.pay_method,
        models.CompensationRule.active.is_(True),
    )

    possible_conflicts = database.scalars(statement).all()
    conflicts = [
        rule
        for rule in possible_conflicts
        if rule.id != exclude_rule_id
        and rule.class_type == candidate.class_type
        and rule.duration_minutes == candidate.duration_minutes
        and compensation_rules_overlap(rule, candidate)
    ]

    if conflicts:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "An active compensation rule already exists for this "
                "employee, area, activity, class type, duration, pay method, "
                "and effective date range."
            ),
        )


@app.get(
    "/compensation-rules",
    response_model=list[schemas.CompensationRuleRead],
)
def list_compensation_rules(database: Session = Depends(get_db)):
    statement = select(models.CompensationRule).order_by(
        models.CompensationRule.employee_id,
        models.CompensationRule.work_area,
        models.CompensationRule.activity,
        models.CompensationRule.effective_from.desc(),
    )
    return database.scalars(statement).all()


@app.post(
    "/compensation-rules",
    response_model=schemas.CompensationRuleRead,
    status_code=status.HTTP_201_CREATED,
)
def create_compensation_rule(
    rule: schemas.CompensationRuleCreate,
    database: Session = Depends(get_db),
):
    employee = database.get(models.Employee, rule.employee_id)
    if employee is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Employee not found.",
        )

    validate_supported_compensation_rule(rule.pay_method, rule.earnings_code)
    validated_code = validate_earnings_code(
        rule.earnings_code,
        database,
        rule.pay_method,
    )
    validate_program_attendant_rule(employee, validated_code, rule.pay_method)
    validate_employee_earnings_eligibility(
        employee,
        validated_code,
        rule.exception_reason,
    )
    validate_compensation_rule_conflicts(rule, database)
    rule_data = rule.model_dump()
    rule_data["earnings_code"] = validated_code
    database_rule = models.CompensationRule(**rule_data)
    database.add(database_rule)
    database.commit()
    database.refresh(database_rule)
    return database_rule


def prepare_compensation_rule_batch(payload, database):
    employee_ids = list(dict.fromkeys(
        [payload.rule.employee_id, *payload.additional_employee_ids]
    ))
    candidates = []
    results = []
    for employee_id in employee_ids:
        employee = database.get(models.Employee, employee_id)
        candidate = payload.rule.model_copy(update={"employee_id": employee_id})
        try:
            if employee is None or not employee.active:
                raise HTTPException(422, "The employee does not exist or is inactive.")
            validate_supported_compensation_rule(candidate.pay_method, candidate.earnings_code)
            code = validate_earnings_code(candidate.earnings_code, database, candidate.pay_method)
            candidate.earnings_code = code
            validate_program_attendant_rule(employee, code, candidate.pay_method)
            validate_employee_earnings_eligibility(employee, code, candidate.exception_reason)
            validate_compensation_rule_conflicts(candidate, database)
            candidates.append(candidate)
            results.append({"employee_id": employee_id, "employee_name": employee.full_name,
                            "valid": True, "message": "Ready to create"})
        except HTTPException as error:
            message = error.detail
            if isinstance(message, str) and "An active compensation rule already exists" in message:
                message = "An equivalent rule already exists with overlapping effective dates. No duplicate will be created."
            elif isinstance(message, str) and "is unusual for this employee classification" in message:
                message = "This combination requires an exception justification for this employee."
            results.append({"employee_id": employee_id,
                            "employee_name": employee.full_name if employee else str(employee_id),
                            "valid": False, "message": message})
    return candidates, results


@app.post("/compensation-rules/batch-preview")
def preview_compensation_rule_batch(
    payload: schemas.CompensationRuleBatch,
    database: Session = Depends(get_db),
):
    _, results = prepare_compensation_rule_batch(payload, database)
    return {"valid": all(row["valid"] for row in results), "rows": results}


@app.post("/compensation-rules/batch", response_model=list[schemas.CompensationRuleRead], status_code=201)
def create_compensation_rule_batch(
    payload: schemas.CompensationRuleBatch,
    database: Session = Depends(get_db),
):
    candidates, results = prepare_compensation_rule_batch(payload, database)
    if not all(row["valid"] for row in results):
        raise HTTPException(409, {"message": "No rules were saved. Review the conflicts.", "rows": results})
    rules = [models.CompensationRule(**candidate.model_dump()) for candidate in candidates]
    try:
        database.add_all(rules)
        database.commit()
    except Exception:
        database.rollback()
        raise
    for rule in rules:
        database.refresh(rule)
    return rules


@app.put(
    "/compensation-rules/{rule_id}",
    response_model=schemas.CompensationRuleRead,
)
def update_compensation_rule(
    rule_id: int,
    changes: schemas.CompensationRuleCreate,
    database: Session = Depends(get_db),
):
    database_rule = database.get(models.CompensationRule, rule_id)
    if database_rule is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Compensation rule not found.",
        )
    if database.get(models.Employee, changes.employee_id) is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Employee not found.",
        )

    validate_supported_compensation_rule(changes.pay_method, changes.earnings_code)
    validated_code = validate_earnings_code(
        changes.earnings_code,
        database,
        changes.pay_method,
    )
    employee = database.get(models.Employee, changes.employee_id)
    validate_program_attendant_rule(
        employee,
        validated_code,
        changes.pay_method,
    )
    validate_employee_earnings_eligibility(
        employee,
        validated_code,
        changes.exception_reason,
    )
    validate_compensation_rule_conflicts(
        changes,
        database,
        exclude_rule_id=rule_id,
    )
    for field, value in changes.model_dump().items():
        setattr(database_rule, field, value)
    database_rule.earnings_code = validated_code
    database.commit()
    database.refresh(database_rule)
    return database_rule


@app.delete(
    "/compensation-rules/{rule_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_compensation_rule(
    rule_id: int,
    database: Session = Depends(get_db),
):
    database_rule = database.get(models.CompensationRule, rule_id)
    if database_rule is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Compensation rule not found.",
        )

    usage_count = database.scalar(
        select(func.count(models.PayrollEntry.id)).where(
            models.PayrollEntry.compensation_rule_id == rule_id
        )
    )
    if usage_count:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "This rule is used by payroll entries and cannot be deleted. "
                "Deactivate it instead."
            ),
        )

    database.delete(database_rule)
    database.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def serialize_group_sales_event(event, database):
    statement = (
        select(models.GroupSalesParticipant, models.Employee)
        .join(models.Employee, models.GroupSalesParticipant.employee_id == models.Employee.id)
        .where(models.GroupSalesParticipant.event_id == event.id)
        .order_by(models.GroupSalesParticipant.id)
    )
    rows = database.execute(statement).all()
    total_hours = sum((row.hours for row, _ in rows), Decimal("0"))
    pool_amount = (
        event.service_charge_total * event.pool_percentage / Decimal("100")
    ).quantize(Decimal("0.01"))
    distribution_rate = (
        pool_amount / total_hours if total_hours else Decimal("0")
    )
    payouts = [
        (participant.hours * distribution_rate).quantize(Decimal("0.01"))
        for participant, _ in rows
    ]
    if payouts:
        payouts[-1] += pool_amount - sum(payouts, Decimal("0"))

    participants = [
        schemas.GroupSalesParticipantRead(
            id=participant.id,
            employee_id=participant.employee_id,
            employee_name=employee.full_name,
            participant_role=participant.participant_role,
            hours=participant.hours,
            payout=payout,
        )
        for (participant, employee), payout in zip(rows, payouts)
    ]
    return schemas.GroupSalesEventRead(
        id=event.id,
        pay_period_id=event.pay_period_id,
        event_date=event.event_date,
        group_name=event.group_name,
        class_name=event.class_name,
        service_charge_total=event.service_charge_total,
        pool_percentage=event.pool_percentage,
        pool_amount=pool_amount,
        total_hours=total_hours,
        distribution_rate=distribution_rate.quantize(Decimal("0.0001")),
        notes=event.notes,
        generated_at=event.generated_at,
        participants=participants,
    )


@app.get("/group-sales-events", response_model=list[schemas.GroupSalesEventRead])
def list_group_sales_events(database: Session = Depends(get_db)):
    events = database.scalars(
        select(models.GroupSalesEvent).order_by(models.GroupSalesEvent.event_date.desc())
    ).all()
    return [serialize_group_sales_event(event, database) for event in events]


@app.post(
    "/group-sales-events",
    response_model=schemas.GroupSalesEventRead,
    status_code=status.HTTP_201_CREATED,
)
def create_group_sales_event(
    payload: schemas.GroupSalesEventCreate,
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, payload.pay_period_id)
    if pay_period is None:
        raise HTTPException(status_code=404, detail="Pay period not found.")
    if pay_period.status != "draft":
        raise HTTPException(status_code=409, detail="Only draft periods accept Group Sales events.")
    if not pay_period.start_date <= payload.event_date <= pay_period.end_date:
        raise HTTPException(status_code=422, detail="Event date must be inside the pay period.")

    for participant in payload.participants:
        if database.get(models.Employee, participant.employee_id) is None:
            raise HTTPException(status_code=404, detail=f"Employee {participant.employee_id} not found.")

    event_data = payload.model_dump(exclude={"participants"})
    event = models.GroupSalesEvent(**event_data)
    database.add(event)
    database.flush()
    database.add_all([
        models.GroupSalesParticipant(event_id=event.id, **item.model_dump())
        for item in payload.participants
    ])
    database.commit()
    database.refresh(event)
    return serialize_group_sales_event(event, database)


@app.post(
    "/group-sales-events/{event_id}/generate-payroll",
    response_model=schemas.GroupSalesEventRead,
)
def generate_group_sales_payroll(
    event_id: int,
    database: Session = Depends(get_db),
):
    event = database.get(models.GroupSalesEvent, event_id)
    if event is None:
        raise HTTPException(status_code=404, detail="Group Sales event not found.")
    if event.generated_at is not None:
        raise HTTPException(status_code=409, detail="Payroll was already generated for this event.")
    pay_period = database.get(models.PayPeriod, event.pay_period_id)
    if pay_period.status != "draft":
        raise HTTPException(status_code=409, detail="The pay period must be Draft.")

    pending_events = database.scalars(
        select(models.GroupSalesEvent).where(
            models.GroupSalesEvent.pay_period_id == event.pay_period_id,
            models.GroupSalesEvent.generated_at.is_(None),
        )
    ).all()
    event_ids = [item.id for item in pending_events]
    participant_rows = database.execute(
        select(models.GroupSalesParticipant, models.Employee)
        .join(models.Employee, models.GroupSalesParticipant.employee_id == models.Employee.id)
        .where(models.GroupSalesParticipant.event_id.in_(event_ids))
        .order_by(models.Employee.full_name)
    ).all()
    hours_by_employee = {}
    names_by_employee = {}
    for participant, employee in participant_rows:
        hours_by_employee[employee.id] = (
            hours_by_employee.get(employee.id, Decimal("0")) + participant.hours
        )
        names_by_employee[employee.id] = employee.full_name

    total_hours = sum(hours_by_employee.values(), Decimal("0"))
    pool_amount = sum(
        (
            item.service_charge_total
            * item.pool_percentage
            / Decimal("100")
        ).quantize(Decimal("0.01"))
        for item in pending_events
    )
    if total_hours <= 0:
        raise HTTPException(status_code=422, detail="Participant hours must be greater than zero.")
    validate_earnings_code("P09", database, "shared_commission")
    distribution_rate = pool_amount / total_hours
    employee_ids = sorted(hours_by_employee, key=lambda item: names_by_employee[item])
    payouts = [
        (hours_by_employee[employee_id] * distribution_rate).quantize(Decimal("0.01"))
        for employee_id in employee_ids
    ]
    payouts[-1] += pool_amount - sum(payouts, Decimal("0"))

    for employee_id, payout in zip(employee_ids, payouts):
        database.add(models.PayrollEntry(
            pay_period_id=event.pay_period_id,
            employee_id=employee_id,
            entry_date=pay_period.end_date,
            category="Service Charge",
            description=f"Group Sales pool — {pay_period.payroll_name}",
            quantity=hours_by_employee[employee_id],
            rate=distribution_rate.quantize(Decimal("0.0001")),
            amount=payout,
            earnings_code="P09",
            source=f"group_sales_pool:{pay_period.id}",
            work_area="Group Sales",
            activity="Service Charge Distribution",
            pay_method="shared_commission",
            base_amount=pool_amount,
        ))
    generated_at = datetime.now()
    for pending_event in pending_events:
        pending_event.generated_at = generated_at
    database.commit()
    database.refresh(event)
    return serialize_group_sales_event(event, database)


@app.patch(
    "/employees/{employee_id}",
    response_model=schemas.EmployeeRead,
)
def update_employee(
    employee_id: int,
    changes: schemas.EmployeeUpdate,
    database: Session = Depends(get_db),
):
    database_employee = database.get(models.Employee, employee_id)

    if database_employee is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Employee not found.",
        )

    update_data = changes.model_dump(exclude_unset=True)

    if update_data.get("earnings_code"):
        update_data["earnings_code"] = validate_earnings_code(
            update_data["earnings_code"],
            database,
        )

    required_fields = {
        "file_number",
        "full_name",
        "pay_type",
        "active",
    }

    invalid_fields = [
        field
        for field in required_fields
        if field in update_data and update_data[field] is None
    ]

    if invalid_fields:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Required employee fields cannot be null.",
        )

    for field, value in update_data.items():
        setattr(database_employee, field, value)

    try:
        database.commit()
    except IntegrityError:
        database.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An employee with this file number already exists.",
        )

    database.refresh(database_employee)
    return database_employee


@app.post(
    "/pay-periods",
    response_model=schemas.PayPeriodRead,
    status_code=status.HTTP_201_CREATED,
)
def create_pay_period(
    pay_period: schemas.PayPeriodCreate,
    database: Session = Depends(get_db),
):
    database_pay_period = models.PayPeriod(**pay_period.model_dump())
    database.add(database_pay_period)
    database.commit()
    database.refresh(database_pay_period)
    return database_pay_period


@app.get(
    "/pay-periods",
    response_model=list[schemas.PayPeriodRead],
)
def list_pay_periods(database: Session = Depends(get_db)):
    statement = select(models.PayPeriod).order_by(
        models.PayPeriod.start_date.desc()
    )
    return database.scalars(statement).all()

@app.patch(
    "/pay-periods/{pay_period_id}",
    response_model=schemas.PayPeriodRead,
)

@app.patch(
    "/pay-periods/{pay_period_id}",
    response_model=schemas.PayPeriodRead,
)
def update_pay_period(
    pay_period_id: int,
    changes: schemas.PayPeriodUpdate,
    database: Session = Depends(get_db),
):
    database_pay_period = database.get(
        models.PayPeriod,
        pay_period_id,
    )

    if database_pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    update_data = changes.model_dump(exclude_unset=True)

    allowed_statuses = {
        "draft",
        "under_review",
        "approved",
        "exported",
        "closed",
    }

    if (
        "status" in update_data
        and update_data["status"] not in allowed_statuses
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "Invalid status. Allowed values are: draft, under_review, "
                "approved, exported, closed."
            ),
        )

    new_start_date = update_data.get(
        "start_date",
        database_pay_period.start_date,
    )

    new_end_date = update_data.get(
        "end_date",
        database_pay_period.end_date,
    )

    if new_end_date < new_start_date:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="End date cannot be before start date.",
        )

    date_change_requested = (
        "start_date" in update_data or "end_date" in update_data
    )

    if date_change_requested:
        entries_statement = select(models.PayrollEntry).where(
            models.PayrollEntry.pay_period_id == pay_period_id
        )

        entries = database.scalars(entries_statement).all()

        entries_outside_new_range = [
            entry
            for entry in entries
            if not new_start_date <= entry.entry_date <= new_end_date
        ]

        if entries_outside_new_range:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "Pay period dates cannot be changed because existing "
                    "payroll entries would fall outside the new date range."
                ),
            )

    blocking_statuses = {
        "approved",
        "exported",
        "closed",
    }

    if (
        "status" in update_data
        and update_data["status"] in blocking_statuses
    ):
        pay_period_warnings = build_pay_period_warnings(
            pay_period=database_pay_period,
            database=database,
        )

        has_blocking_errors = any(
            warning.severity == "error"
            for warning in pay_period_warnings.warnings
        )

        if has_blocking_errors:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "This pay period cannot be approved, exported, or closed "
                    "because it has blocking errors. Review warnings first."
                ),
            )

    for field, value in update_data.items():
        setattr(database_pay_period, field, value)

    if "status" in update_data:
        if database_pay_period.status == "approved":
            database_pay_period.approved_at = datetime.now()
        elif database_pay_period.status == "draft":
            database_pay_period.approved_at = None

    database.commit()
    database.refresh(database_pay_period)

    return database_pay_period


@app.post(
    "/payroll-entries",
    response_model=schemas.PayrollEntryRead,
    status_code=status.HTTP_201_CREATED,
)
def create_payroll_entry(
    entry: schemas.PayrollEntryCreate,
    database: Session = Depends(get_db),
):
    employee = database.get(models.Employee, entry.employee_id)

    if employee is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Employee not found.",
        )

    pay_period = database.get(models.PayPeriod, entry.pay_period_id)

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    if pay_period.status != "draft":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only draft pay periods accept new entries.",
        )

    if not pay_period.start_date <= entry.entry_date <= pay_period.end_date:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Entry date must be inside the pay period.",
        )

    entry_data = entry.model_dump()

    if entry.compensation_rule_id is not None:
        rule = database.get(
            models.CompensationRule,
            entry.compensation_rule_id,
        )
        if rule is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Compensation rule not found.",
            )
        if rule.employee_id != entry.employee_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="The compensation rule belongs to another employee.",
            )
        if (
            not rule.active
            or entry.entry_date < rule.effective_from
            or (rule.effective_to and entry.entry_date > rule.effective_to)
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="The compensation rule is not active on the entry date.",
            )

        entry_data.update(
            work_area=rule.work_area,
            activity=rule.activity,
            class_type=rule.class_type,
            duration_minutes=rule.duration_minutes,
            pay_method=rule.pay_method,
            rate=rule.rate,
            percentage=rule.percentage,
            earnings_code=rule.earnings_code,
            source="compensation_rule",
        )

        if rule.pay_method in {"hourly", "per_class"}:
            amount = entry.quantity * rule.rate
        elif rule.pay_method in {"fixed_salary", "fixed_amount"}:
            amount = rule.rate
            entry_data["quantity"] = Decimal("1")
        else:
            if entry.base_amount is None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail=(
                        "Percentage and shared commission payments require "
                        "a base amount."
                    ),
                )
            amount = entry.base_amount * rule.percentage / Decimal("100")
            entry_data["rate"] = Decimal("0")
            entry_data["quantity"] = Decimal("1")
    else:
        entry_data["earnings_code"] = validate_earnings_code(
            entry.earnings_code,
            database,
        )
        if is_program_attendant(employee) and entry_data["earnings_code"] == "P09":
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=(
                    "A Program Attendant's P09 must be generated from the Group "
                    "Sales service charge allocation, not entered manually."
                ),
            )
        validate_employee_earnings_eligibility(
            employee,
            entry_data["earnings_code"],
            entry.notes,
        )
        amount = entry.quantity * entry.rate

    database_entry = models.PayrollEntry(
        **entry_data,
        amount=amount.quantize(Decimal("0.01")),
    )

    database.add(database_entry)
    database.commit()
    database.refresh(database_entry)
    return database_entry


@app.get(
    "/payroll-entries",
    response_model=list[schemas.PayrollEntryRead],
)
def list_payroll_entries(database: Session = Depends(get_db)):
    statement = select(models.PayrollEntry).order_by(
        models.PayrollEntry.entry_date.desc(),
        models.PayrollEntry.id.desc(),
    )
    return database.scalars(statement).all()


@app.post(
    "/payroll-entries/quick-capture",
    response_model=schemas.QuickCaptureResult,
)
def save_quick_capture(
    payload: schemas.QuickCaptureSave,
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, payload.pay_period_id)
    if pay_period is None:
        raise HTTPException(status_code=404, detail="Pay period not found.")
    if pay_period.status != "draft":
        raise HTTPException(
            status_code=409,
            detail="Only draft pay periods accept quick capture changes.",
        )

    cell_keys = [
        (cell.compensation_rule_id, cell.entry_date)
        for cell in payload.cells
    ]
    if len(cell_keys) != len(set(cell_keys)):
        raise HTTPException(
            status_code=422,
            detail="The quick capture contains repeated cells.",
        )

    rules = {
        rule.id: rule
        for rule in database.scalars(
            select(models.CompensationRule).where(
                models.CompensationRule.id.in_(
                    [cell.compensation_rule_id for cell in payload.cells]
                )
            )
        ).all()
    } if payload.cells else {}

    existing_entries = database.scalars(
        select(models.PayrollEntry).where(
            models.PayrollEntry.pay_period_id == payload.pay_period_id,
            models.PayrollEntry.compensation_rule_id.in_(rules.keys()),
        )
    ).all() if rules else []
    entries_by_key = {}
    for entry in existing_entries:
        key = (entry.compensation_rule_id, entry.entry_date)
        if key in entries_by_key:
            raise HTTPException(
                status_code=409,
                detail=(
                    "There is more than one movement for the same rule and "
                    "date. Correct those movements individually first."
                ),
            )
        entries_by_key[key] = entry

    created = updated = deleted = unchanged = 0
    for cell in payload.cells:
        rule = rules.get(cell.compensation_rule_id)
        if rule is None:
            raise HTTPException(status_code=404, detail="Compensation rule not found.")
        if rule.pay_method != "per_class":
            raise HTTPException(
                status_code=422,
                detail="Quick capture only accepts per-class rules.",
            )
        if (
            not rule.active
            or cell.entry_date < rule.effective_from
            or (rule.effective_to and cell.entry_date > rule.effective_to)
        ):
            raise HTTPException(
                status_code=409,
                detail="A selected rule is not active on the captured date.",
            )
        if not pay_period.start_date <= cell.entry_date <= pay_period.end_date:
            raise HTTPException(
                status_code=422,
                detail="Every captured date must be inside the pay period.",
            )

        key = (cell.compensation_rule_id, cell.entry_date)
        existing = entries_by_key.get(key)
        if cell.quantity == 0:
            if existing is not None:
                database.delete(existing)
                deleted += 1
            else:
                unchanged += 1
            continue

        amount = (cell.quantity * rule.rate).quantize(Decimal("0.01"))
        if existing is not None:
            if existing.quantity == cell.quantity:
                unchanged += 1
                continue
            database.add(models.PayrollEntryRevision(
                payroll_entry_id=existing.id,
                previous_amount=existing.amount,
                previous_quantity=existing.quantity,
                previous_rate=existing.rate,
                previous_rule_id=existing.compensation_rule_id,
                previous_base_amount=existing.base_amount,
                previous_percentage=existing.percentage,
            ))
            existing.quantity = cell.quantity
            existing.rate = rule.rate
            existing.amount = amount
            updated += 1
            continue

        database.add(models.PayrollEntry(
            pay_period_id=pay_period.id,
            employee_id=rule.employee_id,
            compensation_rule_id=rule.id,
            entry_date=cell.entry_date,
            category=rule.activity,
            description=f"Quick Class Entry · {rule.activity}",
            quantity=cell.quantity,
            rate=rule.rate,
            amount=amount,
            earnings_code=rule.earnings_code,
            source="quick_capture",
            work_area=rule.work_area,
            activity=rule.activity,
            class_type=rule.class_type,
            duration_minutes=rule.duration_minutes,
            pay_method=rule.pay_method,
            percentage=rule.percentage,
        ))
        created += 1

    database.commit()
    return schemas.QuickCaptureResult(
        created=created,
        updated=updated,
        deleted=deleted,
        unchanged=unchanged,
    )

@app.patch(
    "/payroll-entries/{entry_id}",
    response_model=schemas.PayrollEntryRead,
)
def update_payroll_entry(
    entry_id: int,
    changes: schemas.PayrollEntryUpdate,
    database: Session = Depends(get_db),
):
    database_entry = database.get(
        models.PayrollEntry,
        entry_id,
    )

    if database_entry is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Payroll entry not found.",
        )

    pay_period = database.get(
        models.PayPeriod,
        database_entry.pay_period_id,
    )

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    if pay_period.status != "draft":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only entries in draft periods can be edited.",
        )

    update_data = changes.model_dump(exclude_unset=True)

    new_entry_date = update_data.get(
        "entry_date",
        database_entry.entry_date,
    )

    if "compensation_rule_id" in update_data:
        rule = database.get(models.CompensationRule, update_data["compensation_rule_id"])
        if rule is None or rule.employee_id != database_entry.employee_id:
            raise HTTPException(status_code=409, detail="Invalid compensation rule for this employee.")
        if not rule.active or new_entry_date < rule.effective_from or (rule.effective_to and new_entry_date > rule.effective_to):
            raise HTTPException(status_code=409, detail="The compensation rule is not active on the entry date.")
        update_data.update(
            work_area=rule.work_area, activity=rule.activity,
            class_type=rule.class_type, duration_minutes=rule.duration_minutes,
            pay_method=rule.pay_method, rate=rule.rate or Decimal("0"),
            percentage=rule.percentage, earnings_code=rule.earnings_code,
            category=rule.activity, source="compensation_rule",
        )
        if rule.pay_method in {"fixed_salary", "fixed_amount", "percentage", "shared_commission"}:
            update_data["quantity"] = Decimal("1")

    if not pay_period.start_date <= new_entry_date <= pay_period.end_date:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Entry date must be inside the pay period.",
        )

    revision = models.PayrollEntryRevision(
        payroll_entry_id=database_entry.id,
        previous_amount=database_entry.amount,
        previous_quantity=database_entry.quantity,
        previous_rate=database_entry.rate,
        previous_rule_id=database_entry.compensation_rule_id,
        previous_base_amount=database_entry.base_amount,
        previous_percentage=database_entry.percentage,
    )
    database.add(revision)

    for field, value in update_data.items():
        setattr(database_entry, field, value)

    if database_entry.pay_method in {
        "percentage",
        "shared_commission",
    }:
        if database_entry.base_amount is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="This payment requires a base amount.",
            )
        database_entry.amount = (
            database_entry.base_amount
            * database_entry.percentage
            / Decimal("100")
        ).quantize(Decimal("0.01"))
    elif database_entry.pay_method in {"fixed_salary", "fixed_amount"}:
        database_entry.amount = database_entry.rate.quantize(Decimal("0.01"))
    else:
        if database_entry.rate is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Payroll entry rate cannot be empty.",
            )
        database_entry.amount = (
            database_entry.quantity * database_entry.rate
        ).quantize(Decimal("0.01"))

    database.commit()
    database.refresh(database_entry)

    return database_entry

@app.delete(
    "/payroll-entries/{entry_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_payroll_entry(
    entry_id: int,
    database: Session = Depends(get_db),
):
    database_entry = database.get(
        models.PayrollEntry,
        entry_id,
    )

    if database_entry is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Payroll entry not found.",
        )

    pay_period = database.get(
        models.PayPeriod,
        database_entry.pay_period_id,
    )

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    if pay_period.status != "draft":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only entries in draft periods can be deleted.",
        )

    database.delete(database_entry)
    database.commit()

    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get(
    "/pay-periods/{pay_period_id}/summary",
    response_model=schemas.PayPeriodSummary,
)
def get_pay_period_summary(
    pay_period_id: int,
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, pay_period_id)

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    statement = (
        select(
            models.Employee.id.label("employee_id"),
            models.Employee.file_number.label("file_number"),
            models.Employee.full_name.label("employee_name"),
            models.PayrollEntry.earnings_code.label("earnings_code"),
            func.count(models.PayrollEntry.id).label("entry_count"),
            func.coalesce(
                func.sum(models.PayrollEntry.amount),
                0,
            ).label("total_amount"),
        )
        .join(
            models.Employee,
            models.PayrollEntry.employee_id == models.Employee.id,
        )
        .where(models.PayrollEntry.pay_period_id == pay_period_id)
        .group_by(
            models.Employee.id,
            models.Employee.file_number,
            models.Employee.full_name,
            models.PayrollEntry.earnings_code,
        )
        .order_by(
            models.Employee.full_name,
            models.PayrollEntry.earnings_code,
        )
    )

    rows = database.execute(statement).all()

    summary_rows = [
        schemas.PayPeriodSummaryRow(
            employee_id=row.employee_id,
            file_number=row.file_number,
            employee_name=row.employee_name,
            earnings_code=row.earnings_code,
            entry_count=row.entry_count,
            total_amount=Decimal(str(row.total_amount)).quantize(
                Decimal("0.01")
            ),
        )
        for row in rows
    ]

    total_entries = sum(row.entry_count for row in summary_rows)

    total_amount = sum(
        row.total_amount for row in summary_rows
    ).quantize(Decimal("0.01"))

    return schemas.PayPeriodSummary(
        pay_period_id=pay_period.id,
        payroll_name=pay_period.payroll_name,
        status=pay_period.status,
        total_entries=total_entries,
        total_amount=total_amount,
        rows=summary_rows,
    )

def build_pay_period_warnings(
    pay_period: models.PayPeriod,
    database: Session,
) -> schemas.PayPeriodWarnings:
    statement = (
        select(models.PayrollEntry, models.Employee)
        .join(
            models.Employee,
            models.PayrollEntry.employee_id == models.Employee.id,
        )
        .where(models.PayrollEntry.pay_period_id == pay_period.id)
        .order_by(
            models.PayrollEntry.entry_date,
            models.Employee.full_name,
        )
    )

    results = database.execute(statement).all()

    warnings = []
    duplicate_keys = []

    for entry, employee in results:
        employee_name = (
            employee.full_name
            if employee
            else f"Employee #{entry.employee_id}"
        )

        duplicate_keys.append(
            (
                entry.employee_id,
                entry.entry_date,
                entry.category,
                entry.description or "",
                str(entry.quantity),
                str(entry.rate),
                entry.earnings_code or "",
            )
        )

        if employee is None:
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="error",
                    code="employee_not_found",
                    message=f"{employee_name}: employee record was not found.",
                    employee_id=entry.employee_id,
                    employee_name=employee_name,
                    payroll_entry_id=entry.id,
                )
            )
            continue

        if not employee.file_number:
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="error",
                    code="missing_file_number",
                    message=f"{employee.full_name}: missing file number.",
                    employee_id=employee.id,
                    employee_name=employee.full_name,
                    payroll_entry_id=entry.id,
                )
            )

        if not employee.active:
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="warning",
                    code="inactive_employee",
                    message=(
                        f"{employee.full_name}: employee is inactive "
                        "but has payroll entries."
                    ),
                    employee_id=employee.id,
                    employee_name=employee.full_name,
                    payroll_entry_id=entry.id,
                )
            )

        if not entry.earnings_code:
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="error",
                    code="missing_earnings_code",
                    message=(
                        f"{employee.full_name}: payroll entry is missing "
                        "earnings code."
                    ),
                    employee_id=employee.id,
                    employee_name=employee.full_name,
                    payroll_entry_id=entry.id,
                )
            )
        else:
            catalog_code = database.get(
                models.EarningsCode,
                entry.earnings_code,
            )
            if catalog_code is None or not catalog_code.active:
                warnings.append(
                    schemas.PayPeriodWarning(
                        severity="error",
                        code="invalid_earnings_code",
                        message=(
                            f"{employee.full_name}: earnings code "
                            f"{entry.earnings_code} is not in the active catalog."
                        ),
                        employee_id=employee.id,
                        employee_name=employee.full_name,
                        payroll_entry_id=entry.id,
                    )
                )
            elif entry.pay_method:
                allowed_methods = set(
                    catalog_code.allowed_pay_methods.split(",")
                )
                if entry.pay_method not in allowed_methods:
                    warnings.append(
                        schemas.PayPeriodWarning(
                            severity="error",
                            code="earnings_code_method_mismatch",
                            message=(
                                f"{employee.full_name}: {entry.earnings_code} "
                                f"is not valid for {entry.pay_method}."
                            ),
                            employee_id=employee.id,
                            employee_name=employee.full_name,
                            payroll_entry_id=entry.id,
                        )
                    )

        if (
            entry.rate == 0
            and entry.pay_method not in {"percentage", "shared_commission"}
        ):
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="warning",
                    code="zero_rate",
                    message=f"{employee.full_name}: payroll entry has a $0 rate.",
                    employee_id=employee.id,
                    employee_name=employee.full_name,
                    payroll_entry_id=entry.id,
                )
            )

        if entry.amount == 0:
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="warning",
                    code="zero_amount",
                    message=f"{employee.full_name}: payroll entry has a $0 amount.",
                    employee_id=employee.id,
                    employee_name=employee.full_name,
                    payroll_entry_id=entry.id,
                )
            )

        if entry.quantity <= 0:
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="error",
                    code="invalid_quantity",
                    message=(
                        f"{employee.full_name}: payroll entry quantity "
                        "must be greater than 0."
                    ),
                    employee_id=employee.id,
                    employee_name=employee.full_name,
                    payroll_entry_id=entry.id,
                )
            )

    duplicate_counts = Counter(duplicate_keys)

    for entry, employee in results:
        employee_name = (
            employee.full_name
            if employee
            else f"Employee #{entry.employee_id}"
        )

        key = (
            entry.employee_id,
            entry.entry_date,
            entry.category,
            entry.description or "",
            str(entry.quantity),
            str(entry.rate),
            entry.earnings_code or "",
        )

        if duplicate_counts[key] > 1:
            warnings.append(
                schemas.PayPeriodWarning(
                    severity="warning",
                    code="possible_duplicate",
                    message=(
                        f"{employee_name}: possible duplicate payroll "
                        f"entry on {entry.entry_date}."
                    ),
                    employee_id=entry.employee_id,
                    employee_name=employee_name,
                    payroll_entry_id=entry.id,
                )
            )

    pending_group_sales = database.scalars(
        select(models.GroupSalesEvent).where(
            models.GroupSalesEvent.pay_period_id == pay_period.id,
            models.GroupSalesEvent.generated_at.is_(None),
        )
    ).all()
    for event in pending_group_sales:
        warnings.append(
            schemas.PayPeriodWarning(
                severity="error",
                code="group_sales_not_generated",
                message=(
                    f"{event.group_name}: Service Charge distribution has "
                    "not been added to payroll."
                ),
            )
        )

    return schemas.PayPeriodWarnings(
        pay_period_id=pay_period.id,
        payroll_name=pay_period.payroll_name,
        warning_count=len(warnings),
        warnings=warnings,
    )

@app.get(
    "/pay-periods/{pay_period_id}/warnings",
    response_model=schemas.PayPeriodWarnings,
)
def get_pay_period_warnings(
    pay_period_id: int,
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, pay_period_id)

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    return build_pay_period_warnings(
        pay_period=pay_period,
        database=database,
    )

@app.get("/pay-periods/{pay_period_id}/export-summary.csv")
def export_pay_period_summary(
    pay_period_id: int,
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, pay_period_id)

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    statement = (
        select(
            models.Employee.file_number.label("file_number"),
            models.Employee.full_name.label("employee_name"),
            models.PayrollEntry.earnings_code.label("earnings_code"),
            func.count(models.PayrollEntry.id).label("entry_count"),
            func.coalesce(
                func.sum(models.PayrollEntry.amount),
                0,
            ).label("total_amount"),
        )
        .join(
            models.Employee,
            models.PayrollEntry.employee_id == models.Employee.id,
        )
        .where(models.PayrollEntry.pay_period_id == pay_period_id)
        .group_by(
            models.Employee.file_number,
            models.Employee.full_name,
            models.PayrollEntry.earnings_code,
        )
        .order_by(
            models.Employee.full_name,
            models.PayrollEntry.earnings_code,
        )
    )

    rows = database.execute(statement).all()

    output = StringIO()
    output.write("\ufeff")

    writer = csv.writer(output)

    writer.writerow(
        [
            "File Number",
            "Employee Name",
            "Earnings Code",
            "Entry Count",
            "Total Amount",
            "Pay Period",
            "Period Start",
            "Period End",
        ]
    )

    for row in rows:
        total_amount = Decimal(str(row.total_amount)).quantize(
            Decimal("0.01")
        )

        writer.writerow(
            [
                row.file_number,
                row.employee_name,
                row.earnings_code or "",
                row.entry_count,
                total_amount,
                pay_period.payroll_name,
                pay_period.start_date.isoformat(),
                pay_period.end_date.isoformat(),
            ]
        )

    filename = (
        f"payroll_summary_{pay_period.end_date.isoformat()}.csv"
    )

    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"'
        },
    )

@app.get("/pay-periods/{pay_period_id}/payroll-import.csv")
def export_payroll_import(
    pay_period_id: int,
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, pay_period_id)

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    pay_period_warnings = build_pay_period_warnings(
        pay_period=pay_period,
        database=database,
    )

    has_blocking_errors = any(
        warning.severity == "error"
        for warning in pay_period_warnings.warnings
    )

    if has_blocking_errors:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "Payroll import cannot be exported because this pay period "
                "has blocking errors. Review warnings first."
            ),
        )

    payroll_settings = get_or_create_payroll_settings(database)

    statement = (
        select(
            models.Employee.file_number.label("file_number"),
            models.Employee.full_name.label("employee_name"),
            models.PayrollEntry.earnings_code.label("earnings_code"),
            func.coalesce(
                func.sum(models.PayrollEntry.amount),
                0,
            ).label("total_amount"),
        )
        .join(
            models.Employee,
            models.PayrollEntry.employee_id == models.Employee.id,
        )
        .where(models.PayrollEntry.pay_period_id == pay_period_id)
        .group_by(
            models.Employee.file_number,
            models.Employee.full_name,
            models.PayrollEntry.earnings_code,
        )
        .order_by(
            models.Employee.file_number,
            models.PayrollEntry.earnings_code,
        )
    )

    rows = database.execute(statement).all()

    output = StringIO()
    output.write("\ufeff")

    writer = csv.writer(output)

    writer.writerow(
        [
            "NAME TO BE DELETED",
            "Co Code",
            "Batch ID",
            "File #",
            "FLSA Workweek",
            "Earnings 3 Code",
            "Earnings 3 Amount",
        ]
    )

    for row in rows:
        total_amount = Decimal(str(row.total_amount)).quantize(
            Decimal("0.01")
        )

        writer.writerow(
            [
                row.employee_name,
                payroll_settings.company_code,
                payroll_settings.batch_id,
                row.file_number,
                payroll_settings.flsa_workweek,
                row.earnings_code or "",
                total_amount,
            ]
        )

    filename = (
        f"payroll_import_{pay_period.end_date.isoformat()}.csv"
    )

    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"'
        },
    )
 
@app.get("/pay-periods/{pay_period_id}/export.csv")
def export_pay_period(
    pay_period_id: int,
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, pay_period_id)

    if pay_period is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pay period not found.",
        )

    statement = (
        select(models.PayrollEntry, models.Employee)
        .join(
            models.Employee,
            models.PayrollEntry.employee_id == models.Employee.id,
        )
        .where(models.PayrollEntry.pay_period_id == pay_period_id)
        .order_by(
            models.Employee.full_name,
            models.PayrollEntry.entry_date,
        )
    )

    rows = database.execute(statement).all()

    output = StringIO()
    output.write("\ufeff")

    writer = csv.writer(output)

    writer.writerow(
        [
            "File Number",
            "Employee Name",
            "Date",
            "Category",
            "Description",
            "Quantity",
            "Rate",
            "Amount",
            "Earnings Code",
            "Source",
            "Notes",
        ]
    )

    for entry, employee in rows:
        writer.writerow(
            [
                employee.file_number,
                employee.full_name,
                entry.entry_date.isoformat(),
                entry.category,
                entry.description or "",
                entry.quantity,
                entry.rate,
                entry.amount,
                entry.earnings_code or "",
                entry.source,
                entry.notes or "",
            ]
        )

    filename = f"payroll_{pay_period.end_date.isoformat()}.csv"

    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"'
        },
    )


OPERA_TRANSACTION_PATTERN = re.compile(
    r"^(?P<date>\d{2}-\d{2}-\d{2})\s+"
    r"(?P<time>\d{2}:\d{2}\s+[AP]M)\s+"
    r"(?P<room>\S+)\s+(?P<guest>.+?)\s+"
    r"(?P<code>\d{3,6})\s+(?P<description>.+?)\s+USD\s+"
    r"(?P<debit>[\d,]+\.\d{2})\s+(?P<credit>[\d,]+\.\d{2})"
    r"(?:\s+(?P<cash_id>.+))?$"
)


def parse_opera_pdf(pdf_bytes: bytes):
    try:
        reader = PdfReader(BytesIO(pdf_bytes))
        page_texts = [
            page.extract_text(extraction_mode="layout") or ""
            for page in reader.pages
        ]
    except Exception as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="The file could not be read as an Opera PDF report.",
        ) from error

    records = []
    current = None
    continuation_lines = []
    ignored_prefixes = (
        "Civana Carefree Resort",
        "Journal by Cashier",
        "Date Time Room",
        "Supplement/Reference",
        "Transaction CodeTotal",
        "Grand Total",
        "Filter",
        "Transactions ",
        "Cashier ",
        "Group by ",
        "Sort Order ",
        "Room All ",
        "Revenue ",
        "Page ",
    )

    def finish_record():
        nonlocal current, continuation_lines
        if current is None:
            return
        details = [line.strip() for line in continuation_lines if line.strip()]
        if len(details) > 1:
            current["reference_name"] = details[0]
            current["detail_description"] = " ".join(details[1:])
        elif details:
            current["reference_name"] = None
            current["detail_description"] = details[0]
        else:
            current["reference_name"] = None
            current["detail_description"] = None
        records.append(current)
        current = None
        continuation_lines = []

    for page_text in page_texts:
        for raw_line in page_text.splitlines():
            line = " ".join(raw_line.split())
            if not line:
                continue
            match = OPERA_TRANSACTION_PATTERN.match(line)
            if match:
                finish_record()
                values = match.groupdict()
                try:
                    transaction_date = datetime.strptime(
                        values["date"], "%m-%d-%y"
                    ).date()
                except ValueError:
                    continue
                debit = Decimal(values["debit"].replace(",", ""))
                credit = Decimal(values["credit"].replace(",", ""))
                current = {
                    "transaction_date": transaction_date,
                    "transaction_time": values["time"],
                    "room_number": values["room"],
                    "guest_name": values["guest"],
                    "opera_code": values["code"],
                    "opera_description": values["description"],
                    "debit": debit,
                    "credit": credit,
                    "amount": debit - credit,
                    "cash_id": values.get("cash_id"),
                }
                continue

            if current is None:
                continue
            if line.startswith("Transaction Code") or line.startswith(ignored_prefixes):
                finish_record()
                continue
            continuation_lines.append(line)
        finish_record()

    if not records:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "No Opera transactions were found. Confirm that this is a "
                "Journal by Cashier and Transaction Code PDF."
            ),
        )
    return records


def opera_transaction_fingerprint(record):
    values = [
        record["transaction_date"].isoformat(),
        record["transaction_time"],
        record.get("room_number") or "",
        record.get("guest_name") or "",
        record["opera_code"],
        record["opera_description"],
        record.get("reference_name") or "",
        record.get("detail_description") or "",
        str(record["debit"]),
        str(record["credit"]),
        record.get("cash_id") or "",
    ]
    return hashlib.sha256("|".join(values).lower().encode("utf-8")).hexdigest()


def normalize_opera_name(value: str | None):
    return " ".join(re.sub(r"[^a-z0-9 ]", " ", (value or "").lower()).split())


def suggested_opera_employees(transaction, employees):
    source = normalize_opera_name(
        " ".join(
            filter(
                None,
                [transaction.reference_name, transaction.detail_description],
            )
        )
    )
    if not source:
        return []
    matches = []
    for employee in employees:
        name = normalize_opera_name(employee.full_name)
        if not name:
            continue
        score = SequenceMatcher(None, name, source).ratio()
        if name in source:
            score = max(score, 0.95)
        else:
            tokens = name.split()
            if tokens and all(token in source for token in tokens):
                score = max(score, 0.9)
            elif tokens and tokens[0] in source:
                score = max(score, 0.62)
        if score >= 0.55:
            matches.append((score, employee.id))
    return [employee_id for _, employee_id in sorted(matches, reverse=True)[:3]]


def serialize_opera_transaction(transaction, employee, employees):
    return schemas.OperaTransactionRead(
        id=transaction.id,
        import_id=transaction.import_id,
        pay_period_id=transaction.pay_period_id,
        transaction_date=transaction.transaction_date,
        transaction_time=transaction.transaction_time,
        room_number=transaction.room_number,
        guest_name=transaction.guest_name,
        opera_code=transaction.opera_code,
        opera_description=transaction.opera_description,
        reference_name=transaction.reference_name,
        detail_description=transaction.detail_description,
        debit=transaction.debit,
        credit=transaction.credit,
        amount=transaction.amount,
        cash_id=transaction.cash_id,
        status=transaction.status,
        employee_id=transaction.employee_id,
        employee_name=employee.full_name if employee else None,
        earnings_code=transaction.earnings_code,
        compensation_rule_id=transaction.compensation_rule_id,
        destination=transaction.destination,
        payroll_entry_id=transaction.payroll_entry_id,
        group_sales_event_id=transaction.group_sales_event_id,
        processed_at=transaction.processed_at,
        notes=transaction.notes,
        suggested_employee_ids=suggested_opera_employees(transaction, employees),
    )


def get_opera_transactions(transaction_ids, database):
    unique_ids = list(dict.fromkeys(transaction_ids))
    transactions = database.scalars(
        select(models.OperaTransaction).where(
            models.OperaTransaction.id.in_(unique_ids)
        )
    ).all()
    if len(transactions) != len(unique_ids):
        raise HTTPException(status_code=404, detail="One or more Opera transactions were not found.")
    if len({item.pay_period_id for item in transactions}) != 1:
        raise HTTPException(status_code=409, detail="Selected transactions must belong to one pay period.")
    return transactions


@app.post("/opera-imports", response_model=schemas.OperaImportResult)
async def import_opera_report(
    request: Request,
    pay_period_id: int,
    filename: str = "OperaReport.pdf",
    database: Session = Depends(get_db),
):
    pay_period = database.get(models.PayPeriod, pay_period_id)
    if pay_period is None:
        raise HTTPException(status_code=404, detail="Pay period not found.")
    if pay_period.status != "draft":
        raise HTTPException(status_code=409, detail="Only draft pay periods accept Opera reports.")
    pdf_bytes = await request.body()
    if not pdf_bytes or len(pdf_bytes) > 15 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="The Opera PDF must be between 1 byte and 15 MB.")
    if not pdf_bytes.startswith(b"%PDF"):
        raise HTTPException(status_code=422, detail="Select a valid PDF file.")

    file_hash = hashlib.sha256(pdf_bytes).hexdigest()
    existing_import = database.scalar(
        select(models.OperaReportImport).where(models.OperaReportImport.file_hash == file_hash)
    )
    if existing_import is not None:
        raise HTTPException(
            status_code=409,
            detail="This exact Opera report has already been imported.",
        )

    parsed = parse_opera_pdf(pdf_bytes)
    report_import = models.OperaReportImport(
        pay_period_id=pay_period_id,
        filename=Path(filename).name[:255] or "OperaReport.pdf",
        file_hash=file_hash,
    )
    database.add(report_import)
    database.flush()
    imported = 0
    duplicates = 0
    outside = 0
    codes = set()
    seen_fingerprints = set()
    for record in parsed:
        if not pay_period.start_date <= record["transaction_date"] <= pay_period.end_date:
            outside += 1
            continue
        fingerprint = opera_transaction_fingerprint(record)
        if fingerprint in seen_fingerprints or database.scalar(
            select(models.OperaTransaction.id).where(
                models.OperaTransaction.fingerprint == fingerprint
            )
        ):
            duplicates += 1
            continue
        seen_fingerprints.add(fingerprint)
        database.add(
            models.OperaTransaction(
                import_id=report_import.id,
                pay_period_id=pay_period_id,
                fingerprint=fingerprint,
                **record,
            )
        )
        imported += 1
        codes.add(record["opera_code"])
    database.commit()
    return schemas.OperaImportResult(
        import_id=report_import.id,
        filename=report_import.filename,
        imported=imported,
        duplicates=duplicates,
        outside_pay_period=outside,
        codes=sorted(codes),
    )


@app.get("/opera-transactions", response_model=list[schemas.OperaTransactionRead])
def list_opera_transactions(
    pay_period_id: int | None = None,
    database: Session = Depends(get_db),
):
    statement = (
        select(models.OperaTransaction, models.Employee)
        .outerjoin(models.Employee, models.OperaTransaction.employee_id == models.Employee.id)
        .order_by(
            models.OperaTransaction.transaction_date,
            models.OperaTransaction.transaction_time,
            models.OperaTransaction.id,
        )
    )
    if pay_period_id is not None:
        statement = statement.where(models.OperaTransaction.pay_period_id == pay_period_id)
    rows = database.execute(statement).all()
    employees = database.scalars(
        select(models.Employee).where(models.Employee.active.is_(True))
    ).all()
    return [
        serialize_opera_transaction(transaction, employee, employees)
        for transaction, employee in rows
    ]


@app.post("/opera-transactions/transfer", response_model=list[schemas.PayrollEntryRead])
def transfer_opera_transactions(
    payload: schemas.OperaPayrollTransfer,
    database: Session = Depends(get_db),
):
    transactions = get_opera_transactions(payload.transaction_ids, database)
    if any(item.status != "pending" for item in transactions):
        raise HTTPException(status_code=409, detail="Only pending Opera transactions can be transferred.")
    pay_period = database.get(models.PayPeriod, transactions[0].pay_period_id)
    if pay_period is None or pay_period.status != "draft":
        raise HTTPException(status_code=409, detail="The pay period must be in Draft status.")
    employee = database.get(models.Employee, payload.employee_id)
    if employee is None or not employee.active:
        raise HTTPException(status_code=404, detail="Select an active employee.")
    code = validate_earnings_code(payload.earnings_code, database)
    if code == "P09":
        raise HTTPException(
            status_code=422,
            detail="P09 must be prepared for Group Sales distribution instead of being transferred directly.",
        )

    rule = None
    if payload.compensation_rule_id is not None:
        rule = database.get(models.CompensationRule, payload.compensation_rule_id)
        if rule is None or rule.employee_id != employee.id or rule.earnings_code != code:
            raise HTTPException(status_code=409, detail="The selected pay rule does not match the employee and earnings code.")
    elif code != "P07":
        raise HTTPException(
            status_code=422,
            detail="Select a matching employee pay rule. P07 gratuities may be transferred without a rule.",
        )

    created = []
    for transaction in transactions:
        if transaction.amount <= 0:
            raise HTTPException(
                status_code=422,
                detail="Credits and zero-value transactions require review and cannot be transferred automatically.",
            )
        if rule is not None:
            if (
                not rule.active
                or transaction.transaction_date < rule.effective_from
                or (rule.effective_to and transaction.transaction_date > rule.effective_to)
            ):
                raise HTTPException(status_code=409, detail="The selected pay rule is not active for every transaction date.")
            if rule.pay_method in {"percentage", "shared_commission"}:
                amount = transaction.amount * rule.percentage / Decimal("100")
                rate = Decimal("0")
                base_amount = transaction.amount
                percentage = rule.percentage
            elif rule.pay_method in {"fixed_amount", "fixed_salary"}:
                amount = rule.rate
                rate = rule.rate
                base_amount = transaction.amount
                percentage = None
            else:
                amount = rule.rate
                rate = rule.rate
                base_amount = transaction.amount
                percentage = None
            entry = models.PayrollEntry(
                pay_period_id=transaction.pay_period_id,
                employee_id=employee.id,
                compensation_rule_id=rule.id,
                entry_date=transaction.transaction_date,
                category=rule.class_type or rule.activity,
                description=transaction.detail_description or transaction.opera_description,
                quantity=Decimal("1"),
                rate=rate,
                amount=amount.quantize(Decimal("0.01")),
                earnings_code=code,
                source="opera_report",
                notes=payload.notes,
                work_area=rule.work_area,
                activity=rule.activity,
                class_type=rule.class_type,
                duration_minutes=rule.duration_minutes,
                pay_method=rule.pay_method,
                base_amount=base_amount,
                percentage=percentage,
            )
        else:
            validate_employee_earnings_eligibility(employee, code, payload.notes)
            entry = models.PayrollEntry(
                pay_period_id=transaction.pay_period_id,
                employee_id=employee.id,
                entry_date=transaction.transaction_date,
                category="Gratuity",
                description=transaction.detail_description or transaction.opera_description,
                quantity=Decimal("1"),
                rate=transaction.amount,
                amount=transaction.amount,
                earnings_code=code,
                source="opera_report",
                notes=payload.notes,
                activity="Opera gratuity",
                pay_method="fixed_amount",
                base_amount=transaction.amount,
            )
        database.add(entry)
        database.flush()
        transaction.status = "processed"
        transaction.employee_id = employee.id
        transaction.earnings_code = code
        transaction.compensation_rule_id = rule.id if rule else None
        transaction.destination = "payroll"
        transaction.payroll_entry_id = entry.id
        transaction.processed_at = datetime.now()
        transaction.notes = payload.notes
        created.append(entry)
    database.commit()
    for entry in created:
        database.refresh(entry)
    return created


@app.patch("/opera-transactions/status", response_model=list[schemas.OperaTransactionRead])
def update_opera_transaction_status(
    payload: schemas.OperaTransactionStatusUpdate,
    database: Session = Depends(get_db),
):
    transactions = get_opera_transactions(payload.transaction_ids, database)
    for transaction in transactions:
        if transaction.status == "processed":
            raise HTTPException(status_code=409, detail="Processed transactions cannot be ignored or restored.")
        transaction.status = payload.status
    database.commit()
    employees = database.scalars(select(models.Employee).where(models.Employee.active.is_(True))).all()
    return [serialize_opera_transaction(item, None, employees) for item in transactions]


@app.post("/opera-transactions/group-sales/prepare")
def prepare_opera_group_sales(
    payload: schemas.OperaGroupSalesPrepare,
    database: Session = Depends(get_db),
):
    transactions = get_opera_transactions(payload.transaction_ids, database)
    if any(item.status != "pending" for item in transactions):
        raise HTTPException(status_code=409, detail="Only pending transactions can be prepared.")
    if any(item.amount <= 0 for item in transactions):
        raise HTTPException(status_code=422, detail="Credits require review before Group Sales processing.")
    return {
        "transaction_ids": [item.id for item in transactions],
        "pay_period_id": transactions[0].pay_period_id,
        "event_date": max(item.transaction_date for item in transactions),
        "service_charge_total": sum((item.amount for item in transactions), Decimal("0")),
        "group_name": "Opera " + ", ".join(sorted({item.opera_code for item in transactions})),
        "class_name": "Group Sales Service Charges",
        "notes": "Opera transactions: " + ", ".join(str(item.id) for item in transactions),
    }


@app.post("/opera-transactions/group-sales/complete")
def complete_opera_group_sales(
    payload: schemas.OperaGroupSalesComplete,
    database: Session = Depends(get_db),
):
    transactions = get_opera_transactions(payload.transaction_ids, database)
    event = database.get(models.GroupSalesEvent, payload.group_sales_event_id)
    if event is None or event.pay_period_id != transactions[0].pay_period_id:
        raise HTTPException(status_code=409, detail="The Group Sales event does not match the Opera transactions.")
    for transaction in transactions:
        if transaction.status != "pending":
            raise HTTPException(status_code=409, detail="One or more Opera transactions were already processed.")
        transaction.status = "processed"
        transaction.destination = "group_sales"
        transaction.earnings_code = "P09"
        transaction.group_sales_event_id = event.id
        transaction.processed_at = datetime.now()
    database.commit()
    return {"processed": len(transactions), "group_sales_event_id": event.id}


FRONTEND_DIRECTORY = Path(__file__).resolve().parents[2] / "frontend"

app.mount(
    "/app",
    StaticFiles(directory=FRONTEND_DIRECTORY, html=True),
    name="frontend",
)

# PAYROLL_ACCESS_GATE: protect payroll data and mutations with the Class Setup super_admin session.
def _configured_class_setup_origins():
    configured = os.environ.get("CLASS_SETUP_ALLOWED_ORIGINS", "")
    if configured.strip():
        return [origin.strip().rstrip("/") for origin in configured.split(",") if origin.strip()]
    return [
        "https://class-settings-1.vercel.app",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]


def _supabase_role_for_access_token(access_token: str) -> str | None:
    project_url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    publishable_key = (
        os.environ.get("SUPABASE_PUBLISHABLE_KEY")
        or os.environ.get("SUPABASE_ANON_KEY")
        or ""
    )
    if not project_url or not publishable_key:
        raise RuntimeError("Payroll Supabase authentication is not configured.")

    headers = {
        "apikey": publishable_key,
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
    }

    def read_json(url: str):
        request = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(request, timeout=8) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            if error.code in (401, 403):
                raise PermissionError("The Supabase session is invalid or expired.") from error
            raise RuntimeError("Supabase could not verify the Payroll session.") from error
        except urllib.error.URLError as error:
            raise RuntimeError("Supabase could not be reached to verify the Payroll session.") from error

    user = read_json(f"{project_url}/auth/v1/user")
    user_id = user.get("id") if isinstance(user, dict) else None
    if not user_id:
        raise PermissionError("A signed-in Supabase user is required.")

    query = urllib.parse.urlencode({"select": "role", "id": f"eq.{user_id}"})
    profiles = read_json(f"{project_url}/rest/v1/profiles?{query}")
    if not isinstance(profiles, list) or not profiles:
        return None
    return profiles[0].get("role")


@app.get("/app-auth-config")
def payroll_app_auth_config():
    # Contains only the allowed embedding origins; no payroll data or credentials.
    return {"allowed_parent_origins": _configured_class_setup_origins()}


@app.middleware("http")
async def payroll_super_admin_gate(request: Request, call_next):
    path = request.url.path
    is_payroll_shell = path == "/app" or path.startswith("/app/")
    is_public_shell_config = path == "/app-auth-config"
    is_health_check = path == "/" and request.method == "GET"

    if not (is_payroll_shell or is_public_shell_config or is_health_check):
        authorization = request.headers.get("authorization", "")
        scheme, _, access_token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not access_token.strip():
            return JSONResponse(
                status_code=401,
                content={"detail": "Sign in through Class Setup to access Payroll."},
                headers={"Cache-Control": "no-store"},
            )
        try:
            role = await run_in_threadpool(
                _supabase_role_for_access_token,
                access_token.strip(),
            )
        except PermissionError:
            return JSONResponse(
                status_code=401,
                content={"detail": "Your Payroll session is invalid or has expired. Sign in again."},
                headers={"Cache-Control": "no-store"},
            )
        except Exception as error:
            cause = error.__cause__
            logging.getLogger(__name__).error(
                "Payroll Supabase role verification failed (error=%s, cause=%s, http_status=%s)",
                type(error).__name__,
                type(cause).__name__ if cause else "none",
                getattr(cause, "code", None),
            )
            return JSONResponse(
                status_code=503,
                content={"detail": "Payroll could not verify your access. Please try again shortly."},
                headers={"Cache-Control": "no-store"},
            )
        if role != "super_admin":
            return JSONResponse(
                status_code=403,
                content={"detail": "Payroll access is restricted to super admins."},
                headers={"Cache-Control": "no-store"},
            )

    response = await call_next(request)
    if is_payroll_shell:
        origins = _configured_class_setup_origins()
        response.headers["Content-Security-Policy"] = "frame-ancestors 'self' " + " ".join(origins)
    elif not (is_public_shell_config or is_health_check):
        response.headers["Cache-Control"] = "no-store"
    return response

