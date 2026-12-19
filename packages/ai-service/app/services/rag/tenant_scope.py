"""Tenant (company) isolation for chatbot database queries.

Every chatbot request runs inside a tenant scope set by ``RAGService._route_query``
from the caller's JWT (role + company_id). Handlers and the dynamic query executor
read the scope from here and AND a company filter into every MongoDB query, so an
admin of company A can never read company B's data, whatever the LLM generated.

Rules:
- super_admin: no company filter (platform-wide), unless they belong to a company.
- any other role: data of their own company only. A caller without company_id
  only sees records that also have no company (legacy single-tenant data); they
  never fall back to "all companies".
- outside a scope (no request context): no filter, for scripts and unit tests that
  call handlers directly. Production chat requests always set a scope.
"""

from __future__ import annotations

import logging
from contextvars import ContextVar, Token
from dataclasses import dataclass
from typing import Any, Dict, Optional

from bson import ObjectId

logger = logging.getLogger(__name__)

# Collections whose documents point at a user through ``userId``: restrict to users
# of the caller's company (works even for older documents saved without companyId).
USER_SCOPED_COLLECTIONS = {
    "attendance",
    "requests",
    "payroll",
    "employeeschedules",
    "employeeshiftassignments",
}

# Collections that carry ``companyId`` themselves.
COMPANY_SCOPED_COLLECTIONS = {"users", "departments", "branches", "shifts"}


@dataclass(frozen=True)
class TenantScope:
    role: str
    company_id: Optional[str]

    @property
    def unrestricted(self) -> bool:
        return (self.role or "").lower() == "super_admin" and not self.company_id


_current_scope: ContextVar[Optional[TenantScope]] = ContextVar("rag_tenant_scope", default=None)


def set_tenant_scope(role: str, company_id: Optional[str]) -> Token:
    return _current_scope.set(TenantScope(role=role or "", company_id=company_id or None))


def reset_tenant_scope(token: Token) -> None:
    _current_scope.reset(token)


def get_tenant_scope() -> Optional[TenantScope]:
    return _current_scope.get()


def _to_object_id(value: Any) -> Any:
    if value is None or isinstance(value, ObjectId):
        return value
    try:
        return ObjectId(str(value))
    except Exception:
        return value


def company_match() -> Optional[Dict[str, Any]]:
    """``{"companyId": <oid>}`` for the current scope, or None when unrestricted."""
    scope = get_tenant_scope()
    if scope is None or scope.unrestricted:
        return None
    return {"companyId": _to_object_id(scope.company_id)}


async def build_tenant_clause(collection_name: str, collections: Any) -> Optional[Dict[str, Any]]:
    """MongoDB clause limiting ``collection_name`` to the caller's company.

    Returns None when no restriction applies. Unknown collections are denied
    (impossible filter) rather than left open.
    """
    match = company_match()
    if match is None:
        return None

    name = (collection_name or "").lower()
    if name in COMPANY_SCOPED_COLLECTIONS:
        return dict(match)

    if name in USER_SCOPED_COLLECTIONS:
        users_collection = getattr(collections, "users_collection", None)
        if users_collection is None:
            logger.warning("users_collection not available for tenant scoping; denying query")
            return {"_id": {"$in": []}}
        users = await users_collection.find(match, {"_id": 1}).to_list(length=None)
        return {"userId": {"$in": [u["_id"] for u in users]}}

    logger.warning("No tenant rule for collection %s; denying query", collection_name)
    return {"_id": {"$in": []}}


def and_clause(query: Dict[str, Any], clause: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Add ``clause`` to ``query`` with AND semantics, keeping existing keys."""
    if not clause:
        return query
    existing = query.get("$and")
    if isinstance(existing, list):
        existing.append(clause)
    else:
        query["$and"] = [clause]
    return query
