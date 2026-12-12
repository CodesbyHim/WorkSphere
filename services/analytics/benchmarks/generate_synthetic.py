"""Generate deterministic synthetic version-one task/activity JSONL exports."""

from __future__ import annotations

import argparse
import json
import random
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TextIO

from worksphere_metrics.export_contract import (
    DEFAULT_READER_LIMITS,
    EXPORT_FORMAT,
    EXPORT_VERSION,
)

_NAMESPACE = uuid.UUID("8d0a3f1d-9f3f-4f0d-a3e5-51df3121f9a2")
_ORG_ID = uuid.UUID("10000000-0000-4000-8000-000000000001")


def _uuid(kind: str, index: int | str) -> str:
    return str(uuid.uuid5(_NAMESPACE, f"{kind}:{index}"))


def _timestamp(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def validate_arguments(
    *,
    seed: int,
    task_count: int,
    activity_count: int,
    project_count: int,
    assignee_count: int,
    completion_frequency: float,
    reopening_frequency: float,
) -> None:
    if not 1 <= task_count <= DEFAULT_READER_LIMITS.max_task_snapshots:
        raise ValueError("task count must be within the export limits")
    if not task_count <= activity_count <= DEFAULT_READER_LIMITS.max_activity_records:
        raise ValueError(
            "activity count must cover all tasks and fit the export limits"
        )
    if project_count < 1:
        raise ValueError("project count must be positive")
    if assignee_count < 1:
        raise ValueError("assignee count must be positive")
    if not 0.0 <= completion_frequency <= 1.0:
        raise ValueError("completion frequency must be between zero and one")
    if not 0.0 <= reopening_frequency <= 1.0:
        raise ValueError("reopening frequency must be between zero and one")
    if type(seed) is not int:
        raise ValueError("seed must be an integer")


def iter_synthetic_records(
    *,
    seed: int,
    task_count: int,
    activity_count: int,
    project_count: int,
    assignee_count: int,
    completion_frequency: float = 0.20,
    reopening_frequency: float = 0.10,
) -> Iterator[dict[str, object]]:
    validate_arguments(
        seed=seed,
        task_count=task_count,
        activity_count=activity_count,
        project_count=project_count,
        assignee_count=assignee_count,
        completion_frequency=completion_frequency,
        reopening_frequency=reopening_frequency,
    )
    rng = random.Random(seed)
    period_start = datetime(2027, 1, 1, tzinfo=UTC)
    period_end = datetime(2027, 2, 1, tzinfo=UTC)
    as_of = datetime(2027, 2, 2, tzinfo=UTC)
    exported_at = as_of
    projects = [_uuid("project", index) for index in range(project_count)]
    assignees = [_uuid("assignee", index) for index in range(assignee_count)]
    members = [_uuid("member", index) for index in range(assignee_count)]
    organization_id = str(_ORG_ID)

    yield {
        "recordType": "header",
        "format": EXPORT_FORMAT,
        "version": EXPORT_VERSION,
        "organizationId": organization_id,
        "projectId": None,
        "periodStart": _timestamp(period_start),
        "periodEnd": _timestamp(period_end),
        "asOf": _timestamp(as_of),
        "exportedAt": _timestamp(exported_at),
    }

    activity_plan: list[tuple[datetime, str, dict[str, object]]] = []
    extras, remainder = divmod(activity_count - task_count, task_count)
    for task_index in range(task_count):
        version_count = 1 + extras + (1 if task_index < remainder else 0)
        task_id = _uuid("task", task_index)
        project_id = projects[rng.randrange(project_count)]
        assignee_id = (
            assignees[rng.randrange(assignee_count)] if rng.random() < 0.82 else None
        )

        due_kind = rng.randrange(12)
        if due_kind == 0:
            due_on = None
        elif due_kind == 1:
            due_on = "2027-02-02"
        elif due_kind < 6:
            due_on = (
                (period_start + timedelta(days=rng.randrange(31))).date().isoformat()
            )
        else:
            due_on = "2027-02-15"

        archived_at = _timestamp(as_of) if task_index % 17 == 0 else None
        status = "TODO"
        completed_at: str | None = None
        created_at = period_start - timedelta(days=task_index % 3)
        last_activity = period_end - timedelta(days=task_index % 5)
        updated_at = created_at

        for version in range(1, version_count + 1):
            if version == 1:
                kind = "task.created"
                delta: dict[str, object] = {
                    "taskId": task_id,
                    "status": status,
                    "assigneeId": assignee_id,
                }
            else:
                kind = "task.updated"
                updated_at = created_at + (last_activity - created_at) * (
                    version - 1
                ) / (version_count - 1)
                old_status, old_completed_at = status, completed_at
                roll = rng.random()
                if status == "DONE":
                    if roll < reopening_frequency:
                        status = rng.choice(("TODO", "IN_PROGRESS", "BLOCKED"))
                        completed_at = None
                elif roll < completion_frequency:
                    status = "DONE"
                    completed_at = _timestamp(updated_at)
                else:
                    status = rng.choice(
                        [
                            candidate
                            for candidate in (
                                "TODO",
                                "IN_PROGRESS",
                                "IN_REVIEW",
                                "BLOCKED",
                            )
                            if candidate != status
                        ]
                    )
                delta = {}
                if status != old_status:
                    delta = {
                        "status": {"old": old_status, "new": status},
                        "completedAt": {"old": old_completed_at, "new": completed_at},
                    }

            activity_id = _uuid("activity", f"{task_index}:{version}")
            activity_plan.append(
                (
                    updated_at,
                    activity_id,
                    {
                        "recordType": "activity",
                        "organizationId": organization_id,
                        "projectId": project_id,
                        "activityId": activity_id,
                        "taskId": task_id,
                        "occurredAt": _timestamp(updated_at),
                        "acceptedVersion": version,
                        "actorKind": "member",
                        "actorMemberId": members[task_index % assignee_count],
                        "kind": kind,
                        "delta": delta,
                    },
                )
            )

        yield {
            "recordType": "task",
            "organizationId": organization_id,
            "projectId": project_id,
            "taskId": task_id,
            "version": version_count,
            "status": status,
            "dueOn": due_on,
            "assigneeId": assignee_id,
            "createdAt": _timestamp(created_at),
            "updatedAt": _timestamp(updated_at),
            "completedAt": completed_at,
            "archivedAt": archived_at,
        }

    activity_plan.sort(key=lambda item: item[:2])
    for _, _, activity in activity_plan:
        yield activity


def generate_export(
    path: Path,
    *,
    seed: int,
    task_count: int,
    activity_count: int,
    project_count: int,
    assignee_count: int,
    completion_frequency: float = 0.20,
    reopening_frequency: float = 0.10,
) -> None:
    options = dict(
        seed=seed,
        task_count=task_count,
        activity_count=activity_count,
        project_count=project_count,
        assignee_count=assignee_count,
        completion_frequency=completion_frequency,
        reopening_frequency=reopening_frequency,
    )
    validate_arguments(**options)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as stream:
        write_synthetic_export(stream, **options)


def write_synthetic_export(stream: TextIO, **kwargs: object) -> None:
    for record in iter_synthetic_records(**kwargs):
        stream.write(json.dumps(record, separators=(",", ":"), ensure_ascii=False))
        stream.write("\n")


def _argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Generate a synthetic task export")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--seed", type=int, default=202703)
    parser.add_argument("--tasks", type=int, default=1000)
    parser.add_argument("--activities", type=int, default=10_000)
    parser.add_argument("--projects", type=int, default=20)
    parser.add_argument("--assignees", type=int, default=100)
    parser.add_argument("--completion-frequency", type=float, default=0.20)
    parser.add_argument("--reopening-frequency", type=float, default=0.10)
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _argument_parser().parse_args(argv)
    try:
        generate_export(
            arguments.output,
            seed=arguments.seed,
            task_count=arguments.tasks,
            activity_count=arguments.activities,
            project_count=arguments.projects,
            assignee_count=arguments.assignees,
            completion_frequency=arguments.completion_frequency,
            reopening_frequency=arguments.reopening_frequency,
        )
    except ValueError as error:
        raise SystemExit(str(error)) from error
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
