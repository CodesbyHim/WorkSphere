"""Typed records, limits, and errors for version-one task/activity exports."""

from dataclasses import dataclass
from datetime import date, datetime
from typing import Generic, TypeAlias, TypeVar

EXPORT_FORMAT = "worksphere.task-activity-export"
EXPORT_VERSION = 1
TASK_STATUSES = frozenset({"TODO", "IN_PROGRESS", "IN_REVIEW", "DONE", "BLOCKED"})
ACTIVITY_KINDS = frozenset({"task.created", "task.updated"})
ACTOR_KINDS = frozenset({"member", "system"})


@dataclass(frozen=True, slots=True)
class ReaderLimits:
    max_record_bytes: int = 1024 * 1024
    max_input_bytes: int = 2 * 1024 * 1024 * 1024
    max_task_snapshots: int = 1_000_000
    max_activity_records: int = 10_000_000

    def __post_init__(self) -> None:
        for value in (
            self.max_record_bytes,
            self.max_input_bytes,
            self.max_task_snapshots,
            self.max_activity_records,
        ):
            if type(value) is not int or value < 1:
                raise ValueError("Reader limits must be positive integers")


DEFAULT_READER_LIMITS = ReaderLimits()
ValueT = TypeVar("ValueT")


class ExportReaderError(Exception):
    """A sanitized, stable export-processing failure."""

    code = "invalid_input"

    def __init__(self, message: str, *, line_number: int | None = None) -> None:
        self.line_number = line_number
        detail = (
            f"line {line_number}: {message}" if line_number is not None else message
        )
        super().__init__(detail)


class InvalidExportError(ExportReaderError):
    code = "invalid_input"


class UnsupportedContractError(ExportReaderError):
    code = "unsupported_contract"


class ResourceLimitError(ExportReaderError):
    code = "resource_limit"


class ProcessingError(ExportReaderError):
    code = "processing_failure"


class InputReadError(ProcessingError):
    code = "input_read_failure"


class TemporaryStorageError(ProcessingError):
    code = "temporary_storage_failure"


@dataclass(frozen=True, slots=True)
class ExportHeader:
    organization_id: str
    project_id: str | None
    period_start: datetime
    period_end: datetime
    as_of: datetime
    exported_at: datetime


@dataclass(frozen=True, slots=True)
class TaskSnapshot:
    organization_id: str
    project_id: str
    task_id: str
    version: int
    status: str
    due_on: date | None
    assignee_id: str | None
    created_at: datetime
    updated_at: datetime
    completed_at: datetime | None
    archived_at: datetime | None


@dataclass(frozen=True, slots=True)
class FieldChange(Generic[ValueT]):
    old: ValueT
    new: ValueT


@dataclass(frozen=True, slots=True)
class TaskCreatedDelta:
    task_id: str
    status: str
    assignee_id: str | None


@dataclass(frozen=True, slots=True)
class TaskUpdatedDelta:
    status: FieldChange[str] | None
    due_on: FieldChange[date | None] | None
    assignee_id: FieldChange[str | None] | None
    completed_at: FieldChange[datetime | None] | None


ActivityDelta: TypeAlias = TaskCreatedDelta | TaskUpdatedDelta


@dataclass(frozen=True, slots=True)
class ActivityRecord:
    organization_id: str
    project_id: str
    activity_id: str
    task_id: str
    occurred_at: datetime
    accepted_version: int
    actor_kind: str
    actor_member_id: str | None
    kind: str
    delta: ActivityDelta


ExportRecord: TypeAlias = ExportHeader | TaskSnapshot | ActivityRecord
