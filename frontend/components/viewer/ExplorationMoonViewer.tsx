"use client";

import React, { useEffect, useRef, useState } from "react";
import type * as CesiumNS from "cesium";
import { AlertTriangle, KeyRound, Loader2 } from "lucide-react";
import { DEFAULT_BACKEND_URL } from "@/lib/api/client";
import { LUNAR_RADIUS_M, normalizeLonEast180 } from "@/lib/lunar/coordinates";
import {
  LUNAR_CRATERS,
  LUNAR_LANDING_SITES,
  LUNAR_MARIA,
  findLandmarkById,
  type LunarLandmark,
} from "@/lib/lunar/landmarks";
import { TREK_SCIENTIFIC_LAYERS } from "@/lib/lunar/trekLayers";
import {
  REGIONAL_NAC_LAYERS,
  SATELLITE_LAYERS,
  findHighResCoverageAt,
  findNearestHighResRegion,
} from "@/lib/lunar/satelliteLayers";

export type ExplorationViewLayer = "photorealistic" | "scientific" | "satellite";

export interface InspectedMoonLocation {
  lonDeg: number;
  latDeg: number;
  nearestLandmark: LunarLandmark | null;
  nearestDistanceKm: number | null;
}

export interface ExplorationMoonViewerProps {
  viewLayer: ExplorationViewLayer;
  cameraCommand: { kind: string; seq: number } | null;
  flyToTarget?: { lonDeg: number; latDeg: number; altitudeM?: number; seq: number } | null;
  selectedLandmarkId?: string | null;
  showCraters?: boolean;
  showMaria?: boolean;
  showLandingSites?: boolean;
  scientificLayersEnabled?: Record<string, boolean>;
  scientificLayerOpacities?: Record<string, number>;
  satelliteLayersEnabled?: Record<string, boolean>;
  satelliteLayerOpacities?: Record<string, number>;
  autoHighResOnZoom?: boolean;
  showCoverageBounds?: boolean;
  onCameraChange: (readout: { lonDeg: number | null; latDeg: number | null; altitudeM: number | null }) => void;
  onInspectLocation?: (loc: InspectedMoonLocation) => void;
  onSelectLandmark?: (landmark: LunarLandmark) => void;
  onSwitchToScientific?: () => void;
  onSwitchToSatellite?: () => void;
  onSwitchToDiscovery?: () => void;
}

const CESIUM_MOON_ASSET_ID = 2684829;
const TREK_MATRIX_LABELS = ["0", "1", "2", "3", "4", "5", "6", "7", "8"];

let cesiumLoadPromise: Promise<typeof CesiumNS> | null = null;

function ensureCesiumLoaded(): Promise<typeof CesiumNS> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("CesiumJS requires a browser environment."));
  }
  const win = window as unknown as {
    Cesium?: typeof CesiumNS;
    CESIUM_BASE_URL?: string;
  };
  win.CESIUM_BASE_URL = "/cesium";

  if (win.Cesium) {
    return Promise.resolve(win.Cesium);
  }

  if (!document.querySelector('link[data-lunaris-cesium-css="1"]')) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/cesium/Widgets/widgets.css";
    link.dataset.lunarisCesiumCss = "1";
    document.head.appendChild(link);
  }

  if (!cesiumLoadPromise) {
    cesiumLoadPromise = new Promise<typeof CesiumNS>((resolve, reject) => {
      const finish = () => {
        if (win.Cesium) {
          resolve(win.Cesium);
        } else {
          cesiumLoadPromise = null;
          reject(new Error("Cesium global did not initialize after loading /cesium/Cesium.js"));
        }
      };

      const existing = document.querySelector<HTMLScriptElement>('script[data-lunaris-cesium-js="1"]');
      if (existing) {
        existing.addEventListener("load", finish, { once: true });
        existing.addEventListener(
          "error",
          () => {
            cesiumLoadPromise = null;
            reject(new Error("Failed to load /cesium/Cesium.js"));
          },
          { once: true }
        );
        return;
      }

      const script = document.createElement("script");
      script.src = "/cesium/Cesium.js";
      script.async = true;
      script.dataset.lunarisCesiumJs = "1";
      script.onload = finish;
      script.onerror = () => {
        cesiumLoadPromise = null;
        reject(new Error("Failed to load /cesium/Cesium.js"));
      };
      document.head.appendChild(script);
    });
  }

  return cesiumLoadPromise;
}

function sphericalDistanceKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const rad = Math.PI / 180;
  const p1 = lat1 * rad;
  const p2 = lat2 * rad;
  const dp = (lat2 - lat1) * rad;
  const dl = (lon2 - lon1) * rad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return (2 * LUNAR_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))) / 1000;
}

function findNearestLandmark(lonDeg: number, latDeg: number): {
  nearest: LunarLandmark | null;
  distanceKm: number | null;
} {
  const all = [...LUNAR_LANDING_SITES, ...LUNAR_CRATERS, ...LUNAR_MARIA];
  let best: LunarLandmark | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const lm of all) {
    const d = sphericalDistanceKm(lonDeg, latDeg, lm.lonDeg, lm.latDeg);
    if (d < bestDist) {
      bestDist = d;
      best = lm;
    }
  }
  return {
    nearest: best,
    distanceKm: Number.isFinite(bestDist) ? Number(bestDist.toFixed(1)) : null,
  };
}

export default function ExplorationMoonViewer({
  viewLayer,
  cameraCommand,
  flyToTarget = null,
  selectedLandmarkId = null,
  showCraters = true,
  showMaria = true,
  showLandingSites = true,
  scientificLayersEnabled,
  scientificLayerOpacities,
  satelliteLayersEnabled,
  satelliteLayerOpacities,
  autoHighResOnZoom = true,
  showCoverageBounds = true,
  onCameraChange,
  onInspectLocation,
  onSelectLandmark,
  onSwitchToScientific,
  onSwitchToSatellite,
  onSwitchToDiscovery,
}: ExplorationMoonViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const cesiumRef = useRef<typeof CesiumNS | null>(null);
  const viewerRef = useRef<CesiumNS.Viewer | null>(null);
  const moonTilesetRef = useRef<CesiumNS.Cesium3DTileset | null>(null);
  const trekLayersMapRef = useRef<Map<string, CesiumNS.ImageryLayer>>(new Map());
  const satLayersMapRef = useRef<Map<string, CesiumNS.ImageryLayer>>(new Map());
  const coverageDataSourceRef = useRef<CesiumNS.CustomDataSource | null>(null);
  const landmarksDataSourceRef = useRef<CesiumNS.CustomDataSource | null>(null);
  const onInspectRef = useRef(onInspectLocation);
  onInspectRef.current = onInspectLocation;
  const onSelectLandmarkRef = useRef(onSelectLandmark);
  onSelectLandmarkRef.current = onSelectLandmark;

  const [ready, setReady] = useState(false);
  const [loadingTiles, setLoadingTiles] = useState(false);
  const [pendingTileCount, setPendingTileCount] = useState(0);
  const [tilesLoadedCount, setTilesLoadedCount] = useState(0);
  const [tileErrors, setTileErrors] = useState<string | null>(null);
  const [cameraAltM, setCameraAltM] = useState<number>(4_200_000);
  const [cameraCenter, setCameraCenter] = useState<{ lonDeg: number; latDeg: number }>({
    lonDeg: 15,
    latDeg: 10,
  });

  const ionToken = (process.env.NEXT_PUBLIC_CESIUM_ION_TOKEN ?? "").trim();
  const needsIonToken = viewLayer === "photorealistic" && !ionToken;

  // Initialize shared CesiumJS Viewer once (preserving camera across Photorealistic <-> Scientific switches)
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let teardown: (() => void) | null = null;
    const trekMap = trekLayersMapRef.current;
    const satMap = satLayersMapRef.current;

    void ensureCesiumLoaded()
      .then(async (Cesium) => {
        if (cancelled || !hostRef.current) return;

        const prevDefaultEllipsoid = Cesium.Ellipsoid.default;
        Cesium.Ellipsoid.default = Cesium.Ellipsoid.MOON;
        if (ionToken) {
          Cesium.Ion.defaultAccessToken = ionToken;
        }
        cesiumRef.current = Cesium;

        const creditDiv = document.createElement("div");
        creditDiv.style.display = "none";

        const moonGlobe = new Cesium.Globe(Cesium.Ellipsoid.MOON);
        moonGlobe.baseColor = Cesium.Color.fromCssColorString("#0b0f17");
        moonGlobe.enableLighting = false;
        moonGlobe.tileCacheSize = 256;
        moonGlobe.maximumScreenSpaceError = 1.5;

        const viewer = new Cesium.Viewer(host, {
          globe: moonGlobe,
          mapProjection: new Cesium.GeographicProjection(Cesium.Ellipsoid.MOON),
          baseLayer: false,
          baseLayerPicker: false,
          geocoder: false,
          homeButton: false,
          infoBox: false,
          selectionIndicator: false,
          sceneModePicker: false,
          timeline: false,
          animation: false,
          navigationHelpButton: false,
          fullscreenButton: false,
          creditContainer: creditDiv,
          skyBox: false,
          skyAtmosphere: false,
          shadows: true,
          requestRenderMode: false,
        });

        viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#06090f");
        viewer.scene.light = new Cesium.SunLight();

        const ctrl = viewer.scene.screenSpaceCameraController;
        ctrl.enableRotate = true;
        ctrl.enableTranslate = true;
        ctrl.enableZoom = true;
        ctrl.enableTilt = true;
        ctrl.enableLook = true;
        ctrl.minimumZoomDistance = 120;
        ctrl.maximumZoomDistance = 15_000_000;

        // Pre-mount NASA Moon Trek WMTS Scientific layers on the Moon Globe
        const geoScheme = new Cesium.GeographicTilingScheme({
          ellipsoid: Cesium.Ellipsoid.MOON,
          numberOfLevelZeroTilesX: 2,
          numberOfLevelZeroTilesY: 1,
        });
        for (const spec of TREK_SCIENTIFIC_LAYERS) {
          const labels = Array.from({ length: spec.maxLevel + 1 }, (_, i) => String(i));
          const provider = new Cesium.WebMapTileServiceImageryProvider({
            url: spec.urlTemplate,
            layer: spec.wmtsLayerId,
            style: "default",
            format: "image/png",
            tileMatrixSetID: "default028mm",
            tileMatrixLabels: labels,
            tilingScheme: geoScheme,
            rectangle: Cesium.Rectangle.fromDegrees(...spec.bounds),
            maximumLevel: spec.maxLevel,
            credit: new Cesium.Credit(`NASA Moon Trek (${spec.instrument})`),
          });
          provider.errorEvent.addEventListener((err) => {
            setTileErrors((prev) => prev || `NASA Trek WMTS notice (${spec.wmtsLayerId}): ${err.message}`);
          });
          const layer = viewer.imageryLayers.addImageryProvider(provider);
          layer.show = false;
          layer.alpha = spec.defaultOpacity;
          trekMap.set(spec.id, layer);
        }

        // Pre-mount Satellite View layers (Global LROC WAC + Regional High-Res LROC NAC)
        const apiBase = DEFAULT_BACKEND_URL.replace(/\/+$/, "");
        for (const spec of SATELLITE_LAYERS) {
          const rect = Cesium.Rectangle.fromDegrees(...spec.bounds);
          if (spec.wmtsLayerId) {
            const labels = Array.from({ length: spec.maxLevel + 1 }, (_, i) => String(i));
            const provider = new Cesium.WebMapTileServiceImageryProvider({
              url: `https://trek.nasa.gov/tiles/Moon/EQ/${spec.wmtsLayerId}/1.0.0/default/default028mm/{TileMatrix}/{TileRow}/{TileCol}.png`,
              layer: spec.wmtsLayerId,
              style: "default",
              format: "image/png",
              tileMatrixSetID: "default028mm",
              tileMatrixLabels: labels,
              tilingScheme: geoScheme,
              rectangle: rect,
              maximumLevel: spec.maxLevel,
              credit: new Cesium.Credit(spec.source),
            });
            provider.errorEvent.addEventListener((err) => {
              setTileErrors((prev) => prev || `Satellite tile notice (${spec.name}): ${err.message}`);
            });
            const layer = viewer.imageryLayers.addImageryProvider(provider);
            layer.show = false;
            layer.alpha = spec.defaultOpacity;
            satMap.set(spec.id, layer);
          } else if (spec.singleTilePath) {
            try {
              const provider = await Cesium.SingleTileImageryProvider.fromUrl(
                `${apiBase}${spec.singleTilePath}`,
                {
                  rectangle: rect,
                  ellipsoid: Cesium.Ellipsoid.MOON,
                  credit: new Cesium.Credit(spec.source),
                }
              );
              if (!cancelled && !viewer.isDestroyed()) {
                const layer = viewer.imageryLayers.addImageryProvider(provider);
                layer.show = false;
                layer.alpha = spec.defaultOpacity;
                satMap.set(spec.id, layer);
              }
            } catch {
              // Local backend may be offline; regional NAC asset remains optional
            }
          }
        }

        const covDs = new Cesium.CustomDataSource("lunaris-satellite-coverage");
        void viewer.dataSources.add(covDs);
        coverageDataSourceRef.current = covDs;

        const lmDs = new Cesium.CustomDataSource("lunaris-exploration-landmarks");
        void viewer.dataSources.add(lmDs);
        landmarksDataSourceRef.current = lmDs;
        viewerRef.current = viewer;

        viewer.camera.setView({
          destination: Cesium.Cartesian3.fromDegrees(15.0, 10.0, 4_200_000, Cesium.Ellipsoid.MOON),
          orientation: { heading: 0, pitch: Cesium.Math.toRadians(-90), roll: 0 },
        });

        // Stream official Cesium Moon 3D Tiles when ion token is present
        let removeTileProgress: (() => void) | null = null;
        if (ionToken) {
          setLoadingTiles(true);
          try {
            const moonTileset = await Cesium.Cesium3DTileset.fromIonAssetId(CESIUM_MOON_ASSET_ID, {
              enableCollision: true,
              maximumScreenSpaceError: 8,
              dynamicScreenSpaceError: true,
            });
            if (!cancelled && !viewer.isDestroyed()) {
              moonTileset.show = viewLayer === "photorealistic";
              viewer.scene.primitives.add(moonTileset);
              moonTilesetRef.current = moonTileset;
              removeTileProgress = moonTileset.tileLoad.addEventListener(() => {
                setTilesLoadedCount((c) => c + 1);
              });
            }
          } catch (err) {
            if (!cancelled) {
              setTileErrors(
                err instanceof Error
                  ? `Cesium Moon 3D Tiles error: ${err.message}`
                  : `Failed to stream Cesium Moon 3D Tiles (Asset ${CESIUM_MOON_ASSET_ID}).`
              );
            }
          } finally {
            if (!cancelled) setLoadingTiles(false);
          }
        }

        const handleCameraMove = () => {
          try {
            const carto = Cesium.Ellipsoid.MOON.cartesianToCartographic(viewer.camera.position);
            if (carto) {
              const lonDeg = normalizeLonEast180(Cesium.Math.toDegrees(carto.longitude));
              const latDeg = Cesium.Math.toDegrees(carto.latitude);
              setCameraAltM(carto.height);
              setCameraCenter({ lonDeg, latDeg });
              onCameraChange({
                lonDeg,
                latDeg,
                altitudeM: carto.height,
              });
            }
          } catch {
            // Ignore transient move errors during teardown
          }
        };
        const removeMoveListener = viewer.camera.changed.addEventListener(handleCameraMove);
        handleCameraMove();

        const removeGlobeProgress = viewer.scene.globe.tileLoadProgressEvent.addEventListener((remaining: number) => {
          setPendingTileCount(remaining);
          setLoadingTiles(remaining > 0);
        });

        const clickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
        clickHandler.setInputAction((movement: { position: CesiumNS.Cartesian2 }) => {
          // 1. Check if user clicked a lunar landmark / landing-site / crater marker
          const picked = viewer.scene.pick(movement.position) as { id?: { id?: string } } | undefined;
          const entityId = picked?.id?.id;
          if (typeof entityId === "string" && entityId.startsWith("exp_lm_")) {
            const lm = findLandmarkById(entityId.slice("exp_lm_".length));
            if (lm) {
              onSelectLandmarkRef.current?.(lm);
              return;
            }
          }

          if (!onInspectRef.current) return;
          const cartesian = viewer.scene.pickPosition(movement.position) ??
            (() => {
              const ray = viewer.camera.getPickRay(movement.position);
              return ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined;
            })();
          if (!cartesian) return;
          const carto = Cesium.Ellipsoid.MOON.cartesianToCartographic(cartesian);
          if (!carto) return;
          const lonDeg = Number(normalizeLonEast180(Cesium.Math.toDegrees(carto.longitude)).toFixed(4));
          const latDeg = Number(Cesium.Math.toDegrees(carto.latitude).toFixed(4));
          const { nearest, distanceKm } = findNearestLandmark(lonDeg, latDeg);
          onInspectRef.current({
            lonDeg,
            latDeg,
            nearestLandmark: nearest,
            nearestDistanceKm: distanceKm,
          });
        }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

        clickHandler.setInputAction((movement: { endPosition: CesiumNS.Cartesian2 }) => {
          const picked = viewer.scene.pick(movement.endPosition) as { id?: { id?: string } } | undefined;
          const isLandmark = typeof picked?.id?.id === "string" && picked.id.id.startsWith("exp_lm_");
          viewer.scene.canvas.style.cursor = isLandmark ? "pointer" : "grab";
        }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

        const resizeObserver = new ResizeObserver(() => {
          if (!viewer.isDestroyed()) viewer.resize();
        });
        resizeObserver.observe(host);

        setReady(true);
        teardown = () => {
          clickHandler.destroy();
          resizeObserver.disconnect();
          removeMoveListener();
          removeGlobeProgress();
          if (removeTileProgress) removeTileProgress();
          trekMap.clear();
          satMap.clear();
          moonTilesetRef.current = null;
          coverageDataSourceRef.current = null;
          landmarksDataSourceRef.current = null;
          viewerRef.current = null;
          Cesium.Ellipsoid.default = prevDefaultEllipsoid;
          if (!viewer.isDestroyed()) viewer.destroy();
        };
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadingTiles(false);
          setTileErrors(err instanceof Error ? err.message : "Failed to initialize CesiumJS Exploration viewer.");
        }
      });

    return () => {
      cancelled = true;
      setReady(false);
      if (teardown) teardown();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ionToken]);

  // Seamless Mode Switching across Photorealistic, Scientific, and Satellite views (single shared Viewer)
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!ready || !viewer || viewer.isDestroyed()) return;

    const isPhoto = viewLayer === "photorealistic";
    const isSci = viewLayer === "scientific";
    const isSat = viewLayer === "satellite";

    viewer.scene.globe.show = !isPhoto;
    if (moonTilesetRef.current) {
      moonTilesetRef.current.show = isPhoto;
    }

    const trekMap = trekLayersMapRef.current;
    for (const spec of TREK_SCIENTIFIC_LAYERS) {
      const layer = trekMap.get(spec.id);
      if (!layer) continue;
      layer.show = isSci && (scientificLayersEnabled?.[spec.id] ?? spec.defaultEnabled);
      layer.alpha = scientificLayerOpacities?.[spec.id] ?? spec.defaultOpacity;
    }

    const satMap = satLayersMapRef.current;
    const highResZoomActive = !autoHighResOnZoom || cameraAltM <= 650_000;
    for (const spec of SATELLITE_LAYERS) {
      const layer = satMap.get(spec.id);
      if (!layer) continue;
      const enabled = satelliteLayersEnabled?.[spec.id] ?? spec.defaultEnabled;
      const lodAllowed = spec.kind === "global_wac" || highResZoomActive;
      layer.show = isSat && enabled && lodAllowed;
      layer.alpha = satelliteLayerOpacities?.[spec.id] ?? spec.defaultOpacity;
    }
  }, [
    ready,
    viewLayer,
    scientificLayersEnabled,
    scientificLayerOpacities,
    satelliteLayersEnabled,
    satelliteLayerOpacities,
    autoHighResOnZoom,
    cameraAltM,
  ]);

  // Render high-resolution NAC coverage boundaries in Satellite View
  useEffect(() => {
    const Cesium = cesiumRef.current;
    const covDs = coverageDataSourceRef.current;
    if (!ready || !Cesium || !covDs) return;

    covDs.entities.removeAll();
    if (viewLayer !== "satellite" || !showCoverageBounds) return;

    for (const spec of REGIONAL_NAC_LAYERS) {
      const enabled = satelliteLayersEnabled?.[spec.id] ?? spec.defaultEnabled;
      if (!enabled) continue;
      const [w, s, e, n] = spec.bounds;
      const cLon = (w + e) / 2;
      const cLat = (s + n) / 2;
      covDs.entities.add({
        id: `sat_cov_${spec.id}`,
        polygon: {
          hierarchy: Cesium.Cartesian3.fromDegreesArray([w, s, e, s, e, n, w, n], Cesium.Ellipsoid.MOON),
          material: Cesium.Color.fromCssColorString("#38bdf8").withAlpha(0.08),
          outline: true,
          outlineColor: Cesium.Color.fromCssColorString("#38bdf8").withAlpha(0.85),
          height: 1500,
        },
        position: Cesium.Cartesian3.fromDegrees(cLon, cLat, 2500, Cesium.Ellipsoid.MOON),
        label: {
          text: `${spec.name.replace(" LROC NAC Mosaic", "").replace(" LROC NAC Orthomosaic", "")} (${spec.resolutionMeters}m NAC)`,
          font: "10px 'JetBrains Mono', monospace",
          fillColor: Cesium.Color.fromCssColorString("#7dd3fc"),
          outlineColor: Cesium.Color.fromCssColorString("#06090f"),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 3_500_000),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
  }, [ready, viewLayer, showCoverageBounds, satelliteLayersEnabled]);

  // Camera navigation commands
  useEffect(() => {
    const Cesium = cesiumRef.current;
    const viewer = viewerRef.current;
    if (!ready || !Cesium || !viewer || viewer.isDestroyed() || !cameraCommand) return;

    const prefersReduced =
      typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const duration = prefersReduced ? 0 : 0.75;

    if (cameraCommand.kind === "reset" || cameraCommand.kind === "global_context") {
      viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(15.0, 10.0, 4_200_000, Cesium.Ellipsoid.MOON),
        orientation: { heading: 0, pitch: Cesium.Math.toRadians(-90), roll: 0 },
        duration,
      });
    } else if (cameraCommand.kind === "zoom_in" || cameraCommand.kind === "zoom_out") {
      const carto = Cesium.Ellipsoid.MOON.cartesianToCartographic(viewer.camera.position);
      const step = Math.max(400, (carto?.height ?? 2000) * 0.35);
      if (cameraCommand.kind === "zoom_in") viewer.camera.zoomIn(step);
      else viewer.camera.zoomOut(step);
    }
  }, [ready, cameraCommand]);

  // Fly to selected lunar landmark or landing site
  useEffect(() => {
    const Cesium = cesiumRef.current;
    const viewer = viewerRef.current;
    if (!ready || !Cesium || !viewer || viewer.isDestroyed() || !flyToTarget) return;

    const prefersReduced =
      typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(
        flyToTarget.lonDeg,
        flyToTarget.latDeg,
        flyToTarget.altitudeM ?? 350_000,
        Cesium.Ellipsoid.MOON
      ),
      orientation: { heading: 0, pitch: Cesium.Math.toRadians(-90), roll: 0 },
      duration: prefersReduced ? 0 : 0.7,
    });
  }, [ready, flyToTarget]);

  // Toggle optional lunar landmarks and highlight selected destination
  useEffect(() => {
    const Cesium = cesiumRef.current;
    const lmDs = landmarksDataSourceRef.current;
    if (!ready || !Cesium || !lmDs) return;

    lmDs.entities.removeAll();
    const addLandmark = (lm: LunarLandmark, colorCss: string, pixelSize: number) => {
      const isSelected = lm.id === selectedLandmarkId;
      lmDs.entities.add({
        id: `exp_lm_${lm.id}`,
        position: Cesium.Cartesian3.fromDegrees(lm.lonDeg, lm.latDeg, 3500, Cesium.Ellipsoid.MOON),
        point: {
          pixelSize: isSelected ? Math.max(12, pixelSize + 5) : pixelSize,
          color: isSelected ? Cesium.Color.fromCssColorString("#38bdf8") : Cesium.Color.fromCssColorString(colorCss),
          outlineColor: isSelected ? Cesium.Color.WHITE : Cesium.Color.BLACK,
          outlineWidth: isSelected ? 2.5 : 1.5,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: lm.name,
          font: isSelected ? "600 12px Inter, sans-serif" : "11px Inter, sans-serif",
          fillColor: Cesium.Color.fromCssColorString(isSelected ? "#7dd3fc" : "#e8edf5"),
          outlineColor: Cesium.Color.fromCssColorString("#080a0f"),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, isSelected ? -18 : -14),
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 9_500_000),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    };

    if (showMaria) {
      for (const m of LUNAR_MARIA) addLandmark(m, "#9c8cff", 6);
    }
    if (showCraters) {
      for (const c of LUNAR_CRATERS) addLandmark(c, "#f2d27f", 6);
    }
    if (showLandingSites) {
      for (const s of LUNAR_LANDING_SITES) addLandmark(s, "#65d9f0", 8);
    }
  }, [ready, showCraters, showMaria, showLandingSites, selectedLandmarkId]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#06090f]">
      <div ref={hostRef} className="h-full w-full" data-testid="exploration-moon-host" />

      {needsIonToken && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-[#06090f]/95 p-6 text-center text-xs text-[var(--text-secondary)]">
          <div className="rounded-full border border-[var(--accent-primary)]/40 bg-[var(--accent-primary)]/10 p-3 text-[var(--accent-primary)]">
            <KeyRound className="h-6 w-6" />
          </div>
          <div className="max-w-lg space-y-2">
            <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
              Cesium ion Token Required for Photorealistic Moon 3D Tiles
            </h2>
            <p className="leading-relaxed">
              Photorealistic View streams official <strong>Cesium Moon 3D Tiles</strong> (Asset ID{" "}
              <code className="font-mono-tech text-[var(--accent-primary)]">{CESIUM_MOON_ASSET_ID}</code>). Set{" "}
              <code className="font-mono-tech">NEXT_PUBLIC_CESIUM_ION_TOKEN</code> in{" "}
              <code className="font-mono-tech">frontend/.env.local</code> and restart the frontend server.
            </p>
            <p className="text-[11px] text-[var(--text-muted)]">
              NASA Moon Trek <strong>Scientific View</strong> works immediately without a Cesium ion token.
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-2">
            {onSwitchToScientific && (
              <button
                type="button"
                onClick={onSwitchToScientific}
                className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-semibold text-[#06090f] hover:brightness-110"
              >
                Open Scientific View (NASA Moon Trek)
              </button>
            )}
            {onSwitchToSatellite && (
              <button
                type="button"
                onClick={onSwitchToSatellite}
                className="rounded-lg border border-sky-400/50 bg-sky-500/15 px-3.5 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/25"
              >
                Open Satellite View (LROC WAC + NAC)
              </button>
            )}
            {onSwitchToDiscovery && (
              <button
                type="button"
                onClick={onSwitchToDiscovery}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                Return to Offline Discovery Mode
              </button>
            )}
          </div>
        </div>
      )}

      {!needsIonToken && (
        <div className="glass-hud pointer-events-none absolute top-16 left-4 z-10 flex max-w-md flex-col gap-1 rounded-lg px-2.5 py-1.5 font-mono-tech text-[10px] text-[var(--text-primary)]">
          <div className="flex items-center gap-2">
            {loadingTiles && <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-primary)]" />}
            <span>
              {viewLayer === "photorealistic"
                ? `Photorealistic · Cesium Moon 3D Tiles${loadingTiles ? " · Streaming..." : ""}`
                : viewLayer === "scientific"
                  ? `SCIENTIFIC · NASA Moon Trek WMTS${pendingTileCount > 0 ? ` · loading ${pendingTileCount} tiles` : ""}`
                  : (() => {
                      const activeNac = findHighResCoverageAt(
                        cameraCenter.lonDeg,
                        cameraCenter.latDeg,
                        satelliteLayersEnabled
                      );
                      if (activeNac && (!autoHighResOnZoom || cameraAltM <= 650_000)) {
                        return `SATELLITE · ${activeNac.name} (${activeNac.resolutionLabel})`;
                      }
                      if (activeNac) {
                        return `SATELLITE · LROC WAC (~100 m/px) · Zoom <650 km for ${activeNac.resolutionMeters} m/px NAC`;
                      }
                      const nearest = findNearestHighResRegion(cameraCenter.lonDeg, cameraCenter.latDeg);
                      return `SATELLITE · LROC WAC (~100 m/px, native LOD) · High-res NAC unavailable here${
                        nearest ? ` (nearest: ${nearest.layer.name.replace(" LROC NAC Mosaic", "")} ${nearest.approxKm.toFixed(0)} km)` : ""
                      }`;
                    })()}
            </span>
          </div>
        </div>
      )}

      {tileErrors && (
        <div className="glass-hud absolute bottom-16 left-4 z-20 flex max-w-md items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-950/80 px-3 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span className="flex-1">{tileErrors}</span>
          <button
            type="button"
            onClick={() => setTileErrors(null)}
            className="rounded border border-amber-400/40 px-2 py-0.5 text-[10px] font-medium text-amber-100 hover:bg-amber-400/20"
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
