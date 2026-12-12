"""Incremental productivity and current overdue metrics for task exports."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from typing import BinaryIO

from worksphere_metrics.export_contract import (
    DEFAULT_READER_LIMITS,
    ExportHeader,
    ExportRecord,
    ProcessingError,
    ReaderLimits,
    TaskSnapshot,
    TaskUpdatedDelta,
)
from worksphere_metrics.export_reader import open_export

REPORT_VERSION = 1
REPORT_FORMAT = "worksphere.task-activity-report"
_MICROSECONDS_PER_DAY = 86_400_000_000
_THROUGHPUT_SCALE = 1_000_000
_ARCHIVED = 1
_ACTIVE = 2
_COMPLETED = 4
_REOPENED = 8


@dataclass(frozen=True, slots=True)
class ReportScope:
    organization_id: str
    project_id: str | None


@dataclass(frozen=True, slots=True)
class ReportPeriod:
    start: datetime
    end: datetime
    as_of: datetime


@dataclass(frozen=True, slots=True)
class ProductivityMetrics:
    completed_task_count: int
    completion_event_count: int
    reopened_task_count: int
    active_task_count: int
    throughput_per_day: Decimal


@dataclass(frozen=True, slots=True)
class OverdueTaskDetail:
    task_id: str
    project_id: str
    assignee_id: str | None
    due_on: date
    days_overdue: int


@dataclass(frozen=True, slots=True)
class OverdueMetrics:
    overdue_task_count: int
    overdue_task_days: int
    tasks: tuple[OverdueTaskDetail, ...]


@dataclass(frozen=True, slots=True)
class InputProcessingCounts:
    task_snapshot_count: int
    activity_record_count: int
    archived_task_snapshot_count: int
    archived_task_activity_record_count: int
    duplicate_count: int
    warning_count: int


@dataclass(frozen=True, slots=True)
class TaskActivityReport:
    version: int
    format: str
    scope: ReportScope
    period: ReportPeriod
    productivity: ProductivityMetrics
    overdue: OverdueMetrics
    input: InputProcessingCounts


def _is_in_period(occurred_at: datetime, header: ExportHeader) -> bool:
    return header.period_start <= occurred_at < header.period_end


def _has_allowlisted_update(delta: TaskUpdatedDelta) -> bool:
    return any(
        change is not None
        for change in (
            delta.status,
            delta.due_on,
            delta.assignee_id,
            delta.completed_at,
        )
    )


def _throughput(completed_task_count: int, start: datetime, end: datetime) -> Decimal:
    duration = end - start
    duration_microseconds = (
        duration.days * 86_400 + duration.seconds
    ) * 1_000_000 + duration.microseconds
    if duration_microseconds <= 0:
        raise ProcessingError("reporting period duration must be positive")
    scaled, remainder = divmod(
        completed_task_count * _MICROSECONDS_PER_DAY * _THROUGHPUT_SCALE,
        duration_microseconds,
    )
    # Round the exact rational to six places, independently of the caller's Decimal context.
    halfway = remainder * 2
    if halfway > duration_microseconds or (
        halfway == duration_microseconds and scaled % 2
    ):
        scaled += 1
    whole, fraction = divmod(scaled, _THROUGHPUT_SCALE)
    return Decimal(f"{whole}.{fraction:06}")


def _build_report(records: Iterator[ExportRecord]) -> TaskActivityReport:
    header: ExportHeader | None = None
    task_flags: dict[str, int] = {}
    overdue_tasks: list[OverdueTaskDetail] = []
    task_snapshot_count = 0
    activity_record_count = 0
    archived_task_snapshot_count = 0
    archived_task_activity_record_count = 0
    completion_event_count = 0

    for record in records:
        if isinstance(record, ExportHeader):
            header = record
            continue

        if isinstance(record, TaskSnapshot):
            if header is None:
                raise ProcessingError("validated export is missing its header")
            task_snapshot_count += 1
            flags = _ARCHIVED if record.archived_at is not None else 0
            task_flags[record.task_id] = flags
            if flags & _ARCHIVED:
                archived_task_snapshot_count += 1

            observation_date = header.as_of.date()
            if (
                record.due_on is not None
                and record.due_on < observation_date
                and record.status != "DONE"
                and not flags & _ARCHIVED
            ):
                overdue_tasks.append(
                    OverdueTaskDetail(
                        task_id=record.task_id,
                        project_id=record.project_id,
                        assignee_id=record.assignee_id,
                        due_on=record.due_on,
                        days_overdue=(observation_date - record.due_on).days,
                    )
                )
            continue

        if header is None:
            raise ProcessingError("validated export is missing its header")
        activity_record_count += 1
        if record.task_id not in task_flags:
            raise ProcessingError("validated activity has no task state")
        flags = task_flags[record.task_id]
        if flags & _ARCHIVED:
            archived_task_activity_record_count += 1

        if not _is_in_period(record.occurred_at, header):
            continue
        if record.kind == "task.created":
            task_flags[record.task_id] = flags | _ACTIVE
            continue
        if not isinstance(record.delta, TaskUpdatedDelta):
            raise ProcessingError("validated task update has an invalid delta")
        if not _has_allowlisted_update(record.delta):
            continue

        flags |= _ACTIVE
        status_change = record.delta.status
        if status_change is not None:
            if status_change.old != "DONE" and status_change.new == "DONE":
                completion_event_count += 1
                flags |= _COMPLETED
            elif status_change.old == "DONE" and status_change.new != "DONE":
                flags |= _REOPENED
        task_flags[record.task_id] = flags

    if header is None:
        raise ProcessingError("validated export is missing its header")

    completed_task_count = sum(
        bool(flags & _COMPLETED) for flags in task_flags.values()
    )
    reopened_task_count = sum(bool(flags & _REOPENED) for flags in task_flags.values())
    active_task_count = sum(bool(flags & _ACTIVE) for flags in task_flags.values())

    overdue_tasks.sort(key=lambda task: (task.due_on, task.project_id, task.task_id))
    overdue_task_days = sum(task.days_overdue for task in overdue_tasks)
    productivity = ProductivityMetrics(
        completed_task_count=completed_task_count,
        completion_event_count=completion_event_count,
        reopened_task_count=reopened_task_count,
        active_task_count=active_task_count,
        throughput_per_day=_throughput(
            completed_task_count,
            header.period_start,
            header.period_end,
        ),
    )
    overdue = OverdueMetrics(
        overdue_task_count=len(overdue_tasks),
        overdue_task_days=overdue_task_days,
        tasks=tuple(overdue_tasks),
    )
    input_counts = InputProcessingCounts(
        task_snapshot_count=task_snapshot_count,
        activity_record_count=activity_record_count,
        archived_task_snapshot_count=archived_task_snapshot_count,
        archived_task_activity_record_count=archived_task_activity_record_count,
        duplicate_count=0,
        warning_count=0,
    )
    return TaskActivityReport(
        version=REPORT_VERSION,
        format=REPORT_FORMAT,
        scope=ReportScope(
            organization_id=header.organization_id,
            project_id=header.project_id,
        ),
        period=ReportPeriod(
            start=header.period_start,
            end=header.period_end,
            as_of=header.as_of,
        ),
        productivity=productivity,
        overdue=overdue,
        input=input_counts,
    )


def process_export(
    stream: BinaryIO,
    *,
    limits: ReaderLimits = DEFAULT_READER_LIMITS,
) -> TaskActivityReport:
    """Validate and process one export without retaining its activity records."""
    with open_export(stream, limits=limits) as records:
        return _build_report(records)


__all__ = [
    "InputProcessingCounts",
    "OverdueMetrics",
    "OverdueTaskDetail",
    "ProductivityMetrics",
    "ReportPeriod",
    "ReportScope",
    "TaskActivityReport",
    "process_export",
]
