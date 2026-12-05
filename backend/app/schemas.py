from datetime import date, datetime
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class EmployeeBase(BaseModel):
    file_number: str = Field(min_length=1, max_length=50)
    full_name: str = Field(min_length=1, max_length=150)
    role: str | None = None
    pay_type: Literal[
        "salary",
        "independent_contractor",
        "hourly",
    ] = "independent_contractor"
    active: bool = True
    default_rate: Decimal | None = Field(default=None, ge=0)
    earnings_code: str | None = None
    notes: str | None = None


class EmployeeCreate(EmployeeBase):
    pass

class EmployeeUpdate(BaseModel):
    file_number: str | None = Field(
        default=None,
        min_length=1,
        max_length=50,
    )
    full_name: str | None = Field(
        default=None,
        min_length=1,
        max_length=150,
    )
    role: str | None = None
    pay_type: Literal[
        "salary",
        "independent_contractor",
        "hourly",
    ] | None = None
    active: bool | None = None
    default_rate: Decimal | None = Field(default=None, ge=0)
    earnings_code: str | None = None
    notes: str | None = None

class EmployeeRead(EmployeeBase):
    model_config = ConfigDict(from_attributes=True)

    id: int


class PayPeriodBase(BaseModel):
    start_date: date
    end_date: date
    payroll_name: str = Field(min_length=1, max_length=100)
    status: Literal[
        "draft",
        "under_review",
        "approved",
        "exported",
        "closed",
    ] = "draft"


class PayPeriodCreate(PayPeriodBase):
    @model_validator(mode="after")
    def validate_date_range(self):
        if self.end_date < self.start_date:
            raise ValueError("End date cannot be before start date.")
        return self


class PayPeriodRead(PayPeriodBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    created_at: datetime
    approved_at: datetime | None

class PayPeriodUpdate(BaseModel):
    start_date: date | None = None
    end_date: date | None = None
    payroll_name: str | None = Field(default=None, max_length=100)
    status: str | None = None
    
class PayrollEntryCreate(BaseModel):
    pay_period_id: int = Field(gt=0)
    employee_id: int = Field(gt=0)
    entry_date: date
    category: str = Field(min_length=1, max_length=50)
    description: str | None = None
    quantity: Decimal = Field(gt=0)
    rate: Decimal | None = Field(default=None, ge=0)
    earnings_code: str | None = None
    source: str = "manual"
    notes: str | None = None
    compensation_rule_id: int | None = Field(default=None, gt=0)
    work_area: str | None = None
    activity: str | None = None
    class_type: str | None = None
    duration_minutes: int | None = Field(default=None, gt=0)
    pay_method: str | None = None
    base_amount: Decimal | None = Field(default=None, ge=0)
    percentage: Decimal | None = Field(default=None, gt=0, le=100)

    @model_validator(mode="after")
    def validate_legacy_or_rule_based_entry(self):
        if self.compensation_rule_id is None and self.rate is None:
            raise ValueError("Manual payroll entries require a rate.")
        return self

class PayrollEntryUpdate(BaseModel):
    entry_date: date | None = None
    category: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=200)
    quantity: Decimal | None = Field(default=None, gt=0)
    rate: Decimal | None = Field(default=None, ge=0)
    earnings_code: str | None = Field(default=None, max_length=20)
    source: str | None = Field(default=None, max_length=50)
    notes: str | None = None
    compensation_rule_id: int | None = Field(default=None, gt=0)
    base_amount: Decimal | None = Field(default=None, ge=0)

class PayrollEntryRead(PayrollEntryCreate):
    model_config = ConfigDict(from_attributes=True)

    id: int
    amount: Decimal


class QuickCaptureCell(BaseModel):
    compensation_rule_id: int = Field(gt=0)
    entry_date: date
    quantity: Decimal = Field(ge=0)


class QuickCaptureSave(BaseModel):
    pay_period_id: int = Field(gt=0)
    cells: list[QuickCaptureCell] = Field(max_length=2000)


class QuickCaptureResult(BaseModel):
    created: int
    updated: int
    deleted: int
    unchanged: int

class PayPeriodSummaryRow(BaseModel):
    employee_id: int
    file_number: str
    employee_name: str
    earnings_code: str | None
    entry_count: int
    total_amount: Decimal


class PayPeriodSummary(BaseModel):
    pay_period_id: int
    payroll_name: str
    status: str
    total_entries: int
    total_amount: Decimal
    rows: list[PayPeriodSummaryRow]
class PayPeriodWarning(BaseModel):
    severity: str
    code: str
    message: str
    employee_id: int | None = None
    employee_name: str | None = None
    payroll_entry_id: int | None = None


class PayPeriodWarnings(BaseModel):
    pay_period_id: int
    payroll_name: str
    warning_count: int
    warnings: list[PayPeriodWarning]


class PayrollSettingsUpdate(BaseModel):
    company_code: str = Field(min_length=1, max_length=50)
    batch_id: str = Field(min_length=1, max_length=50)
    flsa_workweek: int = Field(default=1, ge=1, le=53)

    @field_validator("company_code", "batch_id")
    @classmethod
    def validate_non_empty_value(cls, value: str):
        value = value.strip()
        if not value:
            raise ValueError("Value cannot be empty.")
        return value


class PayrollSettingsRead(PayrollSettingsUpdate):
    model_config = ConfigDict(from_attributes=True)

    id: int


class EarningsCodeRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    code: str
    description: str
    allowed_pay_methods: str
    active: bool


class CompensationRuleBase(BaseModel):
    employee_id: int = Field(gt=0)
    work_area: str = Field(min_length=1, max_length=100)
    activity: str = Field(min_length=1, max_length=100)
    class_type: str | None = Field(default=None, max_length=100)
    duration_minutes: int | None = Field(default=None, gt=0, le=1440)
    pay_method: Literal[
        "hourly",
        "per_class",
        "fixed_salary",
        "fixed_amount",
        "percentage",
        "shared_commission",
    ]
    rate: Decimal | None = Field(default=None, ge=0)
    percentage: Decimal | None = Field(default=None, gt=0, le=100)
    earnings_code: str = Field(min_length=1, max_length=20)
    effective_from: date
    effective_to: date | None = None
    active: bool = True
    exception_reason: str | None = None

    @field_validator("work_area", "activity", "earnings_code")
    @classmethod
    def strip_required_text(cls, value: str):
        value = value.strip()
        if not value:
            raise ValueError("Value cannot be empty.")
        return value

    @field_validator("class_type", "exception_reason")
    @classmethod
    def normalize_optional_text(cls, value: str | None):
        if value is None:
            return None
        return value.strip() or None

    @model_validator(mode="after")
    def validate_compensation_values(self):
        rate_methods = {
            "hourly",
            "per_class",
            "fixed_salary",
            "fixed_amount",
        }
        percentage_methods = {"percentage", "shared_commission"}

        if self.pay_method in rate_methods and self.rate is None:
            raise ValueError("This pay method requires a rate or fixed amount.")
        if self.pay_method in percentage_methods and self.percentage is None:
            raise ValueError("This pay method requires a percentage.")
        if self.effective_to and self.effective_to < self.effective_from:
            raise ValueError("Effective end date cannot be before start date.")
        return self


class CompensationRuleCreate(CompensationRuleBase):
    pass


class CompensationRuleBatch(BaseModel):
    rule: CompensationRuleCreate
    additional_employee_ids: list[int] = Field(default_factory=list, max_length=200)


class CompensationRuleRead(CompensationRuleBase):
    model_config = ConfigDict(from_attributes=True)

    id: int


class GroupSalesParticipantCreate(BaseModel):
    employee_id: int = Field(gt=0)
    participant_role: str = Field(min_length=1, max_length=100)
    hours: Decimal = Field(gt=0)


class GroupSalesEventCreate(BaseModel):
    pay_period_id: int = Field(gt=0)
    event_date: date
    group_name: str = Field(min_length=1, max_length=150)
    class_name: str = Field(min_length=1, max_length=150)
    service_charge_total: Decimal = Field(gt=0)
    pool_percentage: Decimal = Field(default=25, gt=0, le=100)
    notes: str | None = None
    participants: list[GroupSalesParticipantCreate] = Field(min_length=1)

    @model_validator(mode="after")
    def validate_unique_participants(self):
        employee_ids = [item.employee_id for item in self.participants]
        if len(employee_ids) != len(set(employee_ids)):
            raise ValueError("An employee can appear only once in an event.")
        return self


class GroupSalesParticipantRead(GroupSalesParticipantCreate):
    id: int
    employee_name: str
    payout: Decimal


class GroupSalesEventRead(BaseModel):
    id: int
    pay_period_id: int
    event_date: date
    group_name: str
    class_name: str
    service_charge_total: Decimal
    pool_percentage: Decimal
    pool_amount: Decimal
    total_hours: Decimal
    distribution_rate: Decimal
    notes: str | None
    generated_at: datetime | None
    participants: list[GroupSalesParticipantRead]


class OperaImportResult(BaseModel):
    import_id: int
    filename: str
    imported: int
    duplicates: int
    outside_pay_period: int
    codes: list[str]


class OperaTransactionRead(BaseModel):
    id: int
    import_id: int
    pay_period_id: int
    transaction_date: date
    transaction_time: str
    room_number: str | None
    guest_name: str | None
    opera_code: str
    opera_description: str
    reference_name: str | None
    detail_description: str | None
    debit: Decimal
    credit: Decimal
    amount: Decimal
    cash_id: str | None
    status: str
    employee_id: int | None
    employee_name: str | None = None
    earnings_code: str | None
    compensation_rule_id: int | None
    destination: str | None
    payroll_entry_id: int | None
    group_sales_event_id: int | None
    processed_at: datetime | None
    notes: str | None
    suggested_employee_ids: list[int] = Field(default_factory=list)


class OperaPayrollTransfer(BaseModel):
    transaction_ids: list[int] = Field(min_length=1, max_length=500)
    employee_id: int = Field(gt=0)
    earnings_code: str = Field(min_length=1, max_length=20)
    compensation_rule_id: int | None = Field(default=None, gt=0)
    notes: str | None = None


class OperaTransactionStatusUpdate(BaseModel):
    transaction_ids: list[int] = Field(min_length=1, max_length=500)
    status: Literal["pending", "ignored"]


class OperaGroupSalesPrepare(BaseModel):
    transaction_ids: list[int] = Field(min_length=1, max_length=500)


class OperaGroupSalesComplete(BaseModel):
    transaction_ids: list[int] = Field(min_length=1, max_length=500)
    group_sales_event_id: int = Field(gt=0)
