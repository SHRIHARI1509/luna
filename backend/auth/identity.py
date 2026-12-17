"""Caller Identity Resolution for LOCAL_DEMO, Token & Supabase Cloud Modes (Tasks 04-05)."""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import time
from dataclasses import dataclass, field
from typing import Any

from fastapi import HTTPException, Request, status

from backend.auth.supabase import SupabaseJWTVerifier
from backend.core.config import BackendSettings


@dataclass(frozen=True)
class CallerIdentity:
    """Server-verified caller principal, project memberships & role bindings."""

    actor_id: str
    auth_mode: str
    authenticated: bool
    role: str
    project_roles: dict[str, str] = field(default_factory=dict)
    email: str | None = None
    identity_disclaimer: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "actor_id": self.actor_id,
            "auth_mode": self.auth_mode,
            "authenticated": self.authenticated,
            "role": self.role,
            "project_roles": dict(self.project_roles),
            "email": self.email,
            "identity_disclaimer": self.identity_disclaimer,
        }


_EPHEMERAL_TICKET_KEY = secrets.token_bytes(32)


def _upload_ticket_key(settings: BackendSettings) -> bytes:
    if settings.api_token:
        return hashlib.sha256(f"lunaris-upload:{settings.api_token}".encode("utf-8")).digest()
    if settings.supabase_jwt_secret:
        return hashlib.sha256(f"lunaris-upload:{settings.supabase_jwt_secret}".encode("utf-8")).digest()
    return _EPHEMERAL_TICKET_KEY


def issue_upload_ticket(settings: BackendSettings, actor_id: str, ttl_sec: int = 120) -> tuple[str, int]:
    """Issue a short-lived HMAC-SHA256 ticket scoped strictly to POST /v1/datasets/upload."""
    exp = int(time.time()) + max(30, min(300, int(ttl_sec)))
    safe_actor = re.sub(r"[^A-Za-z0-9._:\-]", "_", actor_id)[:64] or "operator"
    payload = f"{exp}.{safe_actor}"
    sig = hmac.new(_upload_ticket_key(settings), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}", exp - int(time.time())


def verify_upload_ticket(ticket: str, settings: BackendSettings) -> CallerIdentity:
    """Validate a short-lived direct-upload ticket without exposing LUNARIS_API_TOKEN."""
    parts = (ticket or "").strip().split(".")
    if len(parts) != 3:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Malformed upload ticket.")
    exp_str, actor_id, sig = parts
    try:
        exp = int(exp_str)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid upload ticket expiry.") from exc
    if int(time.time()) > exp:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Upload ticket expired.")
    payload = f"{exp_str}.{actor_id}"
    expected_sig = hmac.new(_upload_ticket_key(settings), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected_sig):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid upload ticket signature.")
    return CallerIdentity(
        actor_id=actor_id,
        auth_mode="upload_ticket",
        authenticated=True,
        role="RESEARCHER",
        project_roles={"proj_default": "RESEARCHER"},
    )


def resolve_identity_from_request(
    request: Request,
    settings: BackendSettings,
    *,
    require_mutation_access: bool = False,
    membership_lookup: Any | None = None,
) -> CallerIdentity:
    """Verify caller identity strictly according to active deployment/auth profile."""
    upload_ticket = request.headers.get("x-lunaris-upload-ticket", "").strip()
    if upload_ticket and request.method.upper() == "POST" and request.url.path == "/v1/datasets/upload":
        return verify_upload_ticket(upload_ticket, settings)

    auth_header = request.headers.get("authorization", "")

    if settings.auth_mode == "token":
        expected = settings.api_token or ""
        if not auth_header.lower().startswith("bearer "):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required: missing Bearer token.",
            )
        provided = auth_header[7:].strip()
        if not expected or not hmac.compare_digest(provided, expected):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid API token.")
        return CallerIdentity(
            actor_id="authenticated_api_operator",
            auth_mode="token",
            authenticated=True,
            role="OWNER",
            project_roles={"proj_default": "OWNER"},
        )

    if settings.auth_mode == "supabase":
        if not auth_header.lower().startswith("bearer "):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required: missing Supabase Bearer JWT.",
            )
        token = auth_header[7:].strip()
        issuer = f"{settings.supabase_url.rstrip('/')}/auth/v1" if settings.supabase_url else None
        verifier = SupabaseJWTVerifier(
            jwt_secret=settings.supabase_jwt_secret,
            audience=settings.supabase_jwt_audience,
            issuer=issuer,
        )
        claims = verifier.verify_bearer_jwt(token)
        uid = str(claims["sub"])
        # Resolve memberships from local/PG repository OR claim metadata, never untrusted client headers
        project_roles: dict[str, str] = {}
        if membership_lookup is not None:
            project_roles = membership_lookup(uid) or {}
        if not project_roles and isinstance(claims.get("app_metadata"), dict):
            raw_pr = claims["app_metadata"].get("lunaris_projects")
            if isinstance(raw_pr, dict):
                project_roles = {str(k): str(v).upper() for k, v in raw_pr.items()}
        role_hint = str((claims.get("app_metadata") or {}).get("lunaris_role") or "VIEWER").upper()
        effective_role = role_hint
        if project_roles:
            # Highest membership role across assigned projects as summary capability
            from backend.auth.permissions import ROLE_RANK
            best = max(project_roles.values(), key=lambda r: ROLE_RANK.get(r, 0))
            if ROLE_RANK.get(best, 0) > ROLE_RANK.get(effective_role, 0):
                effective_role = best

        return CallerIdentity(
            actor_id=f"supabase:{uid}",
            auth_mode="supabase",
            authenticated=True,
            role=effective_role,
            project_roles=project_roles,
            email=claims.get("email"),
        )

    # LOCAL_DEMO mode: loopback only for mutations; never active in CLOUD/production
    if settings.deployment_profile == "CLOUD":
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Misconfiguration guard: local_demo identity is forbidden in CLOUD profile.",
        )

    forwarded = request.headers.get("x-forwarded-for", "")
    client_host = request.client.host if request.client else "127.0.0.1"
    is_loopback = client_host in ("127.0.0.1", "::1", "localhost", "testclient") and (
        not forwarded or forwarded.split(",")[0].strip() in ("127.0.0.1", "::1", "localhost")
    )
    if require_mutation_access and not is_loopback:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Unauthenticated remote mutations blocked in local_demo mode.",
        )
    if auth_header.lower().startswith("bearer ") and settings.api_token:
        if not hmac.compare_digest(auth_header[7:].strip(), settings.api_token):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid API token.")

    demo_hint = (request.headers.get("x-lunaris-demo-user") or "local_demo_operator").strip()
    safe_demo = re.sub(r"[^A-Za-z0-9._\-]", "_", demo_hint)[:48] or "local_demo_operator"
    return CallerIdentity(
        actor_id=f"local_demo:{safe_demo}",
        auth_mode="local_demo",
        authenticated=False,
        role="OWNER",
        project_roles={"proj_default": "OWNER"},
        identity_disclaimer="Unauthenticated localhost demo identity; NOT production auth.",
    )
