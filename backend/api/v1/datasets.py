"""Dataset & Imagery v1 endpoints (Task 06 + Stage 04E Authz)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile, status

from backend.auth.identity import issue_upload_ticket
from backend.api.dependencies import (
    AppContainer,
    authorize_dataset_access,
    get_container,
    require_mutation_access,
    require_read_access,
    resolve_upload_project_scope,
)
from backend.core.security import validate_safe_identifier
from backend.schemas.datasets_api import (
    DatasetMetadataResponse,
    DatasetSummaryResponse,
    DatasetUploadResponse,
)

router = APIRouter(prefix="/v1/datasets", tags=["Datasets"])


@router.get("", response_model=list[DatasetSummaryResponse])
def list_datasets(
    actor: dict = Depends(require_read_access),
    container: AppContainer = Depends(get_container),
) -> list[dict]:
    if str(actor.get("auth_mode") or "local_demo") == "supabase":
        actor_id = str(actor.get("actor_id") or "")
        project_roles = dict(actor.get("project_roles") or {})
        visible = []
        for r in container.dataset_repo.list_all():
            if (
                r["dataset_id"] == "apollo17"
                or r.get("owner_user_id") == actor_id
                or (r.get("project_id") in project_roles)
            ):
                visible.append(container.dataset_service._to_summary(r))
        return visible
    return container.dataset_service.list_datasets()


@router.get("/{dataset_id}", response_model=DatasetSummaryResponse)
def get_dataset(
    dataset_id: str,
    actor: dict = Depends(require_read_access),
    container: AppContainer = Depends(get_container),
) -> dict:
    validate_safe_identifier(dataset_id, label="dataset_id")
    authorize_dataset_access(dataset_id, actor, container, minimum_role="VIEWER")
    return container.dataset_service.get_dataset(dataset_id)


@router.get("/{dataset_id}/metadata", response_model=DatasetMetadataResponse)
def get_dataset_metadata(
    dataset_id: str,
    actor: dict = Depends(require_read_access),
    container: AppContainer = Depends(get_container),
) -> dict:
    validate_safe_identifier(dataset_id, label="dataset_id")
    authorize_dataset_access(dataset_id, actor, container, minimum_role="VIEWER")
    return container.dataset_service.get_dataset_metadata(dataset_id)


@router.get("/{dataset_id}/preview")
def get_dataset_preview(
    dataset_id: str,
    max_dim: int = 512,
    actor: dict = Depends(require_read_access),
    container: AppContainer = Depends(get_container),
) -> Response:
    validate_safe_identifier(dataset_id, label="dataset_id")
    authorize_dataset_access(dataset_id, actor, container, minimum_role="VIEWER")
    clamped = max(64, min(1024, int(max_dim)))
    png_bytes = container.dataset_service.get_preview_png(dataset_id, max_dim=clamped)
    return Response(content=png_bytes, media_type="image/png")


@router.post("/upload-ticket")
def create_upload_ticket(
    actor: dict = Depends(require_mutation_access),
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    """Mint a short-lived single-purpose ticket so >4MB uploads bypass Vercel's serverless cap securely."""
    ticket, ttl = issue_upload_ticket(container.settings, str(actor.get("actor_id") or "operator"), ttl_sec=120)
    return {"ticket": ticket, "expires_in_sec": ttl, "upload_url_path": "/v1/datasets/upload"}


@router.post("/upload", response_model=DatasetUploadResponse, status_code=status.HTTP_201_CREATED)
async def upload_dataset(
    file: UploadFile = File(...),
    dem_file: UploadFile | None = File(default=None),
    dataset_name: str | None = Form(default=None),
    assumed_gsd_m_per_px: float | None = Form(default=None),
    project_id: str | None = Form(default=None),
    actor: dict = Depends(require_mutation_access),
    container: AppContainer = Depends(get_container),
) -> dict:
    if project_id is not None:
        validate_safe_identifier(project_id, label="project_id")
    resolved_project_id, owner_id = resolve_upload_project_scope(actor, project_id, minimum_role="RESEARCHER")
    limit = container.settings.max_upload_bytes
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"Upload exceeds maximum allowed size ({limit} bytes).",
            )
        chunks.append(chunk)

    res = container.dataset_service.upload_imagery(
        filename=file.filename or "upload.bin",
        content_bytes=b"".join(chunks),
        dataset_name=dataset_name,
        assumed_gsd_m_per_px=assumed_gsd_m_per_px,
        project_id=resolved_project_id,
        owner_user_id=owner_id,
    )
    if dem_file is not None and dem_file.filename:
        dem_chunks: list[bytes] = []
        dem_total = 0
        while True:
            chunk = await dem_file.read(1024 * 1024)
            if not chunk:
                break
            dem_total += len(chunk)
            if dem_total > limit:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail=f"DEM upload exceeds maximum allowed size ({limit} bytes).",
                )
            dem_chunks.append(chunk)
        if dem_chunks:
            updated_ds = container.dataset_service.attach_dem(
                dataset_id=res["dataset"]["dataset_id"],
                dem_filename=dem_file.filename,
                dem_bytes=b"".join(dem_chunks),
            )
            res["dataset"] = updated_ds
    return res


@router.post("/{dataset_id}/dem", response_model=DatasetSummaryResponse)
async def upload_dataset_dem(
    dataset_id: str,
    file: UploadFile = File(...),
    actor: dict = Depends(require_mutation_access),
    container: AppContainer = Depends(get_container),
) -> dict:
    validate_safe_identifier(dataset_id, label="dataset_id")
    authorize_dataset_access(dataset_id, actor, container, minimum_role="RESEARCHER")
    limit = container.settings.max_upload_bytes
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"DEM upload exceeds maximum allowed size ({limit} bytes).",
            )
        chunks.append(chunk)
    return container.dataset_service.attach_dem(
        dataset_id=dataset_id,
        dem_filename=file.filename or "dem.tif",
        dem_bytes=b"".join(chunks),
    )
