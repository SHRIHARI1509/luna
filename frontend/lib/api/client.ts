import type {
  AnalysisAcceptedResponse,
  AnalysisCreateRequest,
  AnalysisDetailResponse,
  AnalysisStatusResponse,
  AnalysisSummaryItem,
  ArtifactMetadataResponse,
  BoulderDetailResponse,
  BoulderSpatialResponse,
  BuiltinMissionProfile,
  DatasetMetadataResponse,
  DatasetSummaryResponse,
  DatasetUploadResponse,
  EvidenceDashboardResponse,
  ExportCreateRequest,
  ExportJobAcceptedResponse,
  ExportListResponse,
  HazardConfigurationInput,
  HazardRecalculateResponse,
  HazardReportBundle,
  HazardSummaryResponse,
  HealthResponse,
  HeightClearanceCheckResult,
  JobCancelResponse,
  JobEventItem,
  JobStatusResponse,
  LandingOptimizationResult,
  LandingOptimizeRequestPayload,
  MissionAssessResponse,
  MissionCapabilitiesResponse,
  MissionComparisonRequestPayload,
  MissionComparisonResult,
  MissionJobAcceptedResponse,
  MissionReportBundle,
  MissionRequirementsInput,
  MissionResultsListResponse,
  MissionScenarioCreatePayload,
  MissionScenarioRecord,
  ModelCapabilitiesResponse,
  ModelDetailResponse,
  ModelSummaryResponse,
  PointInspectionResponse,
  ReadinessResponse,
  ReviewRevisionAcceptedResponse,
  ReviewSubmissionRequest,
  RevisionRestoreRequest,
  RevisionSummaryResponse,
  RootInfoResponse,
  RoverRouteRequestPayload,
  RoverRouteResult,
  SimulationRunRequestPayload,
  TerrainGridResponse,
  TerrainMetadataResponse,
  TouchdownSimulationResult,
  VisualizationLayerRegistryResponse,
} from "@/types/lunaris";

const _ENV_BACKEND_URL = (
  process.env.NEXT_PUBLIC_API_URL ||
  process.env.NEXT_PUBLIC_LUNARIS_API_URL ||
  "http://127.0.0.1:8000"
).replace(/\/+$/, "");

export const DEFAULT_BACKEND_URL =
  typeof window !== "undefined" && process.env.NEXT_PUBLIC_USE_BACKEND_PROXY === "true"
    ? "/api/lunaris"
    : _ENV_BACKEND_URL;

export class LunarisApiError extends Error {
  status: number;
  code: string;
  correlationId: string | null;
  detail: string;

  constructor(params: { status: number; code: string; detail: string; correlationId?: string | null }) {
    super(params.detail);
    this.name = "LunarisApiError";
    this.status = params.status;
    this.code = params.code;
    this.detail = params.detail;
    this.correlationId = params.correlationId ?? null;
  }
}

export interface ApiRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  retries?: number;
  authToken?: string | null;
}

function generateCorrelationId(): string {
  const rand = Math.random().toString(16).slice(2, 10);
  return `ui_${Date.now().toString(16)}_${rand}`;
}

export class LunarisApiClient {
  readonly baseUrl: string;
  private authToken: string | null = null;

  constructor(baseUrl: string = DEFAULT_BACKEND_URL) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  setAuthToken(token: string | null): void {
    this.authToken = token;
  }

  private buildHeaders(cid: string, tokenOverride?: string | null, extra?: HeadersInit): Headers {
    const headers = new Headers(extra);
    headers.set("X-Correlation-ID", cid);
    const activeToken = tokenOverride ?? this.authToken;
    if (activeToken) {
      headers.set("Authorization", `Bearer ${activeToken}`);
    }
    return headers;
  }

  async requestJson<T>(
    path: string,
    init: RequestInit & { isIdempotent?: boolean } = {},
    opts: ApiRequestOptions = {}
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const timeoutMs = opts.timeoutMs ?? 15000;
    const maxRetries = init.isIdempotent ? (opts.retries ?? 1) : 0;
    const cid = generateCorrelationId();

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const timeoutController = new AbortController();
      const timer = setTimeout(
        () => timeoutController.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs
      );
      const signal = opts.signal
        ? AbortSignal.any([opts.signal, timeoutController.signal])
        : timeoutController.signal;

      try {
        const res = await fetch(url, {
          ...init,
          headers: this.buildHeaders(cid, opts.authToken, init.headers),
          signal,
        });
        clearTimeout(timer);

        const respCid = res.headers.get("X-Correlation-ID") ?? cid;
        if (!res.ok) {
          let errCode = `HTTP_${res.status}`;
          let errDetail = `${res.status} ${res.statusText}`;
          try {
            const body = (await res.json()) as Record<string, unknown>;
            if (typeof body.error === "string") errCode = body.error;
            if (typeof body.detail === "string") errDetail = body.detail;
            else if (Array.isArray(body.detail)) {
              errDetail = body.detail.map((d) => String((d as Record<string, unknown>).msg ?? d)).join("; ");
            } else if (typeof body.detail === "object" && body.detail !== null) {
              const det = body.detail as Record<string, unknown>;
              if (typeof det.code === "string") errCode = det.code;
              if (typeof det.message === "string") errDetail = det.message;
              else if (typeof det.reason === "string") errDetail = det.reason;
            }
          } catch {
            // Non-JSON error response handled cleanly
          }
          throw new LunarisApiError({
            status: res.status,
            code: errCode,
            detail: errDetail,
            correlationId: respCid,
          });
        }
        return (await res.json()) as T;
      } catch (err) {
        clearTimeout(timer);
        lastError = err;
        if (err instanceof LunarisApiError) {
          throw err;
        }
        if (opts.signal?.aborted) {
          throw err;
        }
        if (attempt >= maxRetries) {
          throw new LunarisApiError({
            status: 0,
            code: "NETWORK_UNREACHABLE",
            detail: err instanceof Error ? err.message : "Backend request failed cleanly.",
            correlationId: cid,
          });
        }
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  getRoot(opts?: ApiRequestOptions): Promise<RootInfoResponse> {
    return this.requestJson<RootInfoResponse>("/", { method: "GET", isIdempotent: true }, opts);
  }

  getHealth(opts?: ApiRequestOptions): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("/health", { method: "GET", isIdempotent: true }, { ...opts, timeoutMs: 4000 });
  }

  getReadiness(refresh = false, opts?: ApiRequestOptions): Promise<ReadinessResponse> {
    const q = refresh ? "?refresh=true" : "";
    return this.requestJson<ReadinessResponse>(`/ready${q}`, { method: "GET", isIdempotent: true }, opts);
  }

  listModels(opts?: ApiRequestOptions): Promise<ModelSummaryResponse[]> {
    return this.requestJson<ModelSummaryResponse[]>("/v1/models", { method: "GET", isIdempotent: true }, opts);
  }

  getModel(modelId: string, opts?: ApiRequestOptions): Promise<ModelDetailResponse> {
    return this.requestJson<ModelDetailResponse>(
      `/v1/models/${encodeURIComponent(modelId)}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getModelCapabilities(modelId: string, opts?: ApiRequestOptions): Promise<ModelCapabilitiesResponse> {
    return this.requestJson<ModelCapabilitiesResponse>(
      `/v1/models/${encodeURIComponent(modelId)}/capabilities`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  listDatasets(opts?: ApiRequestOptions): Promise<DatasetSummaryResponse[]> {
    return this.requestJson<DatasetSummaryResponse[]>("/v1/datasets", { method: "GET", isIdempotent: true }, opts);
  }

  getDatasetMetadata(datasetId: string, opts?: ApiRequestOptions): Promise<DatasetMetadataResponse> {
    return this.requestJson<DatasetMetadataResponse>(
      `/v1/datasets/${encodeURIComponent(datasetId)}/metadata`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  async uploadDataset(formData: FormData, opts?: ApiRequestOptions): Promise<DatasetUploadResponse> {
    let totalBytes = 0;
    for (const val of formData.values()) {
      if (typeof File !== "undefined" && val instanceof File) {
        totalBytes += val.size;
      }
    }
    const VERCEL_SAFE_LIMIT = 4 * 1024 * 1024; // 4 MB (under Vercel 4.5 MB serverless cap)
    if (this.baseUrl === "/api/lunaris" && totalBytes > VERCEL_SAFE_LIMIT && _ENV_BACKEND_URL) {
      const ticketRes = await this.requestJson<{ ticket: string; expires_in_sec: number }>(
        "/v1/datasets/upload-ticket",
        { method: "POST", isIdempotent: false },
        { ...opts, timeoutMs: 15000 }
      );
      const directRes = await fetch(`${_ENV_BACKEND_URL}/v1/datasets/upload`, {
        method: "POST",
        headers: {
          "X-Lunaris-Upload-Ticket": ticketRes.ticket,
          "X-Correlation-ID": generateCorrelationId(),
        },
        body: formData,
        signal: opts?.signal,
      });
      if (!directRes.ok) {
        const text = await directRes.text().catch(() => directRes.statusText);
        throw new LunarisApiError({ status: directRes.status, code: "UPLOAD_ERROR", detail: text });
      }
      return (await directRes.json()) as DatasetUploadResponse;
    }
    return this.requestJson<DatasetUploadResponse>(
      "/v1/datasets/upload",
      { method: "POST", body: formData, isIdempotent: false },
      { ...opts, timeoutMs: opts?.timeoutMs ?? 90000 }
    );
  }

  uploadDatasetDem(datasetId: string, formData: FormData, opts?: ApiRequestOptions): Promise<DatasetUploadResponse["dataset"]> {
    return this.requestJson<DatasetUploadResponse["dataset"]>(
      `/v1/datasets/${encodeURIComponent(datasetId)}/dem`,
      { method: "POST", body: formData, isIdempotent: false },
      { ...opts, timeoutMs: opts?.timeoutMs ?? 60000 }
    );
  }

  listAnalyses(limit = 50, offset = 0, opts?: ApiRequestOptions): Promise<AnalysisSummaryItem[]> {
    return this.requestJson<AnalysisSummaryItem[]>(
      `/v1/analyses?limit=${limit}&offset=${offset}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  createAnalysis(body: AnalysisCreateRequest, opts?: ApiRequestOptions): Promise<AnalysisAcceptedResponse> {
    return this.requestJson<AnalysisAcceptedResponse>(
      "/v1/analyses",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      { ...opts, timeoutMs: opts?.timeoutMs ?? 90000 }
    );
  }

  getAnalysisDetail(analysisId: string, opts?: ApiRequestOptions): Promise<AnalysisDetailResponse> {
    return this.requestJson<AnalysisDetailResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getAnalysisStatus(analysisId: string, opts?: ApiRequestOptions): Promise<AnalysisStatusResponse> {
    return this.requestJson<AnalysisStatusResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/status`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getJobStatus(jobId: string, opts?: ApiRequestOptions): Promise<JobStatusResponse> {
    return this.requestJson<JobStatusResponse>(
      `/v1/jobs/${encodeURIComponent(jobId)}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getJobEvents(jobId: string, afterSeq = 0, opts?: ApiRequestOptions): Promise<JobEventItem[]> {
    return this.requestJson<JobEventItem[]>(
      `/v1/jobs/${encodeURIComponent(jobId)}/events?after_seq=${afterSeq}&stream=false`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  buildJobEventsSseUrl(jobId: string, afterSeq = 0): string {
    return `${this.baseUrl}/v1/jobs/${encodeURIComponent(jobId)}/events?after_seq=${afterSeq}&stream=true`;
  }

  cancelJob(jobId: string, opts?: ApiRequestOptions): Promise<JobCancelResponse> {
    return this.requestJson<JobCancelResponse>(
      `/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST" },
      opts
    );
  }

  getLayers(analysisId: string, opts?: ApiRequestOptions): Promise<VisualizationLayerRegistryResponse> {
    return this.requestJson<VisualizationLayerRegistryResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/layers`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getHazardsSummary(analysisId: string, opts?: ApiRequestOptions): Promise<HazardSummaryResponse> {
    return this.requestJson<HazardSummaryResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/hazards/summary`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getHazardReport(analysisId: string, opts?: ApiRequestOptions): Promise<HazardReportBundle> {
    return this.requestJson<HazardReportBundle>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/hazards/report`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  recalculateHazards(
    analysisId: string,
    config: HazardConfigurationInput,
    opts?: ApiRequestOptions
  ): Promise<HazardRecalculateResponse> {
    return this.requestJson<HazardRecalculateResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/hazards/recalculate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      },
      opts
    );
  }

  assessMission(
    analysisId: string,
    requirements: MissionRequirementsInput,
    opts?: ApiRequestOptions
  ): Promise<MissionAssessResponse> {
    return this.requestJson<MissionAssessResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/missions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requirements),
      },
      opts
    );
  }

  getEvidenceSummary(analysisId: string, opts?: ApiRequestOptions): Promise<EvidenceDashboardResponse> {
    return this.requestJson<EvidenceDashboardResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/evidence`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  listRevisions(analysisId: string, opts?: ApiRequestOptions): Promise<RevisionSummaryResponse[]> {
    return this.requestJson<RevisionSummaryResponse[]>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/revisions`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  submitReview(
    analysisId: string,
    body: ReviewSubmissionRequest,
    opts?: ApiRequestOptions
  ): Promise<ReviewRevisionAcceptedResponse> {
    return this.requestJson<ReviewRevisionAcceptedResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/reviews`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      opts
    );
  }

  restoreRevision(
    analysisId: string,
    revisionId: string,
    body: RevisionRestoreRequest,
    opts?: ApiRequestOptions
  ): Promise<ReviewRevisionAcceptedResponse> {
    return this.requestJson<ReviewRevisionAcceptedResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/revisions/${encodeURIComponent(revisionId)}/restore`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      opts
    );
  }

  listExports(analysisId: string, opts?: ApiRequestOptions): Promise<ExportListResponse> {
    return this.requestJson<ExportListResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/exports`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  listArtifacts(analysisId: string, kind?: string, opts?: ApiRequestOptions): Promise<ArtifactMetadataResponse[]> {
    const q = kind ? `?kind=${encodeURIComponent(kind)}` : "";
    return this.requestJson<ArtifactMetadataResponse[]>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/artifacts${q}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  createExport(
    analysisId: string,
    body: ExportCreateRequest = { create_zip: true, include_visualizations: true },
    opts?: ApiRequestOptions
  ): Promise<ExportJobAcceptedResponse> {
    return this.requestJson<ExportJobAcceptedResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/exports`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      opts
    );
  }

  buildExportZipDownloadUrl(analysisId: string): string {
    return `${this.baseUrl}/v1/analyses/${encodeURIComponent(analysisId)}/exports?download_zip=true`;
  }

  buildArtifactDownloadUrl(artifactId: string): string {
    return `${this.baseUrl}/v1/artifacts/${encodeURIComponent(artifactId)}/download`;
  }

  getBoulderSpatial(
    analysisId: string,
    params: {
      limit?: number;
      minConfidence?: number | null;
      minDiameterM?: number | null;
      geometryMode?: "full" | "centroid" | "simplified";
      simplifyTolerancePx?: number;
      reviewStatus?: string | null;
    } = {},
    opts?: ApiRequestOptions
  ): Promise<BoulderSpatialResponse> {
    const sp = new URLSearchParams();
    sp.set("limit", String(params.limit ?? 500));
    sp.set("geometry_mode", params.geometryMode ?? "simplified");
    if (params.simplifyTolerancePx !== undefined) {
      sp.set("simplify_tolerance_px", String(params.simplifyTolerancePx));
    }
    if (params.minConfidence !== null && params.minConfidence !== undefined) {
      sp.set("min_confidence", String(params.minConfidence));
    }
    if (params.minDiameterM !== null && params.minDiameterM !== undefined) {
      sp.set("min_diameter_m", String(params.minDiameterM));
    }
    if (params.reviewStatus) {
      sp.set("review_status", params.reviewStatus);
    }
    return this.requestJson<BoulderSpatialResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/boulders/spatial?${sp.toString()}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getBoulderDetail(analysisId: string, boulderId: string, opts?: ApiRequestOptions): Promise<BoulderDetailResponse> {
    return this.requestJson<BoulderDetailResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/boulders/${encodeURIComponent(boulderId)}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  inspectLayerPoint(
    analysisId: string,
    layerId: string,
    query: { row?: number; col?: number; lon_deg?: number; lat_deg?: number; px_x?: number; px_y?: number },
    opts?: ApiRequestOptions
  ): Promise<PointInspectionResponse> {
    const sp = new URLSearchParams();
    if (query.row !== undefined && query.col !== undefined) {
      sp.set("row", String(query.row));
      sp.set("col", String(query.col));
    } else if (query.lon_deg !== undefined && query.lat_deg !== undefined) {
      sp.set("lon_deg", String(query.lon_deg));
      sp.set("lat_deg", String(query.lat_deg));
    } else if (query.px_x !== undefined && query.px_y !== undefined) {
      sp.set("px_x", String(query.px_x));
      sp.set("px_y", String(query.px_y));
    }
    return this.requestJson<PointInspectionResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/layers/${encodeURIComponent(layerId)}/inspect?${sp.toString()}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getTerrainMetadata(analysisId: string, opts?: ApiRequestOptions): Promise<TerrainMetadataResponse> {
    return this.requestJson<TerrainMetadataResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/terrain/metadata`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getTerrainGrid(analysisId: string, stride = 4, opts?: ApiRequestOptions): Promise<TerrainGridResponse> {
    return this.requestJson<TerrainGridResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/terrain/grid?stride=${stride}`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  buildLayerTileUrl(
    analysisId: string,
    layerId: string,
    z: number,
    x: number,
    y: number,
    options: { version?: string; opacity?: number; palette?: string } = {}
  ): string {
    const sp = new URLSearchParams();
    if (options.version) sp.set("v", options.version);
    if (options.opacity !== undefined) sp.set("opacity", options.opacity.toFixed(2));
    if (options.palette) sp.set("palette", options.palette);
    const qs = sp.toString();
    return `${this.baseUrl}/v1/analyses/${encodeURIComponent(analysisId)}/layers/${encodeURIComponent(
      layerId
    )}/tiles/${z}/${x}/${y}${qs ? `?${qs}` : ""}`;
  }

  buildLayerPreviewUrl(
    analysisId: string,
    layerId: string,
    options: { version?: string; opacity?: number; maxDim?: number; palette?: string } = {}
  ): string {
    const sp = new URLSearchParams();
    if (options.version) sp.set("v", options.version);
    if (options.opacity !== undefined) sp.set("opacity", options.opacity.toFixed(2));
    if (options.maxDim !== undefined) sp.set("max_dim", String(options.maxDim));
    if (options.palette) sp.set("palette", options.palette);
    const qs = sp.toString();
    return `${this.baseUrl}/v1/analyses/${encodeURIComponent(analysisId)}/layers/${encodeURIComponent(
      layerId
    )}/preview${qs ? `?${qs}` : ""}`;
  }

  buildDatasetPreviewUrl(datasetId: string, maxDim = 512): string {
    return `${this.baseUrl}/v1/datasets/${encodeURIComponent(datasetId)}/preview?max_dim=${maxDim}`;
  }

  // ---- Stage 06A/06B/06C Navigator Mission Planning Endpoints ----

  listMissionProfiles(opts?: ApiRequestOptions): Promise<{ profiles: BuiltinMissionProfile[] }> {
    return this.requestJson<{ profiles: BuiltinMissionProfile[] }>(
      "/v1/mission-profiles",
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  submitLandingOptimization(
    analysisId: string,
    payload: LandingOptimizeRequestPayload,
    opts?: ApiRequestOptions
  ): Promise<MissionJobAcceptedResponse> {
    return this.requestJson<MissionJobAcceptedResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/landing`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      opts
    );
  }

  listLandingResults(
    analysisId: string,
    opts?: ApiRequestOptions
  ): Promise<MissionResultsListResponse<LandingOptimizationResult>> {
    return this.requestJson<MissionResultsListResponse<LandingOptimizationResult>>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/landing`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  submitRoverRoute(
    analysisId: string,
    payload: RoverRouteRequestPayload,
    opts?: ApiRequestOptions
  ): Promise<MissionJobAcceptedResponse> {
    return this.requestJson<MissionJobAcceptedResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/rover`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      opts
    );
  }

  listRoverResults(
    analysisId: string,
    opts?: ApiRequestOptions
  ): Promise<MissionResultsListResponse<RoverRouteResult>> {
    return this.requestJson<MissionResultsListResponse<RoverRouteResult>>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/rover`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  // ---- Stage 06D & 06E Simulation, Scenario & Comparison Endpoints ----

  submitSimulation(
    analysisId: string,
    payload: SimulationRunRequestPayload,
    opts?: ApiRequestOptions
  ): Promise<MissionJobAcceptedResponse> {
    return this.requestJson<MissionJobAcceptedResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/simulations`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      opts
    );
  }

  listSimulations(
    analysisId: string,
    opts?: ApiRequestOptions
  ): Promise<MissionResultsListResponse<TouchdownSimulationResult>> {
    return this.requestJson<MissionResultsListResponse<TouchdownSimulationResult>>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/simulations`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  createScenario(
    analysisId: string,
    payload: MissionScenarioCreatePayload,
    opts?: ApiRequestOptions
  ): Promise<MissionScenarioRecord> {
    return this.requestJson<MissionScenarioRecord>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/scenarios`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      opts
    );
  }

  listScenarios(
    analysisId: string,
    opts?: ApiRequestOptions
  ): Promise<{ analysis_id: string; count: number; scenarios: MissionScenarioRecord[] }> {
    return this.requestJson<{ analysis_id: string; count: number; scenarios: MissionScenarioRecord[] }>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/scenarios`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  submitComparison(
    analysisId: string,
    payload: MissionComparisonRequestPayload,
    opts?: ApiRequestOptions
  ): Promise<MissionJobAcceptedResponse> {
    return this.requestJson<MissionJobAcceptedResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/comparisons`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      opts
    );
  }

  listComparisons(
    analysisId: string,
    opts?: ApiRequestOptions
  ): Promise<MissionResultsListResponse<MissionComparisonResult>> {
    return this.requestJson<MissionResultsListResponse<MissionComparisonResult>>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/comparisons`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  getMissionCapabilities(
    analysisId: string,
    opts?: ApiRequestOptions
  ): Promise<MissionCapabilitiesResponse> {
    return this.requestJson<MissionCapabilitiesResponse>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/mission-capabilities`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }

  checkHeightClearance(
    analysisId: string,
    payload: { underbody_clearance_m: number; use_synthetic_fixture: boolean },
    opts?: ApiRequestOptions
  ): Promise<HeightClearanceCheckResult> {
    return this.requestJson<HeightClearanceCheckResult>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/mission-height-check`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      opts
    );
  }

  duplicateScenario(
    analysisId: string,
    scenarioId: string,
    payload: {
      label: string;
      notes?: string;
      profile_id?: string | null;
      distribution?: Record<string, unknown>;
      search_settings?: Record<string, unknown>;
      screening_mode?: "strict_scientific" | "exploratory_mapped_only";
      stage_mode?: "screening" | "finalist" | "two_stage";
    },
    opts?: ApiRequestOptions
  ): Promise<MissionScenarioRecord> {
    return this.requestJson<MissionScenarioRecord>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/scenarios/${encodeURIComponent(scenarioId)}/duplicate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      opts
    );
  }

  getMissionReport(
    analysisId: string,
    opts?: ApiRequestOptions
  ): Promise<MissionReportBundle> {
    return this.requestJson<MissionReportBundle>(
      `/v1/analyses/${encodeURIComponent(analysisId)}/mission-report`,
      { method: "GET", isIdempotent: true },
      opts
    );
  }
}

export const lunarisApi = new LunarisApiClient(DEFAULT_BACKEND_URL);
