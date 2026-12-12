import csv
import io
import json
from dataclasses import replace
from datetime import UTC, date, datetime
from decimal import Decimal

import pytest

from worksphere_metrics.processor import (
    OverdueMetrics,
    OverdueTaskDetail,
    ReportPeriod,
    ReportScope,
    TaskActivityReport,
    process_export,
)
from worksphere_metrics.reports import write_csv_report, write_json_report

ORG_ID = "00000000-0000-4000-8000-000000000001"
PROJECT_A = "00000000-0000-4000-8000-000000000002"
PROJECT_B = "00000000-0000-4000-8000-000000000003"
TASK_A = "00000000-0000-4000-8000-000000000004"
TASK_B = "00000000-0000-4000-8000-000000000005"
TASK_ARCHIVED = "00000000-0000-4000-8000-000000000006"
MEMBER_ID = "00000000-0000-4000-8000-000000000007"
ACTIVITY_ID = "00000000-0000-4000-8000-000000000008"


def export_payload() -> bytes:
    header = {
        "recordType": "header",
        "format": "worksphere.task-activity-export",
        "version": 1,
        "organizationId": ORG_ID,
        "projectId": None,
        "periodStart": "2027-01-01T00:00:00+00:00",
        "periodEnd": "2027-01-02T00:00:00Z",
        "asOf": "2027-01-05T05:30:00+05:30",
        "exportedAt": "2027-01-05T00:00:00Z",
    }

    def task(
        task_id: str,
        project_id: str,
        due_on: str,
        assignee_id: str | None,
        *,
        archived_at: str | None = None,
    ) -> dict[str, object]:
        return {
            "recordType": "task",
            "organizationId": ORG_ID,
            "projectId": project_id,
            "taskId": task_id,
            "version": 1,
            "status": "TODO",
            "dueOn": due_on,
            "assigneeId": assignee_id,
            "createdAt": "2026-12-01T00:00:00Z",
            "updatedAt": "2027-01-01T00:00:00Z",
            "completedAt": None,
            "archivedAt": archived_at,
        }

    records: list[dict[str, object]] = [
        header,
        task(TASK_A, PROJECT_A, "2027-01-01", None),
        task(TASK_B, PROJECT_B, "2027-01-02", MEMBER_ID),
        task(
            TASK_ARCHIVED,
            PROJECT_A,
            "2027-01-01",
            None,
            archived_at="2027-01-03T00:00:00Z",
        ),
        {
            "recordType": "activity",
            "organizationId": ORG_ID,
            "projectId": PROJECT_A,
            "activityId": ACTIVITY_ID,
            "taskId": TASK_ARCHIVED,
            "occurredAt": "2027-01-01T12:00:00Z",
            "acceptedVersion": 1,
            "actorKind": "member",
            "actorMemberId": MEMBER_ID,
            "kind": "task.created",
            "delta": {
                "taskId": TASK_ARCHIVED,
                "status": "TODO",
                "assigneeId": None,
            },
        },
    ]
    return b"".join(
        json.dumps(record, separators=(",", ":")).encode("utf-8") + b"\n"
        for record in records
    )


def processed_report() -> TaskActivityReport:
    return process_export(io.BytesIO(export_payload()))


def write_json(report: TaskActivityReport) -> str:
    stream = io.StringIO()
    write_json_report(report, stream)
    return stream.getvalue()


def write_csv(report: TaskActivityReport) -> str:
    stream = io.StringIO(newline="")
    write_csv_report(report, stream)
    return stream.getvalue()


def test_json_report_matches_independent_expected_values_and_order() -> None:
    report = processed_report()
    text = write_json(report)
    assert text == write_json(report)
    result = json.loads(text)

    assert result == {
        "version": 1,
        "format": "worksphere.task-activity-report",
        "scope": {"organizationId": ORG_ID, "projectId": None},
        "period": {
            "start": "2027-01-01T00:00:00Z",
            "end": "2027-01-02T00:00:00Z",
            "asOf": "2027-01-05T00:00:00Z",
        },
        "productivity": {
            "completedTaskCount": 0,
            "completionEventCount": 0,
            "reopenedTaskCount": 0,
            "activeTaskCount": 1,
            "throughputPerDay": 0.0,
        },
        "overdue": {
            "overdueTaskCount": 2,
            "overdueTaskDays": 7,
            "tasks": [
                {
                    "taskId": TASK_A,
                    "projectId": PROJECT_A,
                    "assigneeId": None,
                    "dueOn": "2027-01-01",
                    "daysOverdue": 4,
                },
                {
                    "taskId": TASK_B,
                    "projectId": PROJECT_B,
                    "assigneeId": MEMBER_ID,
                    "dueOn": "2027-01-02",
                    "daysOverdue": 3,
                },
            ],
        },
        "input": {
            "taskSnapshotCount": 3,
            "activityRecordCount": 1,
            "archivedTaskSnapshotCount": 1,
            "archivedTaskActivityRecordCount": 1,
            "duplicateCount": 0,
            "warningCount": 0,
        },
    }
    assert '"throughputPerDay": 0.000000' in text
    assert text.index('"version"') < text.index('"format"') < text.index('"scope"')
    assert text.endswith("\n")


def test_csv_is_deterministic_and_equivalent_to_json_report() -> None:
    report = processed_report()
    text = write_csv(report)
    assert text == write_csv(report)
    rows = list(csv.reader(io.StringIO(text, newline="")))

    assert rows[0] == [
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
    ]
    metadata = {row[2]: row[8] for row in rows if row[0] == "metadata"}
    metrics = {(row[1], row[2]): (row[8], row[9]) for row in rows if row[0] == "metric"}
    details = [
        {
            "taskId": row[3],
            "projectId": row[4],
            "assigneeId": row[5] or None,
            "dueOn": row[6],
            "daysOverdue": int(row[7]),
        }
        for row in rows
        if row[0] == "overdue_task"
    ]

    assert metadata == {
        "version": "1",
        "format": "worksphere.task-activity-report",
        "organizationId": ORG_ID,
        "projectId": "",
        "start": "2027-01-01T00:00:00Z",
        "end": "2027-01-02T00:00:00Z",
        "asOf": "2027-01-05T00:00:00Z",
    }
    assert metrics[("productivity", "throughputPerDay")] == ("0.000000", "tasks/day")
    assert metrics[("overdue", "overdueTaskDays")] == ("7", "task-days")
    assert metrics[("input", "archivedTaskActivityRecordCount")] == (
        "1",
        "activities",
    )
    assert details == [
        {
            "taskId": TASK_A,
            "projectId": PROJECT_A,
            "assigneeId": None,
            "dueOn": "2027-01-01",
            "daysOverdue": 4,
        },
        {
            "taskId": TASK_B,
            "projectId": PROJECT_B,
            "assigneeId": MEMBER_ID,
            "dueOn": "2027-01-02",
            "daysOverdue": 3,
        },
    ]
    assert rows.index(
        next(
            row for row in rows if row[:3] == ["metric", "input", "activityRecordCount"]
        )
    ) < rows.index(
        next(
            row for row in rows if row[:3] == ["metric", "overdue", "overdueTaskCount"]
        )
    )


def test_empty_report_has_nulls_and_exact_zero_decimal_precision() -> None:
    report = process_export(
        io.BytesIO(
            b'{"recordType":"header","format":"worksphere.task-activity-export",'
            b'"version":1,"organizationId":"' + ORG_ID.encode() + b'",'
            b'"projectId":null,"periodStart":"2027-01-01T00:00:00Z",'
            b'"periodEnd":"2027-01-02T00:00:00Z",'
            b'"asOf":"2027-01-02T00:00:00Z",'
            b'"exportedAt":"2027-01-02T00:00:00Z"}\n'
        )
    )
    text = write_json(report)
    assert json.loads(text)["overdue"]["tasks"] == []
    assert '"projectId": null' in text
    assert '"throughputPerDay": 0.000000' in text
    assert report.overdue.tasks == ()


def test_csv_formula_protection_does_not_change_numeric_values() -> None:
    report = processed_report()
    dangerous = replace(
        report,
        format='=HYPERLINK("bad")',
        scope=ReportScope(organization_id="+SUM(1,1)", project_id="\t＝1+1"),
        overdue=OverdueMetrics(
            overdue_task_count=1,
            overdue_task_days=-3,
            tasks=(
                OverdueTaskDetail(
                    task_id="@SUM(1,1)",
                    project_id="-project",
                    assignee_id=" =member\rsecond line",
                    due_on=date(2027, 1, 1),
                    days_overdue=-3,
                ),
            ),
        ),
        period=ReportPeriod(
            start=datetime(2027, 1, 1, tzinfo=UTC),
            end=datetime(2027, 1, 2, tzinfo=UTC),
            as_of=datetime(2027, 1, 5, tzinfo=UTC),
        ),
    )

    rows = list(csv.reader(io.StringIO(write_csv(dangerous))))
    assert rows[2][8] == '\'=HYPERLINK("bad")'
    assert rows[3][8] == "'+SUM(1,1)"
    assert rows[4][8] == "'\t＝1+1"
    detail = next(row for row in rows if row[0] == "overdue_task")
    assert detail[3:7] == [
        "'@SUM(1,1)",
        "'-project",
        "' =member\rsecond line",
        "2027-01-01",
    ]
    assert detail[7] == "-3"
    assert next(row for row in rows if row[2] == "overdueTaskDays")[8] == "-3"


def test_json_rejects_nonfinite_or_wrong_precision_decimal() -> None:
    report = processed_report()
    invalid_values = (
        (Decimal("NaN"), "finite Decimal"),
        (Decimal("Infinity"), "finite Decimal"),
        (Decimal("0.1"), "six decimal places"),
    )
    for value, error_message in invalid_values:
        invalid_report = replace(
            report,
            productivity=replace(
                report.productivity,
                throughput_per_day=value,
            ),
        )
        with pytest.raises(ValueError, match=error_message):
            write_json_report(invalid_report, io.StringIO())
