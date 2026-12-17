"""LUNARIS Stage 04A/04B Core Configuration & Environment Settings (Tasks 03 & 18)."""
from __future__ import annotations

from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


def _default_repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


class BackendSettings(BaseSettings):
    """Environment-driven backend configuration with safe offline localhost defaults."""

    model_config = SettingsConfigDict(
        env_prefix="LUNARIS_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "LUNARIS Core Scientific API"
    app_version: str = "3.1.0-stage04ef"
    deployment_profile: Literal["LOCAL_DEMO", "CLOUD"] = "LOCAL_DEMO"
    environment: Literal["development", "test", "production"] = "development"

    host: str = "127.0.0.1"
    port: int = 8000
    cors_origins: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: [
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://localhost:8000",
            "http://127.0.0.1:8000",
        ]
    )

    @field_validator("cors_origins", mode="before")
    @classmethod
    def _parse_cors_origins(cls, value: object) -> object:
        if isinstance(value, str):
            stripped = value.strip()
            if stripped.startswith("["):
                import json

                return json.loads(stripped)
            return [item.strip() for item in stripped.split(",") if item.strip()]
        return value

    repo_root: Path = Field(default_factory=_default_repo_root)
    runtime_data_dir: Path | None = None
    sqlite_db_path: Path | None = None
    artifact_storage_dir: Path | None = None
    upload_storage_dir: Path | None = None

    # Database & cloud persistence (Stage 04C Vault)
    database_backend: Literal["sqlite", "postgres"] = "sqlite"
    database_url: str | None = None
    storage_backend: Literal["local", "r2"] = "local"
    r2_endpoint_url: str | None = None
    r2_access_key_id: str | None = None
    r2_secret_access_key: str | None = None
    r2_bucket: str | None = None
    r2_region: str = "auto"
    r2_presign_ttl_sec: int = 300

    # Execution & queue settings
    queue_backend: Literal["local", "redis"] = "local"
    redis_url: str = "redis://127.0.0.1:6379/0"
    redis_queue_name: str = "lunaris_science"
    worker_concurrency: int = 1
    job_timeout_sec: int = 600
    job_max_retries: int = 1
    heartbeat_interval_sec: float = 2.0

    # Security, Supabase auth & upload/tile limits
    auth_mode: Literal["local_demo", "token", "supabase"] = "local_demo"
    api_token: str | None = None
    supabase_url: str | None = None
    supabase_anon_key: str | None = None
    supabase_service_role_key: str | None = None
    supabase_jwt_secret: str | None = None
    supabase_jwt_audience: str = "authenticated"
    max_upload_bytes: int = 64 * 1024 * 1024  # 64 MiB
    max_decoded_pixels: int = 16_000_000  # 16 MP guard against decompression bombs
    max_raster_dimension_px: int = 8192
    max_raster_bands: int = 8
    max_polygon_vertices: int = 512
    max_tile_size_px: int = 512
    max_pending_jobs: int = 16
    max_concurrent_analyses: int = 4
    max_export_bytes: int = 256 * 1024 * 1024  # 256 MiB
    readiness_cache_ttl_sec: float = 30.0
    model_cache_capacity: int = 1
    evidence_cache_enabled: bool = True
    metrics_enabled: bool = True
    rate_limit_requests_per_min: int = 300
    expose_internal_paths: bool = False  # Strictly False in API responses!

    @model_validator(mode="after")
    def _resolve_paths_and_security_guards(self) -> "BackendSettings":
        base_rt = self.runtime_data_dir or (self.repo_root / "backend" / "runtime_data")
        self.runtime_data_dir = Path(base_rt)
        if self.sqlite_db_path is None:
            self.sqlite_db_path = self.runtime_data_dir / "lunaris_core.sqlite3"
        if self.artifact_storage_dir is None:
            self.artifact_storage_dir = self.runtime_data_dir / "artifacts"
        if self.upload_storage_dir is None:
            self.upload_storage_dir = self.runtime_data_dir / "uploads"

        is_remote = (
            self.deployment_profile == "CLOUD"
            or self.environment == "production"
            or (self.host not in ("127.0.0.1", "localhost", "::1"))
        )
        if is_remote:
            if self.auth_mode == "local_demo":
                raise ValueError(
                    "Deploying CLOUD/production/remote requires LUNARIS_AUTH_MODE=token or supabase and strong credentials."
                )
            if self.auth_mode == "token" and not (self.api_token and len(self.api_token) >= 12):
                raise ValueError(
                    "Deploying beyond localhost requires LUNARIS_AUTH_MODE=token and strong LUNARIS_API_TOKEN."
                )
            if self.auth_mode == "supabase" and not (self.supabase_jwt_secret or self.supabase_url):
                raise ValueError(
                    "CLOUD Supabase auth requires LUNARIS_SUPABASE_JWT_SECRET or LUNARIS_SUPABASE_URL."
                )

        if self.deployment_profile == "CLOUD":
            if self.database_backend == "postgres" and not self.database_url:
                raise ValueError("CLOUD postgres mode requires LUNARIS_DATABASE_URL.")
            if self.storage_backend == "r2" and not (
                self.r2_endpoint_url and self.r2_access_key_id and self.r2_secret_access_key and self.r2_bucket
            ):
                raise ValueError(
                    "CLOUD r2 storage mode requires LUNARIS_R2_ENDPOINT_URL, LUNARIS_R2_ACCESS_KEY_ID, LUNARIS_R2_SECRET_ACCESS_KEY, and LUNARIS_R2_BUCKET."
                )
        return self

    def redacted_summary(self) -> dict[str, object]:
        """Return safe non-secret config view (never leaks tokens, Redis passwords, R2 keys, or Supabase secrets)."""
        return {
            "app_name": self.app_name,
            "app_version": self.app_version,
            "deployment_profile": self.deployment_profile,
            "environment": self.environment,
            "host": self.host,
            "port": self.port,
            "database_backend": self.database_backend,
            "database_url_configured": bool(self.database_url),
            "storage_backend": self.storage_backend,
            "r2_configured": bool(self.r2_endpoint_url and self.r2_bucket),
            "queue_backend": self.queue_backend,
            "worker_concurrency": self.worker_concurrency,
            "auth_mode": self.auth_mode,
            "api_token_configured": bool(self.api_token),
            "supabase_configured": bool(self.supabase_url or self.supabase_jwt_secret),
            "max_upload_bytes": self.max_upload_bytes,
            "max_decoded_pixels": self.max_decoded_pixels,
            "max_raster_dimension_px": self.max_raster_dimension_px,
            "max_pending_jobs": self.max_pending_jobs,
            "readiness_cache_ttl_sec": self.readiness_cache_ttl_sec,
            "model_cache_capacity": self.model_cache_capacity,
            "evidence_cache_enabled": self.evidence_cache_enabled,
            "cors_origins": list(self.cors_origins),
        }
