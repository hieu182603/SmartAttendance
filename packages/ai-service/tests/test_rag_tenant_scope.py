"""Chatbot tenant isolation and RBAC-precedence tests.

Covers two critical review findings:
- chatbot queries were not limited to the caller's company (cross-company leak);
- LLM-generated params could overwrite the RBAC ``userId`` filter, so an employee
  could read another person's attendance or requests.
"""

import os
import sys
import types

import pytest
from bson import ObjectId

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

# The RAG package imports the LLM usage tracker (LangChain etc.). These tests only
# exercise query building, so stub it when the heavy dependencies are absent.
try:  # pragma: no cover - depends on the environment
    import app.services.usage_tracker  # noqa: F401
except Exception:  # pragma: no cover
    stub = types.ModuleType("app.services.usage_tracker")

    async def invoke_llm_with_usage(*_args, **_kwargs):
        raise RuntimeError("LLM not available in tests")

    stub.invoke_llm_with_usage = invoke_llm_with_usage
    sys.modules["app.services.usage_tracker"] = stub

from app.services.rag.query_handlers.base import BaseQueryHandler  # noqa: E402
from app.services.rag.query_generators.dynamic_query import DynamicQueryExecutor  # noqa: E402
from app.services.rag.tenant_scope import (  # noqa: E402
    build_tenant_clause,
    set_tenant_scope,
)

COMPANY_A = ObjectId()
COMPANY_B = ObjectId()
ALICE = ObjectId()  # company A
BOB = ObjectId()  # company A
CAROL = ObjectId()  # company B

USERS = [
    {"_id": ALICE, "name": "Alice", "companyId": COMPANY_A, "isActive": True},
    {"_id": BOB, "name": "Bob", "companyId": COMPANY_A, "isActive": True},
    {"_id": CAROL, "name": "Carol", "companyId": COMPANY_B, "isActive": True},
]


def _matches(doc, query):
    for key, value in query.items():
        if isinstance(value, dict) and "$in" in value:
            if doc.get(key) not in value["$in"]:
                return False
        elif isinstance(value, dict) and "$regex" in value:
            if value["$regex"].lower() not in str(doc.get(key, "")).lower():
                return False
        elif doc.get(key) != value:
            return False
    return True


class _Cursor:
    def __init__(self, docs):
        self._docs = docs

    async def to_list(self, length=None):
        return list(self._docs)


class FakeUsers:
    def find(self, query, projection=None):
        return _Cursor([u for u in USERS if _matches(u, query)])

    async def find_one(self, query):
        found = [u for u in USERS if _matches(u, query)]
        return found[0] if found else None


class FakeCollections:
    users_collection = FakeUsers()


class CapturingHandler(BaseQueryHandler):
    """Handler that records the final MongoDB query instead of running it."""

    def __init__(self, collection_name):
        super().__init__(FakeCollections())
        self._name = collection_name
        self.last_query = None

    @property
    def collection_name(self):
        return self._name

    @property
    def error_message(self):
        return "denied"

    async def _handle_list(self, query):
        self.last_query = query
        return "ok"

    async def _handle_count(self, query):
        self.last_query = query
        return "ok"

    async def _handle_total(self, query):
        self.last_query = query
        return "ok"


def scope(role, company_id):
    """Set the tenant scope for the current test. Each async test runs in its own
    task, so the value does not leak into other tests."""
    set_tenant_scope(role, str(company_id) if company_id else None)


def _and_clauses(query):
    return query.get("$and", [])


async def test_admin_attendance_query_is_limited_to_own_company():
    scope("admin", COMPANY_A)
    handler = CapturingHandler("attendance")

    await handler.handle("list", "chấm công hôm nay", "admin", filters={})

    clauses = _and_clauses(handler.last_query)
    assert {"userId": {"$in": [ALICE, BOB]}} in clauses
    assert all(CAROL not in c.get("userId", {}).get("$in", []) for c in clauses)


async def test_admin_user_query_gets_company_filter():
    scope("hr_manager", COMPANY_B)
    handler = CapturingHandler("users")

    await handler.handle("count", "có bao nhiêu nhân viên", "hr_manager", filters={})

    assert {"companyId": COMPANY_B} in _and_clauses(handler.last_query)


async def test_llm_param_cannot_override_employee_userid():
    scope("employee", COMPANY_A)
    handler = CapturingHandler("attendance")

    await handler.handle(
        "list", "chấm công của Bob", "employee",
        filters={"userId": str(BOB)}, user_id=str(ALICE),
    )

    query = handler.last_query
    # The permission filter (own userId) stays, and Bob's id is only ANDed in,
    # so the query can never return Bob's records.
    assert query["userId"] == ALICE
    assert {"userId": BOB} in _and_clauses(query)


async def test_llm_cannot_swap_manager_department():
    scope("manager", COMPANY_A)
    handler = CapturingHandler("attendance")
    own_dept = str(ObjectId())
    other_dept = str(ObjectId())

    async def resolve(dept_id):
        return [ALICE] if dept_id == own_dept else [CAROL]

    handler._resolve_department_user_ids = resolve

    await handler.handle(
        "list", "chấm công", "manager", department_id=own_dept,
        filters={"__department_filter__": other_dept},
    )

    assert handler.last_query["userId"] == {"$in": [ALICE]}


async def test_employee_name_lookup_stays_in_company():
    scope("admin", COMPANY_A)
    handler = CapturingHandler("attendance")

    assert await handler._resolve_employee_by_name("Carol") is None
    found = await handler._resolve_employee_by_name("Bob")
    assert found["_id"] == BOB


async def test_super_admin_without_company_is_unrestricted():
    scope("super_admin", None)
    assert await build_tenant_clause("attendance", FakeCollections()) is None


async def test_user_without_company_never_sees_all_companies():
    scope("admin", None)
    clause = await build_tenant_clause("users", FakeCollections())
    assert clause == {"companyId": None}


async def test_dynamic_query_ands_company_filter():
    scope("admin", COMPANY_A)
    executor = DynamicQueryExecutor(FakeCollections())

    allowed, enforced, _ = await executor._enforce_rbac(
        "attendance", {"userId": CAROL}, "admin", user_id=str(ALICE)
    )

    assert allowed
    assert enforced == {"$and": [{"userId": CAROL}, {"userId": {"$in": [ALICE, BOB]}}]}
