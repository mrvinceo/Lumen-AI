import firebaseConfig from "../../firebase-applet-config.json";
import { db, auth } from "../firebase";
import { doc, getDoc } from "firebase/firestore";

export interface AnalyticsConfig {
  gaMeasurementId: string;
  gtmContainerId: string;
  enabled: boolean;
  trackWidgets: boolean;
  source?: string;
}

declare global {
  interface Window {
    dataLayer?: any[];
    gtag?: (...args: any[]) => void;
  }
}

export const GA_ID_REGEX = /^G-[A-Z0-9]{4,20}$/i;
export const GTM_ID_REGEX = /^GTM-[A-Z0-9]{4,20}$/i;

export function isValidGaId(id: string): boolean {
  return GA_ID_REGEX.test(id.trim());
}

export function isValidGtmId(id: string): boolean {
  return GTM_ID_REGEX.test(id.trim());
}

const DEFAULT_CONFIG: AnalyticsConfig = {
  gaMeasurementId: "",
  gtmContainerId: "",
  enabled: true,
  trackWidgets: true,
};

let currentConfig: AnalyticsConfig = { ...DEFAULT_CONFIG };
const injectedGaIds = new Set<string>();
const injectedGtmIds = new Set<string>();
let lastTrackedPath: string | null = null;

const BLOCKED_PARAM_KEYS = /email|uid|userid|user_id|token|password|secret|prompt|message|text|content/i;

export function isWidgetPath(pathname: string = window.location.pathname): boolean {
  return (
    pathname.startsWith("/widget") ||
    pathname.startsWith("/activity") ||
    pathname.startsWith("/lti")
  );
}

function shouldTrackCurrentContext(pathname?: string): boolean {
  if (!currentConfig.enabled) return false;
  const targetPath = pathname || window.location.pathname;
  if (!currentConfig.trackWidgets && isWidgetPath(targetPath)) {
    return false;
  }
  return true;
}

function sanitizeParams(
  params?: Record<string, unknown>
): Record<string, string | number | boolean> {
  if (!params || typeof params !== "object") return {};
  const clean: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(params)) {
    if (BLOCKED_PARAM_KEYS.test(key)) continue;
    if (typeof val === "string") {
      clean[key] = val.slice(0, 120);
    } else if (typeof val === "number" && Number.isFinite(val)) {
      clean[key] = val;
    } else if (typeof val === "boolean") {
      clean[key] = val;
    }
  }
  return clean;
}

function ensureDataLayer(): any[] {
  if (!Array.isArray(window.dataLayer)) {
    window.dataLayer = [];
  }
  return window.dataLayer;
}

function injectGtmScript(gtmId: string) {
  if (!isValidGtmId(gtmId) || injectedGtmIds.has(gtmId)) return;
  const existing = document.querySelector(`script[data-lumen-gtm="${gtmId}"]`);
  if (existing) {
    injectedGtmIds.add(gtmId);
    return;
  }

  const dataLayer = ensureDataLayer();
  dataLayer.push({ "gtm.start": new Date().getTime(), event: "gtm.js" });

  const script = document.createElement("script");
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(gtmId)}`;
  script.setAttribute("data-lumen-gtm", gtmId);
  document.head.appendChild(script);

  injectedGtmIds.add(gtmId);
}

function injectGa4Script(gaId: string) {
  if (!isValidGaId(gaId) || injectedGaIds.has(gaId)) return;
  const existing = document.querySelector(`script[data-lumen-ga="${gaId}"]`);

  ensureDataLayer();
  if (typeof window.gtag !== "function") {
    window.gtag = function gtag() {
      // eslint-disable-next-line prefer-rest-params
      ensureDataLayer().push(arguments);
    };
    window.gtag("js", new Date());
  }

  if (!existing) {
    const script = document.createElement("script");
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`;
    script.setAttribute("data-lumen-ga", gaId);
    document.head.appendChild(script);
  }

  // Disable automatic initial page_view so SPA router tracking avoids double-counting
  window.gtag("config", gaId, { send_page_view: false });
  injectedGaIds.add(gaId);
}

export function getAnalyticsConfig(): AnalyticsConfig {
  return { ...currentConfig };
}

export function initAnalytics(config: Partial<AnalyticsConfig>): AnalyticsConfig {
  const rawGa = (config.gaMeasurementId ?? currentConfig.gaMeasurementId ?? "").trim().toUpperCase();
  const rawGtm = (config.gtmContainerId ?? currentConfig.gtmContainerId ?? "").trim().toUpperCase();

  currentConfig = {
    gaMeasurementId: rawGa && isValidGaId(rawGa) ? rawGa : "",
    gtmContainerId: rawGtm && isValidGtmId(rawGtm) ? rawGtm : "",
    enabled: config.enabled ?? currentConfig.enabled,
    trackWidgets: config.trackWidgets ?? currentConfig.trackWidgets,
    source: config.source ?? currentConfig.source,
  };

  if (typeof window === "undefined" || typeof document === "undefined") {
    return getAnalyticsConfig();
  }

  if (!shouldTrackCurrentContext()) {
    return getAnalyticsConfig();
  }

  if (currentConfig.gtmContainerId) {
    injectGtmScript(currentConfig.gtmContainerId);
  }
  if (currentConfig.gaMeasurementId) {
    injectGa4Script(currentConfig.gaMeasurementId);
  }

  return getAnalyticsConfig();
}

export function reconfigureAnalytics(
  config: Partial<AnalyticsConfig>,
  trackInitialView = false
): AnalyticsConfig {
  const updated = initAnalytics(config);
  if (trackInitialView && updated.enabled && (updated.gaMeasurementId || updated.gtmContainerId)) {
    const currentPath = window.location.pathname + window.location.search;
    if (lastTrackedPath !== currentPath) {
      trackPageView(currentPath, document.title);
    }
  }
  return updated;
}

export function trackPageView(
  path: string,
  title?: string,
  extraParams?: Record<string, string | number | boolean>
) {
  if (typeof window === "undefined") return;
  const pathnameOnly = path.split("?")[0];
  if (!shouldTrackCurrentContext(pathnameOnly)) return;

  const hasGa = Boolean(currentConfig.gaMeasurementId && injectedGaIds.has(currentConfig.gaMeasurementId));
  const hasGtm = Boolean(currentConfig.gtmContainerId && injectedGtmIds.has(currentConfig.gtmContainerId));
  if (!hasGa && !hasGtm) return;

  lastTrackedPath = path;

  const pageTitle = title || document.title || "Lumen";
  const safeExtra = sanitizeParams(extraParams);
  const payload = {
    page_path: path,
    page_location: window.location.origin + path,
    page_title: pageTitle,
    is_widget: isWidgetPath(pathnameOnly),
    ...safeExtra,
  };

  if (hasGa && typeof window.gtag === "function") {
    window.gtag("event", "page_view", payload);
  }

  if (hasGtm) {
    ensureDataLayer().push({
      event: "lumen_page_view",
      ...payload,
    });
  }
}

export function trackEvent(
  eventName: string,
  params?: Record<string, string | number | boolean | undefined>
) {
  if (typeof window === "undefined" || !eventName) return;
  if (!shouldTrackCurrentContext()) return;

  const hasGa = Boolean(currentConfig.gaMeasurementId && injectedGaIds.has(currentConfig.gaMeasurementId));
  const hasGtm = Boolean(currentConfig.gtmContainerId && injectedGtmIds.has(currentConfig.gtmContainerId));
  if (!hasGa && !hasGtm) return;

  const cleanEventName = eventName.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 40);
  const safeParams = sanitizeParams({
    ...params,
    is_widget: isWidgetPath(window.location.pathname),
  });

  if (hasGa && typeof window.gtag === "function") {
    window.gtag("event", cleanEventName, safeParams);
  }

  if (hasGtm) {
    ensureDataLayer().push({
      event: cleanEventName,
      ...safeParams,
    });
  }
}

export async function loadAnalyticsFromRuntime(): Promise<AnalyticsConfig> {
  const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env || {};
  const envGa = (viteEnv.VITE_GA_MEASUREMENT_ID || "").trim();
  const envGtm = (viteEnv.VITE_GTM_ID || "").trim();
  const fbGa = ((firebaseConfig as any)?.measurementId || "").trim();

  // Bootstrap immediately from env or firebase config if valid
  initAnalytics({
    gaMeasurementId: envGa || fbGa,
    gtmContainerId: envGtm,
    enabled: true,
    trackWidgets: true,
    source: envGa || envGtm ? "env" : fbGa ? "firebase_config" : "unconfigured",
  });

  // Fetch authoritative runtime config saved by admin on server
  try {
    const res = await fetch("/api/analytics/config");
    if (res.ok) {
      const data = await res.json();
      const merged = reconfigureAnalytics({
        gaMeasurementId: data.gaMeasurementId ?? "",
        gtmContainerId: data.gtmContainerId ?? "",
        enabled: data.enabled ?? true,
        trackWidgets: data.trackWidgets ?? true,
        source: data.source || "server",
      }, false);
      return merged;
    }
  } catch (err) {
    console.warn("[Analytics] Failed to fetch server analytics config:", err);
  }

  // Fallback to Firestore if signed in
  try {
    if (auth.currentUser) {
      const snap = await getDoc(doc(db, "settings", "google_analytics"));
      if (snap.exists()) {
        const data = snap.data();
        return reconfigureAnalytics({
          gaMeasurementId: data.gaMeasurementId ?? "",
          gtmContainerId: data.gtmContainerId ?? "",
          enabled: data.enabled ?? true,
          trackWidgets: data.trackWidgets ?? true,
          source: "firestore",
        }, false);
      }
    }
  } catch {
    // Ignore permission or network fallback errors
  }

  return getAnalyticsConfig();
}
