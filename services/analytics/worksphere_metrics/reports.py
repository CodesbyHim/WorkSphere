"""Deterministic JSON and CSV serializers for processed task activity reports."""

from __future__ import annotations

import csv
import json
from collections.abc import Iterable
from datetime import UTC, datetime
from decimal import Decimal
from typing import TextIO

from worksphere_metrics.processor import TaskActivityReport


def _json_text(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _timestamp(value: datetime) -> str:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("report timestamps must be timezone-aware")
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _throughput_text(report: TaskActivityReport) -> str:
    value = report.productivity.throughput_per_day
    if not isinstance(value, Decimal) or not value.is_finite():
        raise ValueError("report throughput must be a finite Decimal")
    if value.as_tuple().exponent != -6:
        raise ValueError("report throughput must have six decimal places")
    return format(value, "f")


def _write_fragment(stream: TextIO, value: object, indent: int) -> None:
    text = json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2)
    stream.write(text.replace("\n", "\n" + " " * indent))


def write_json_report(report: TaskActivityReport, stream: TextIO) -> None:
    """Write a version-one JSON report incrementally to a caller-owned text stream."""
    throughput = _throughput_text(report)
    stream.write('{\n  "version": ')
    stream.write(str(report.version))
    stream.write(',\n  "format": ')
    stream.write(_json_text(report.format))
    stream.write(',\n  "scope": ')
    _write_fragment(
        stream,
        {
            "organizationId": report.scope.organization_id,
            "projectId": report.scope.project_id,
        },
        2,
    )
    stream.write(',\n  "period": ')
    _write_fragment(
        stream,
        {
            "start": _timestamp(report.period.start),
            "end": _timestamp(report.period.end),
            "asOf": _timestamp(report.period.as_of),
        },
        2,
    )
    stream.write(',\n  "productivity": {\n')
    metrics = report.productivity
    stream.write(f'    "completedTaskCount": {metrics.completed_task_count},\n')
    stream.write(f'    "completionEventCount": {metrics.completion_event_count},\n')
    stream.write(f'    "reopenedTaskCount": {metrics.reopened_task_count},\n')
    stream.write(f'    "activeTaskCount": {metrics.active_task_count},\n')
    stream.write(f'    "throughputPerDay": {throughput}\n')
    overdue = report.overdue
    stream.write('  },\n  "overdue": {\n')
    stream.write(f'    "overdueTaskCount": {overdue.overdue_task_count},\n')
    stream.write(f'    "overdueTaskDays": {overdue.overdue_task_days},\n')
    stream.write('    "tasks": [')
    for index, task in enumerate(overdue.tasks):
        if index == 0:
            stream.write("\n")
        else:
            stream.write(",\n")
        stream.write(" " * 6)
        _write_fragment(
            stream,
            {
                "taskId": task.task_id,
                "projectId": task.project_id,
                "assigneeId": task.assignee_id,
                "dueOn": task.due_on.isoformat(),
                "daysOverdue": task.days_overdue,
            },
            6,
        )
    if overdue.tasks:
        stream.write("\n    ")
    stream.write(']\n  },\n  "input": ')
    counts = report.input
    _write_fragment(
        stream,
        {
            "taskSnapshotCount": counts.task_snapshot_count,
            "activityRecordCount": counts.activity_record_count,
            "archivedTaskSnapshotCount": counts.archived_task_snapshot_count,
            "archivedTaskActivityRecordCount": (
                counts.archived_task_activity_record_count
            ),
            "duplicateCount": counts.duplicate_count,
            "warningCount": counts.warning_count,
        },
        2,
    )
    stream.write("\n}\n")


def _safe_text(value: str | None) -> str | None:
    if value is not None and (
        value.startswith(("\t", "\r", "\n"))
        or value.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠"))
    ):
        return "'" + value
    return value


def _write_csv_row(
    writer: csv.writer,
    values: Iterable[str | int | None],
    text_columns: tuple[int, ...],
) -> None:
    row = list(values)
    for column in text_columns:
        value = row[column]
        if value is not None:
            row[column] = _safe_text(str(value))
    writer.writerow(row)


def write_csv_report(report: TaskActivityReport, stream: TextIO) -> None:
    """Write the single-table version-one CSV report to a caller-owned text stream."""
    throughput = _throughput_text(report)
    # CRLF tells csv.writer to quote fields containing either line-break character.
    writer = csv.writer(stream, lineterminator="\r\n")
    writer.writerow(
        (
            "rowType",
            "group",
            "name",
            "taskId",
            "projectId",
            "assigneeId",
            "dueOn",
            "daysOverdue",
            "value",
            "unit",
        )
    )

    metadata = (
        ("report", "version", report.version),
        ("report", "format", report.format),
        ("scope", "organizationId", report.scope.organization_id),
        ("scope", "projectId", report.scope.project_id),
        ("period", "start", _timestamp(report.period.start)),
        ("period", "end", _timestamp(report.period.end)),
        ("period", "asOf", _timestamp(report.period.as_of)),
    )
    for group, name, value in metadata:
        _write_csv_row(
            writer,
            ("metadata", group, name, None, None, None, None, None, value, None),
            (0, 1, 2) if name == "version" else (0, 1, 2, 8),
        )

    counts = report.input
    metric_rows = (
        ("input", "activityRecordCount", counts.activity_record_count, "activities"),
        (
            "input",
            "archivedTaskActivityRecordCount",
            counts.archived_task_activity_record_count,
            "activities",
        ),
        (
            "input",
            "archivedTaskSnapshotCount",
            counts.archived_task_snapshot_count,
            "tasks",
        ),
        ("input", "duplicateCount", counts.duplicate_count, "records"),
        ("input", "taskSnapshotCount", counts.task_snapshot_count, "tasks"),
        ("input", "warningCount", counts.warning_count, "warnings"),
        ("overdue", "overdueTaskCount", report.overdue.overdue_task_count, "tasks"),
        ("overdue", "overdueTaskDays", report.overdue.overdue_task_days, "task-days"),
        (
            "productivity",
            "activeTaskCount",
            report.productivity.active_task_count,
            "tasks",
        ),
        (
            "productivity",
            "completedTaskCount",
            report.productivity.completed_task_count,
            "tasks",
        ),
        (
            "productivity",
            "completionEventCount",
            report.productivity.completion_event_count,
            "events",
        ),
        (
            "productivity",
            "reopenedTaskCount",
            report.productivity.reopened_task_count,
            "tasks",
        ),
        ("productivity", "throughputPerDay", throughput, "tasks/day"),
    )
    for group, name, value, unit in metric_rows:
        _write_csv_row(
            writer,
            ("metric", group, name, None, None, None, None, None, value, unit),
            (0, 1, 2, 9),
        )

    for task in report.overdue.tasks:
        _write_csv_row(
            writer,
            (
                "overdue_task",
                "overdue",
                None,
                task.task_id,
                task.project_id,
                task.assignee_id,
                task.due_on.isoformat(),
                task.days_overdue,
                None,
                None,
            ),
            (0, 1, 3, 4, 5, 6),
        )


__all__ = ["write_csv_report", "write_json_report"]
