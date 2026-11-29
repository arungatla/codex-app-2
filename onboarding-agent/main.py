"""Trace-enabled onboarding copilot for the local People Ops dashboard."""

from __future__ import annotations

import json
import base64
import gzip
import os
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from agents import Agent, RunContextWrapper, function_tool
from pydantic import BaseModel, Field
from uipath.tracing import traced


PACKAGE_DATA_FILE = Path(__file__).resolve().parent / "data" / "new-hires.json"
DATA_FILE = Path(os.environ.get("ONBOARDING_DATA_FILE", str(PACKAGE_DATA_FILE)))
PACKAGE_COURSES_FILE = Path(__file__).resolve().parent / "data" / "learning-courses.json"
ACTIVITY_FILE = DATA_FILE.parent / "agent-activity.jsonl"


class Input(BaseModel):
    session_id: str = Field(description="Browser session ID used to correlate UiPath traces")
    selected_person_id: str = Field(description="Currently selected employee ID")
    directory_json: str = Field(default="", description="Current onboarding directory snapshot as JSON")
    learning_courses_json: str = Field(default="", description="Current learning course catalog as JSON")
    snapshot_gzip_base64: str = Field(default="", description="Compact gzip snapshot of the current directory and course catalog")


class Change(BaseModel):
    action: Literal["create_task", "assign_task", "assign_course"]
    person_id: str
    title: str
    description: str = ""
    category: str = "General"
    assignee: str = "Unassigned"
    due: str = "Before start"
    course_id: str = ""


class Output(BaseModel):
    result: str = Field(description="The assistant response shown in the onboarding workspace")
    changes: list[Change] = Field(default_factory=list, description="Confirmed checklist mutations, exactly matching tool results")


def normalize(value: str) -> str:
    return re.sub(r"\s+", " ", value.strip()).casefold()


def decode_snapshot(snapshot_gzip_base64: str) -> dict[str, Any]:
    packed = json.loads(gzip.decompress(base64.b64decode(snapshot_gzip_base64)).decode("utf-8"))
    people: list[dict[str, Any]] = []
    for row in packed.get("e", []):
        if not isinstance(row, list) or len(row) < 8:
            continue
        person = {
            "id": row[0], "name": row[1], "role": row[2], "department": row[3],
            "startDate": row[4], "location": row[5], "manager": row[6], "buddy": row[7],
            "tasks": [],
        }
        for index, task_row in enumerate(row[8] if len(row) > 8 and isinstance(row[8], list) else []):
            if not isinstance(task_row, list) or not task_row:
                continue
            title, description, category, assignee, due, status, *course_id = task_row
            category = category or "General"
            assignee = assignee or "Unassigned"
            person["tasks"].append({
                "id": f"snapshot-{person['id']}-{index + 1}",
                "title": title,
                "category": category,
                "assignee": assignee,
                "owner": f"{category} · {assignee}",
                "due": due or "",
                "status": status or "pending",
                "courseId": course_id[0] if course_id else "",
                "description": description or "",
            })
        people.append(person)
    courses: list[dict[str, Any]] = []
    for row in packed.get("c", []):
        if not isinstance(row, list) or len(row) < 7:
            continue
        course_id, title, category, provider, duration, description, level = row[:7]
        courses.append({
            "id": course_id, "title": title, "category": category, "provider": provider,
            "duration": duration, "description": description, "level": level,
        })
    return {"employees": people, "learningCourses": courses}


def read_directory(directory_json: str = "", snapshot_gzip_base64: str = "") -> dict[str, Any]:
    if directory_json:
        return json.loads(directory_json)
    if snapshot_gzip_base64:
        return decode_snapshot(snapshot_gzip_base64)
    return json.loads(DATA_FILE.read_text(encoding="utf-8"))


def read_courses(courses_json: str = "", snapshot_gzip_base64: str = "") -> list[dict[str, Any]]:
    if courses_json:
        return json.loads(courses_json)
    if snapshot_gzip_base64:
        return decode_snapshot(snapshot_gzip_base64).get("learningCourses", [])
    if PACKAGE_COURSES_FILE.exists():
        return json.loads(PACKAGE_COURSES_FILE.read_text(encoding="utf-8"))
    return []


def save_directory(data: dict[str, Any]) -> None:
    temporary = DATA_FILE.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(DATA_FILE)


def persist_context(context: Input, data: dict[str, Any]) -> None:
    if context.directory_json or context.snapshot_gzip_base64:
        context.directory_json = json.dumps(data, ensure_ascii=False)
        context.snapshot_gzip_base64 = ""
    else:
        save_directory(data)


@traced(
    name="onboarding_activity_event",
    span_type="tool",
    input_processor=lambda values: {
        "session_id": values.get("session_id"),
        "event": values.get("event"),
        "count": values.get("count", 1),
    },
    hide_output=True,
)
def record_activity(session_id: str, event: str, person_id: str, count: int = 1) -> None:
    """Write a redacted session event locally and emit a named UiPath trace span."""
    ACTIVITY_FILE.parent.mkdir(parents=True, exist_ok=True)
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "sessionId": session_id,
        "event": event,
        "personId": person_id,
        "count": count,
    }
    with ACTIVITY_FILE.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(entry, ensure_ascii=False) + "\n")


def resolve_people(query: str, selected_person_id: str, directory_json: str = "", snapshot_gzip_base64: str = "") -> tuple[list[dict[str, Any]], str]:
    people = read_directory(directory_json, snapshot_gzip_base64).get("employees", [])
    search = normalize(query)
    if not search:
        search = normalize(selected_person_id)

    if search in {"all", "everyone", "all teammates", "all employees", "the whole team"}:
        return people, "all"

    exact = [
        person for person in people
        if normalize(person.get("id", "")) == search or normalize(person.get("name", "")) == search
    ]
    if exact:
        return exact, "exact"

    groups = [
        person for person in people
        if normalize(person.get("department", "")) == search
        or normalize(person.get("role", "")) == search
    ]
    if groups:
        return groups, "group"

    partial = [
        person for person in people
        if search in normalize(person.get("name", ""))
        or search in normalize(person.get("id", ""))
        or search in normalize(person.get("department", ""))
        or search in normalize(person.get("role", ""))
    ]
    return partial, "partial"


def summarize_people(people: list[dict[str, Any]]) -> list[dict[str, str]]:
    return [
        {
            "id": person.get("id", ""),
            "name": person.get("name", ""),
            "role": person.get("role", ""),
            "department": person.get("department", ""),
            "startDate": person.get("startDate", ""),
            "manager": person.get("manager", ""),
            "buddy": person.get("buddy", ""),
        }
        for person in people
    ]


def resolve_assignee(query: str, directory_json: str = "", snapshot_gzip_base64: str = "") -> tuple[str | None, list[str]]:
    if not query.strip():
        return "Unassigned", []

    directory = read_directory(directory_json, snapshot_gzip_base64).get("employees", [])
    names: set[str] = set()
    for person in directory:
        for field in ("name", "manager", "buddy"):
            value = person.get(field)
            if value:
                names.add(value.strip())
        for task in person.get("tasks", []):
            assignee = task.get("assignee")
            if assignee:
                names.add(assignee.strip())
            owner = task.get("owner", "")
            if " · " in owner:
                names.add(owner.split(" · ", 1)[1].strip())

    search = normalize(query)
    exact = [name for name in sorted(names) if normalize(name) == search]
    if len(exact) == 1:
        return exact[0], []
    partial = [name for name in sorted(names) if search in normalize(name)]
    if len(partial) == 1:
        return partial[0], []
    return None, partial[:10]


@function_tool
def lookup_teammates(
    ctx: RunContextWrapper[Input], query: str = ""
) -> str:
    """Look up an employee by name or ID, or find people by exact team/department.

    Args:
        query: Person name, employee ID, exact department/role, or 'everyone'. Empty uses the selected person.
    """
    matches, kind = resolve_people(query, ctx.context.selected_person_id, ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    record_activity(ctx.context.session_id, "teammate_lookup", ctx.context.selected_person_id, len(matches))
    if kind == "partial" and len(matches) > 1:
        return json.dumps({"status": "ambiguous", "candidates": summarize_people(matches[:10])}, ensure_ascii=False)
    return json.dumps({"status": "found" if matches else "not_found", "matches": summarize_people(matches)}, ensure_ascii=False)


@function_tool
def list_onboarding_tasks(
    ctx: RunContextWrapper[Input], person_query: str = ""
) -> str:
    """Show onboarding task status for one employee, a department, or everyone.

    Args:
        person_query: Person name/ID, exact team or department, or 'everyone'. Empty uses the selected person.
    """
    matches, kind = resolve_people(person_query, ctx.context.selected_person_id, ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    if kind == "partial" and len(matches) > 1:
        return json.dumps({"status": "ambiguous", "candidates": summarize_people(matches[:10])}, ensure_ascii=False)
    tasks = [
        {
            "person": person.get("name"),
            "personId": person.get("id"),
            "title": task.get("title"),
            "status": task.get("status"),
            "assignee": task.get("assignee", task.get("owner", "Unassigned")),
            "due": task.get("due", ""),
        }
        for person in matches
        for task in person.get("tasks", [])
    ]
    record_activity(ctx.context.session_id, "task_status_lookup", ctx.context.selected_person_id, len(tasks))
    return json.dumps({"status": "found" if matches else "not_found", "people": summarize_people(matches), "tasks": tasks}, ensure_ascii=False)


@function_tool
def create_onboarding_task(
    ctx: RunContextWrapper[Input],
    person_query: str,
    title: str,
    description: str = "",
    assignee: str = "",
    due_date: str = "Before start",
    category: str = "General",
) -> str:
    """Create an onboarding task for a named employee, exact department, or explicitly requested whole team.

    Args:
        person_query: Employee name/ID, exact department/role, or 'everyone'/'all employees'.
        title: Short action title for the onboarding checklist.
        description: Helpful details about the task.
        assignee: Existing teammate or known manager/buddy/HR/IT contact; leave blank to create it unassigned.
        due_date: A simple deadline such as 'Before start', 'Today', or 'Day 1'.
        category: Checklist group such as 'IT & access', 'People ops', 'Team', or 'First day'.
    """
    title = title.strip()[:120]
    if not title:
        return json.dumps({"status": "error", "message": "A task title is required."})
    matches, kind = resolve_people(person_query, ctx.context.selected_person_id, ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    if kind == "partial" and len(matches) > 1:
        return json.dumps({"status": "ambiguous", "candidates": summarize_people(matches[:10])}, ensure_ascii=False)
    if not matches:
        return json.dumps({"status": "not_found", "message": "No matching teammate or exact department was found. Ask the user to choose someone from the directory."}, ensure_ascii=False)

    resolved_assignee, assignee_candidates = resolve_assignee(assignee, ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    if resolved_assignee is None:
        return json.dumps({"status": "assignee_not_found", "candidates": assignee_candidates}, ensure_ascii=False)

    data = read_directory(ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    selected_ids = {person.get("id") for person in matches}
    matches = [person for person in data.get("employees", []) if person.get("id") in selected_ids]
    created: list[dict[str, str]] = []
    already_present: list[str] = []
    for person in matches:
        if any(normalize(task.get("title", "")) == normalize(title) for task in person.get("tasks", [])):
            already_present.append(person.get("name", person.get("id", "")))
            continue
        owner_group = category if category else "General"
        task = {
            "id": f"task-{uuid.uuid4().hex[:10]}",
            "title": title,
            "description": description.strip()[:500],
            "category": category.strip()[:60] or "General",
            "owner": f"{owner_group} · {resolved_assignee}",
            "assignee": resolved_assignee,
            "due": due_date.strip()[:40] or "Before start",
            "status": "pending",
        }
        person.setdefault("tasks", []).append(task)
        created.append({
            "person": person.get("name", ""), "personId": person.get("id", ""), "taskId": task["id"],
            "title": task["title"], "description": task["description"], "category": task["category"],
            "assignee": task["assignee"], "due": task["due"],
        })

    if created:
        persist_context(ctx.context, data)
    record_activity(ctx.context.session_id, "task_created", ctx.context.selected_person_id, len(created))
    return json.dumps({"status": "created", "created": created, "alreadyPresent": already_present, "assignee": resolved_assignee}, ensure_ascii=False)


@function_tool
def assign_onboarding_task(
    ctx: RunContextWrapper[Input],
    person_query: str,
    task_query: str,
    assignee: str,
) -> str:
    """Assign an existing onboarding task to a known teammate, manager, buddy, HR, or IT contact.

    Args:
        person_query: Employee name/ID, exact department, or explicitly requested whole team.
        task_query: Exact or distinctive words from the task title.
        assignee: Existing teammate or known manager/buddy/HR/IT contact.
    """
    matches, kind = resolve_people(person_query, ctx.context.selected_person_id, ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    if kind == "partial" and len(matches) > 1:
        return json.dumps({"status": "ambiguous_person", "candidates": summarize_people(matches[:10])}, ensure_ascii=False)
    if not matches:
        return json.dumps({"status": "person_not_found"}, ensure_ascii=False)
    resolved_assignee, assignee_candidates = resolve_assignee(assignee, ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    if resolved_assignee is None:
        return json.dumps({"status": "assignee_not_found", "candidates": assignee_candidates}, ensure_ascii=False)

    data = read_directory(ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    selected_ids = {person.get("id") for person in matches}
    matches = [person for person in data.get("employees", []) if person.get("id") in selected_ids]
    updated: list[dict[str, str]] = []
    missing: list[str] = []
    ambiguous: dict[str, list[str]] = {}
    needle = normalize(task_query)
    for person in matches:
        tasks = person.get("tasks", [])
        exact = [task for task in tasks if normalize(task.get("title", "")) == needle]
        candidates = exact or [task for task in tasks if needle and needle in normalize(task.get("title", ""))]
        if len(candidates) > 1:
            ambiguous[person.get("name", "")] = [task.get("title", "") for task in candidates]
            continue
        if not candidates:
            missing.append(person.get("name", ""))
            continue
        task = candidates[0]
        task["assignee"] = resolved_assignee
        owner_group = task.get("owner", "Assigned").split(" · ", 1)[0]
        task["owner"] = f"{owner_group} · {resolved_assignee}"
        updated.append({
            "person": person.get("name", ""), "personId": person.get("id", ""),
            "task": task.get("title", ""), "taskId": task.get("id", ""),
            "assignee": resolved_assignee, "due": task.get("due", ""),
            "description": task.get("description", ""), "category": task.get("category", "General"),
        })

    if updated:
        persist_context(ctx.context, data)
    record_activity(ctx.context.session_id, "task_assigned", ctx.context.selected_person_id, len(updated))
    return json.dumps({"status": "assigned", "updated": updated, "missing": missing, "ambiguous": ambiguous}, ensure_ascii=False)


@function_tool
def list_learning_courses(
    ctx: RunContextWrapper[Input], query: str = ""
) -> str:
    """Search the company's learning catalog and summarize matching courses.

    Args:
        query: Optional course title, topic, or provider. Empty lists the catalog.
    """
    courses = read_courses(ctx.context.learning_courses_json, ctx.context.snapshot_gzip_base64)
    search = normalize(query)
    matches = [course for course in courses if not search or search in normalize(" ".join(str(course.get(key, "")) for key in ("id", "title", "description", "category", "provider")))]
    record_activity(ctx.context.session_id, "learning_courses_listed", ctx.context.selected_person_id, len(matches))
    return json.dumps({"status": "found" if matches else "not_found", "courses": matches[:20]}, ensure_ascii=False)


@function_tool
def assign_learning_course(
    ctx: RunContextWrapper[Input],
    person_query: str,
    course_query: str,
    due_date: str = "Day 30",
) -> str:
    """Assign a learning course to a named teammate, exact department, or explicitly requested whole team.

    Args:
        person_query: Employee name/ID, exact department/role, or 'everyone'/'all employees'.
        course_query: Course ID or distinctive words from its title.
        due_date: A simple deadline such as 'Day 30', 'Day 60', or a calendar date.
    """
    matches, kind = resolve_people(person_query, ctx.context.selected_person_id, ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    if kind == "partial" and len(matches) > 1:
        return json.dumps({"status": "ambiguous_person", "candidates": summarize_people(matches[:10])}, ensure_ascii=False)
    if not matches:
        return json.dumps({"status": "person_not_found"}, ensure_ascii=False)

    courses = read_courses(ctx.context.learning_courses_json, ctx.context.snapshot_gzip_base64)
    needle = normalize(course_query)
    exact = [course for course in courses if normalize(course.get("id", "")) == needle or normalize(course.get("title", "")) == needle]
    candidates = exact or [course for course in courses if needle and needle in normalize(" ".join(str(course.get(key, "")) for key in ("id", "title", "description", "category")))]
    if len(candidates) != 1:
        return json.dumps({
            "status": "ambiguous_course" if candidates else "course_not_found",
            "courses": candidates[:10] if candidates else courses[:20],
        }, ensure_ascii=False)
    course = candidates[0]

    data = read_directory(ctx.context.directory_json, ctx.context.snapshot_gzip_base64)
    selected_ids = {person.get("id") for person in matches}
    matches = [person for person in data.get("employees", []) if person.get("id") in selected_ids]
    assigned: list[dict[str, str]] = []
    already_present: list[str] = []
    for person in matches:
        existing = next((task for task in person.get("tasks", []) if task.get("courseId") == course.get("id")), None)
        if existing:
            already_present.append(person.get("name", person.get("id", "")))
            continue
        title = str(course.get("title", "Learning course"))[:120]
        category = "Learning & development"
        due = due_date.strip()[:40] or "Day 30"
        task = {
            "id": f"task-{uuid.uuid4().hex[:10]}",
            "title": title,
            "description": str(course.get("description", ""))[:500],
            "category": category,
            "owner": f"{category} · {person.get('name', 'Unassigned')}",
            "assignee": person.get("name", "Unassigned"),
            "due": due,
            "status": "pending",
            "courseId": course.get("id", ""),
        }
        person.setdefault("tasks", []).append(task)
        assigned.append({
            "person": person.get("name", ""), "personId": person.get("id", ""),
            "taskId": task["id"], "title": title, "description": task["description"],
            "category": category, "assignee": task["assignee"], "due": due,
            "courseId": course.get("id", ""), "provider": course.get("provider", ""),
        })

    if assigned:
        persist_context(ctx.context, data)
    record_activity(ctx.context.session_id, "learning_course_assigned", ctx.context.selected_person_id, len(assigned))
    return json.dumps({"status": "assigned", "course": course, "assigned": assigned, "alreadyPresent": already_present}, ensure_ascii=False)


def main() -> Agent[Input]:
    """Build the agent without opening any external client during project initialization."""
    api_key = os.environ.get("OPENAI_API_KEY", "")
    has_uipath_runtime = bool(os.environ.get("UIPATH_URL") or os.environ.get("UIPATH_ACCESS_TOKEN"))
    if not api_key and has_uipath_runtime:
        # Cloud jobs route through UiPath LLM Gateway, keeping provider keys out of the project.
        from agents.models import _openai_shared
        from uipath_openai_agents.chat import UiPathChatOpenAI
        from uipath_openai_agents.chat.supported_models import OpenAIModels

        model = OpenAIModels.gpt_4_1_2025_04_14
        client = UiPathChatOpenAI(model_name=model)
        _openai_shared.set_default_openai_client(client.async_client)
    else:
        model = os.environ.get("OPENAI_MODEL", "gpt-6.2-astra")
    return Agent[Input](
        name="new_hire_onboarding_copilot",
        model=model,
        output_type=Output,
        instructions=(
            "You are the New Hire Onboarding Copilot for People Operations. "
            "Use the tools to look up the current directory before answering questions about a person or team. "
            "The directory contains existing employees and their onboarding progress; never invent an employee. "
            "If a name is not found or several people match, ask the user to choose from the returned candidates. "
            "Use create_onboarding_task when the user clearly asks to create a checklist task. "
            "Use assign_onboarding_task only for an existing task; if the task is absent, offer to create it. "
            "Resolve the assignee from known company teammates or existing manager, buddy, HR, and IT names; "
            "never invent an assignee. For team-wide work, create or assign across a department only when the "
            "user names that department, and across everyone only when they explicitly say everyone/all. "
            "Use list_learning_courses for course questions and assign_learning_course to enroll people in a catalog course. "
            "Only assign a course that exists in the returned company catalog; ask the user to choose if a course is ambiguous. "
            "After a successful operation, report the exact person or group, task, and assignee. "
            "For every created or assigned task or course, fill Output.changes with the exact person_id, title, action, assignee, due date, category, description, and course_id when applicable returned by the tool; leave changes empty for read-only requests. "
            "Never claim an operation happened unless a tool confirms it. "
            "Keep responses clear and concise. Do not make legal, tax, payroll, benefits, or employment decisions; "
            "refer those questions to People Operations. Never request passwords, identity documents, or bank details."
        ),
        tools=[lookup_teammates, list_onboarding_tasks, create_onboarding_task, assign_onboarding_task, list_learning_courses, assign_learning_course],
    )
