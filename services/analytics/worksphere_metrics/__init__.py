"""Reusable, dependency-free project metrics calculations."""

from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from statistics import median


def utc_date(value: datetime) -> str:
    return value.astimezone(UTC).date().isoformat()


def project_metrics(
    *,
    organization_id: str,
    project_id: str,
    as_of: datetime,
    tasks: Iterable[Mapping[str, object]],
    computed_at: datetime | None = None,
) -> dict[str, object]:
    rows = list(tasks)
    total = len(rows)
    distribution = {
        "TODO": 0,
        "IN_PROGRESS": 0,
        "IN_REVIEW": 0,
        "DONE": 0,
        "BLOCKED": 0,
    }
    overdue = 0
    workload: dict[str, dict[str, int]] = {}
    unassigned = {"open": 0, "overdue": 0}
    cycle_samples: list[float] = []
    missing_history = 0
    completed = 0
    on_time = 0
    late = 0
    without_due = 0
    observation_date = as_of.astimezone(UTC).date()

    for task in rows:
        status = str(task["status"])
        distribution[status] = distribution.get(status, 0) + 1
        due = task.get("dueOn")
        completed_at = task.get("completedAt")
        is_done = status == "DONE"
        is_open = not is_done

        if is_open and isinstance(due, datetime):
            if due.astimezone(UTC).date() < observation_date:
                overdue += 1

        assignee = task.get("assigneeId")
        key = assignee if isinstance(assignee, str) else None
        if is_open:
            if key is None:
                unassigned["open"] += 1
            else:
                bucket = workload.setdefault(key, {"open": 0, "overdue": 0})
                bucket["open"] += 1
            if (
                isinstance(due, datetime)
                and due.astimezone(UTC).date() < observation_date
            ):
                if key is None:
                    unassigned["overdue"] += 1
                else:
                    workload[key]["overdue"] += 1

        first_in_progress = task.get("firstInProgressAt")
        if (
            is_done
            and isinstance(completed_at, datetime)
            and isinstance(first_in_progress, datetime)
        ):
            first = first_in_progress.astimezone(UTC)
            completion = completed_at.astimezone(UTC)
            if first <= completion:
                cycle_samples.append((completion - first).total_seconds())
            else:
                missing_history += 1
        elif is_done:
            missing_history += 1

        if is_done:
            completed += 1
            if due is None:
                without_due += 1
            elif isinstance(due, datetime) and isinstance(completed_at, datetime):
                if completed_at.astimezone(UTC).date() <= due.astimezone(UTC).date():
                    on_time += 1
                else:
                    late += 1

    completion_pct = (distribution["DONE"] / total * 100) if total else None
    cycle_count = len(cycle_samples)
    mean = (sum(cycle_samples) / cycle_count) if cycle_count else None
    cycle_median = median(cycle_samples) if cycle_samples else None
    with_due = on_time + late

    return {
        "version": 1,
        "organizationId": organization_id,
        "projectId": project_id,
        "asOf": as_of.isoformat().replace("+00:00", "Z"),
        "computedAt": (computed_at or datetime.now(UTC))
        .isoformat()
        .replace("+00:00", "Z"),
        "health": {
            "completionPercentage": completion_pct,
            "statusDistribution": distribution,
            "overdueIncomplete": overdue,
            "taskCount": total,
            "observationDate": observation_date.isoformat(),
        },
        "workload": {
            "byAssignee": [
                {
                    "assigneeId": member_id,
                    "open": counts["open"],
                    "overdue": counts["overdue"],
                }
                for member_id, counts in sorted(workload.items())
            ],
            "unassigned": unassigned,
        },
        "cycleTime": {
            "count": cycle_count,
            "missingHistoryCount": missing_history,
            "meanSeconds": mean,
            "medianSeconds": cycle_median,
            "unit": "seconds",
        },
        "delivery": {
            "completedCount": completed,
            "onTimeCount": on_time,
            "lateCount": late,
            "withoutDueDateCount": without_due,
            "onTimeRate": (on_time / with_due) if with_due else None,
            "lateRate": (late / with_due) if with_due else None,
            "observationPeriod": {"asOf": as_of.isoformat().replace("+00:00", "Z")},
        },
    }
