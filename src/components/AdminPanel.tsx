import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "motion/react";
import { FolderPlus, RefreshCw, Trash2, ExternalLink, CheckCircle, AlertCircle, Loader2, LogIn, ArrowLeft, Code, Copy, Palette, Plus, GraduationCap, Eye, EyeOff, X, Bot, ClipboardList, Activity, Check, Search, BookOpen, AlertTriangle, Pencil, FileText, Sparkles, Cpu, Layers, Table, Sliders, Shield, Database, BarChart3, Send, ChevronLeft, ChevronRight, Filter } from "lucide-react";
import { db, auth, handleFirestoreError, OperationType } from "../firebase";
import { collection, addDoc, getDocs, deleteDoc, doc, updateDoc, serverTimestamp, query, orderBy, setDoc, where, writeBatch, vector, getDoc, onSnapshot } from "firebase/firestore";
import { signInWithPopup, GoogleAuthProvider } from "firebase/auth";
import { getEmbeddings } from "../lib/gemini";
import { Link } from "react-router-dom";
import { OCALogo } from "./BrandAssets";
import { isValidGaId, isValidGtmId, reconfigureAnalytics, trackEvent, getAnalyticsConfig } from "../lib/analytics";

interface Folder {
  id: string;
  folderId: string;
  name: string;
  status: "pending" | "indexing" | "completed" | "error";
  indexedAt?: any;
  unit?: string;
  persona?: string;
  citation?: boolean;
  /** "staff" = staff desktop only; "all" = student-visible Lumen KB */
  audience?: "staff" | "all";
  errorDetail?: string;
}

export function extractDriveFolderId(input: string): string {
  if (!input || typeof input !== "string") return "";
  const trimmed = input.trim();
  const folderMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (folderMatch) return folderMatch[1];
  const idMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idMatch) return idMatch[1];
  const fileMatch = trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (fileMatch) return fileMatch[1];
  const clean = trimmed.split(/[?#]/)[0].replace(/\/+$/, "");
  const parts = clean.split("/");
  return parts[parts.length - 1];
}

interface FeedbackTheme {
  id: string;
  name: string;
  prompt: string;
  createdAt: any;
}

interface MoodleUnit {
  id: string;
  unitCode: string;
  courseId: number;
  fullname: string;
  status: "pending" | "cataloguing" | "completed" | "error";
  cataloguedAt?: any;
  stats?: {
    sectionsCount: number;
    modulesCount: number;
    assignmentsCount: number;
    pagesCount: number;
    booksCount: number;
    scormsCount: number;
    labelsCount: number;
  };
  modulesLog?: {
    name: string;
    type: string;
    status: "success" | "warning" | "error";
    chunksCount: number;
    details: string;
  }[];
  logs?: {
    level: "info" | "warning" | "error";
    message: string;
    timestamp: string;
  }[];
  errorDetail?: string;
}

interface Persona {
  id: string;
  persona_id: string;
  display_name: string;
  system_prompt: string;
  greeting_message?: string;
  icon?: string;
  visibleInChat?: boolean;
}

interface Activity {
  id: string;
  name: string;
  description?: string;
  personaIds: string[];
  systemPrompt?: string;
  createdAt: any;
  ltiEnabled?: boolean;
}

// Helper to split document text into semantic, context-aware chunks without breaking words or sentences
function splitIntoSemanticChunks(text: string, maxChunkSize = 1200): { text: string; heading?: string }[] {
  if (!text || !text.trim()) return [];
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const rawParagraphs = normalized.split(/\n{2,}/);
  const chunks: { text: string; heading?: string }[] = [];

  let currentHeading = "General Overview";
  let currentChunkBuffer: string[] = [];
  let currentBufferLength = 0;

  const flushBuffer = () => {
    if (currentChunkBuffer.length === 0) return;
    const combined = currentChunkBuffer.join("\n\n").trim();
    if (combined.length > 0) {
      const hasHeading = combined.startsWith("#") || combined.startsWith("[Context:");
      const formatted = hasHeading ? combined : `[Context: ${currentHeading}]\n\n${combined}`;
      chunks.push({ text: formatted, heading: currentHeading });
    }
    currentChunkBuffer = [];
    currentBufferLength = 0;
  };

  for (const para of rawParagraphs) {
    const trimmedPara = para.trim();
    if (!trimmedPara) continue;

    const mdHeadingMatch = trimmedPara.match(/^(#{1,4})\s+(.+)$/m);
    const numberedHeadingMatch = trimmedPara.match(/^(\d+[\.\)]\s+[A-Z][^\n]+)/);

    if (mdHeadingMatch) {
      if (currentBufferLength > 300) flushBuffer();
      currentHeading = mdHeadingMatch[2].trim();
    } else if (numberedHeadingMatch && trimmedPara.length < 150) {
      if (currentBufferLength > 300) flushBuffer();
      currentHeading = numberedHeadingMatch[1].trim();
    }

    if (trimmedPara.length > maxChunkSize) {
      flushBuffer();
      const sentences = trimmedPara.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || [trimmedPara];
      let sentenceBuffer: string[] = [];
      let sentenceLen = 0;

      for (const sent of sentences) {
        const trimmedSent = sent.trim();
        if (!trimmedSent) continue;
        if (sentenceLen + trimmedSent.length + 1 > maxChunkSize && sentenceBuffer.length > 0) {
          const sentText = sentenceBuffer.join(" ").trim();
          chunks.push({
            text: sentText.startsWith("#") || sentText.startsWith("[Context:") ? sentText : `[Context: ${currentHeading}]\n\n${sentText}`,
            heading: currentHeading,
          });
          sentenceBuffer = [];
          sentenceLen = 0;
        }
        sentenceBuffer.push(trimmedSent);
        sentenceLen += trimmedSent.length + 1;
      }
      if (sentenceBuffer.length > 0) {
        const sentText = sentenceBuffer.join(" ").trim();
        chunks.push({
          text: sentText.startsWith("#") || sentText.startsWith("[Context:") ? sentText : `[Context: ${currentHeading}]\n\n${sentText}`,
          heading: currentHeading,
        });
      }
    } else {
      if (currentBufferLength + trimmedPara.length + 2 > maxChunkSize && currentChunkBuffer.length > 0) {
        flushBuffer();
      }
      currentChunkBuffer.push(trimmedPara);
      currentBufferLength += trimmedPara.length + 2;
    }
  }
  flushBuffer();
  return chunks;
}

export default function AdminPanel() {
  const [folders, setFolders] = useState<Folder[]>([]);
  const [themes, setThemes] = useState<FeedbackTheme[]>([]);
  const [moodleUnits, setMoodleUnits] = useState<MoodleUnit[]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [newFolderId, setNewFolderId] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  const [newFolderUnit, setNewFolderUnit] = useState("");
  const [newFolderPersona, setNewFolderPersona] = useState("");
  const [newFolderStaffOnly, setNewFolderStaffOnly] = useState(false);
  const [isBackfillingAudience, setIsBackfillingAudience] = useState(false);
  const [newThemeName, setNewThemeName] = useState("");
  const [newThemePrompt, setNewThemePrompt] = useState("");
  const [editingTheme, setEditingTheme] = useState<FeedbackTheme | null>(null);
  const [newMoodleUnitCode, setNewMoodleUnitCode] = useState("");
  
  const ITEMS_PER_PAGE = 15;

  // Popover modal visibility states
  const [isAddFolderModalOpen, setIsAddFolderModalOpen] = useState(false);
  const [isPersonaModalOpen, setIsPersonaModalOpen] = useState(false);
  const [isActivityModalOpen, setIsActivityModalOpen] = useState(false);
  const [isMoodleModalOpen, setIsMoodleModalOpen] = useState(false);
  const [isThemeModalOpen, setIsThemeModalOpen] = useState(false);

  // Knowledge Base filtering & pagination
  const [folderTypeFilter, setFolderTypeFilter] = useState<"all" | "is_persona" | "not_persona" | "staff_only" | "units">("all");
  const [folderSearchQuery, setFolderSearchQuery] = useState("");
  const [folderPage, setFolderPage] = useState(1);
  const [personaPage, setPersonaPage] = useState(1);
  const [activityPage, setActivityPage] = useState(1);
  const [moodlePage, setMoodlePage] = useState(1);
  const [themePage, setThemePage] = useState(1);

  // Persona form state
  const [newPersonaId, setNewPersonaId] = useState("");
  const [newPersonaName, setNewPersonaName] = useState("");
  const [newPersonaPrompt, setNewPersonaPrompt] = useState("");
  const [newPersonaGreeting, setNewPersonaGreeting] = useState("");
  const [newPersonaVisibleInChat, setNewPersonaVisibleInChat] = useState(true);
  
  // Persona editing state
  const [editingPersona, setEditingPersona] = useState<Persona | null>(null);
  
  const [isLoading, setIsLoading] = useState(false);
  const [notification, setNotification] = useState<{ message: string; type: "success" | "error" | "info" } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [selectedUnitChunks, setSelectedUnitChunks] = useState<any[]>([]);
  const [isChunksModalOpen, setIsChunksModalOpen] = useState(false);
  const [selectedAuditUnit, setSelectedAuditUnit] = useState<MoodleUnit | null>(null);
  const [auditSearchQuery, setAuditSearchQuery] = useState("");
  const [activeAuditTab, setActiveAuditTab] = useState<"checklist" | "logs">("checklist");
  const [viewingUnitCode, setViewingUnitCode] = useState<string | null>(null);
  const [moodleDiagnostic, setMoodleDiagnostic] = useState<{
    auth: boolean | null;
    lookup: boolean | null;
    contents: boolean | null;
    books: boolean | null;
    chapters: boolean | null;
    error?: string;
  } | null>(null);
  const [tokens, setTokens] = useState<any>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [user, setUser] = useState<any>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [globalRateLimit, setGlobalRateLimit] = useState<number>(150);
  const [dailyUsageCount, setDailyUsageCount] = useState<number>(0);
  const [isUpdatingLimit, setIsUpdatingLimit] = useState(false);
  const [embedTab, setEmbedTab] = useState<"chat" | "planner">("chat");
  const [enableEmbedMediaFeedback, setEnableEmbedMediaFeedback] = useState<boolean>(true);
  const [enableEmbedPersona, setEnableEmbedPersona] = useState<boolean>(true);

  const getEmbedQueryString = () => {
    const params = [];
    if (!enableEmbedMediaFeedback) params.push("media=false");
    if (!enableEmbedPersona) params.push("personas=false");
    return params.length > 0 ? "?" + params.join("&") : "";
  };
  const embedQuery = getEmbedQueryString();

  const [activities, setActivities] = useState<Activity[]>([]);
  const [newActivityName, setNewActivityName] = useState("");
  const [newActivityDesc, setNewActivityDesc] = useState("");
  const [newActivitySystemPrompt, setNewActivitySystemPrompt] = useState("");
  const [newActivityPersonas, setNewActivityPersonas] = useState<string[]>([]);
  const [newActivityLti, setNewActivityLti] = useState(true);
  const [editingActivity, setEditingActivity] = useState<Activity | null>(null);
  const [confirmDeleteActivityId, setConfirmDeleteActivityId] = useState<string | null>(null);
  const [activeEmbedCodesId, setActiveEmbedCodesId] = useState<string | null>(null);

  // Document AI / Layout Parser state
  const [docAiStatus, setDocAiStatus] = useState<{
    configured: boolean;
    processorId: string;
    location: string;
    projectId: string;
    enableDocumentAi: boolean;
    activeBackend: string;
    supportedFeatures?: string[];
  } | null>(null);
  const [docAiProcessorInput, setDocAiProcessorInput] = useState("");
  const [docAiLocationInput, setDocAiLocationInput] = useState("us");
  const [docAiProjectIdInput, setDocAiProjectIdInput] = useState("");
  const [docAiEnabledInput, setDocAiEnabledInput] = useState(true);
  const [isSavingDocAi, setIsSavingDocAi] = useState(false);
  const [testSampleInput, setTestSampleInput] = useState(
`# Photography Module 1: Camera Controls & Optics
This module covers foundational exposure mathematics and shutter mechanics.

## Section 1: The Exposure Triangle
The relationship between Aperture, Shutter Speed, and ISO forms the core foundation.

| Setting | Function | Primary Side Effect |
| :--- | :--- | :--- |
| **Aperture (f-stop)** | Controls light via diaphragm opening | Depth of field (bokeh vs sharpness) |
| **Shutter Speed** | Duration sensor is exposed | Motion blur vs freezing action |
| **ISO** | Sensor amplification gain | Digital noise / grain |

### 1.1 Calculating Reciprocal Exposures
When increasing shutter speed by one full stop (e.g., 1/125s to 1/250s), the photographer must open the aperture by one stop or double the ISO to maintain equivalent sensor exposure.
`
  );
  const [isTestingDocAi, setIsTestingDocAi] = useState(false);
  const [docAiTestResult, setDocAiTestResult] = useState<any>(null);

  // Google Analytics 4 & Google Tag Manager state
  const [gaMeasurementIdInput, setGaMeasurementIdInput] = useState("");
  const [gtmContainerIdInput, setGtmContainerIdInput] = useState("");
  const [analyticsEnabledInput, setAnalyticsEnabledInput] = useState(true);
  const [analyticsTrackWidgetsInput, setAnalyticsTrackWidgetsInput] = useState(true);
  const [analyticsSource, setAnalyticsSource] = useState<string>("unconfigured");
  const [isSavingAnalytics, setIsSavingAnalytics] = useState(false);

  useEffect(() => {
    let unsubscribeSettings: (() => void) | null = null;
    let unsubscribeStats: (() => void) | null = null;
    let unsubscribeDocAi: (() => void) | null = null;
    let unsubscribeAnalytics: (() => void) | null = null;

    const unsubscribeAuth = auth.onAuthStateChanged(async (user) => {
      setUser(user);
      setAuthChecked(true);
      let adminOk = false;
      if (user) {
        try {
          // Sync staff and admin claims with backend
          const rawToken = await user.getIdToken();
          await fetch("/api/auth/staff-session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idToken: rawToken }),
          }).catch((e) => console.warn("Staff claims sync failed:", e));

          const token = await user.getIdTokenResult(true);
          adminOk = !!token.claims.admin || user.email?.toLowerCase() === "paulvincent@oca.ac.uk";
        } catch {
          adminOk = user.email?.toLowerCase() === "paulvincent@oca.ac.uk";
        }
      }
      if (adminOk) {
        setIsAdmin(true);
        fetchFolders();
        fetchThemes();
        fetchMoodleUnits();
        fetchPersonas();
        fetchActivities();
        fetchDocAiStatus();
        fetchAnalyticsConfig();
        
        // Real-time listeners for global settings, Document AI, Analytics, and stats
        unsubscribeSettings = onSnapshot(doc(db, "settings", "rate_limit"), (snapshot) => {
          if (snapshot.exists()) {
            setGlobalRateLimit(snapshot.data().value);
          }
        }, (err) => {
          console.warn("Settings listener failed:", err.message);
        });

        unsubscribeDocAi = onSnapshot(doc(db, "settings", "document_ai"), (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.data();
            if (data.processorId !== undefined) setDocAiProcessorInput(data.processorId);
            if (data.location !== undefined) setDocAiLocationInput(data.location);
            if (data.projectId !== undefined) setDocAiProjectIdInput(data.projectId);
            if (data.enableDocumentAi !== undefined) setDocAiEnabledInput(data.enableDocumentAi);
          }
        }, (err) => {
          console.warn("DocAI settings listener failed:", err.message);
        });

        unsubscribeAnalytics = onSnapshot(doc(db, "settings", "google_analytics"), (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.data();
            if (data.gaMeasurementId !== undefined) setGaMeasurementIdInput(data.gaMeasurementId || "");
            if (data.gtmContainerId !== undefined) setGtmContainerIdInput(data.gtmContainerId || "");
            if (data.enabled !== undefined) setAnalyticsEnabledInput(Boolean(data.enabled));
            if (data.trackWidgets !== undefined) setAnalyticsTrackWidgetsInput(Boolean(data.trackWidgets));
          }
        }, (err) => {
          console.warn("Analytics settings listener failed:", err.message);
        });

        unsubscribeStats = onSnapshot(doc(db, "stats", "daily_usage"), (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.data();
            const today = new Date().toISOString().split('T')[0];
            if (data.date === today) {
              setDailyUsageCount(data.count || 0);
            } else {
              setDailyUsageCount(0);
            }
          }
        }, (err) => {
          console.warn("Stats listener failed:", err.message);
        });
      } else {
        setIsAdmin(false);
      }
    });

    const handleOAuthMessage = (event: MessageEvent) => {
      // Legacy handler - can be removed later if using Firebase Auth exclusively
      if (event.data?.type === "OAUTH_AUTH_SUCCESS") {
        setTokens(event.data.tokens);
        localStorage.setItem("gdrive_tokens", JSON.stringify(event.data.tokens));
      }
    };

    window.addEventListener("message", handleOAuthMessage);
    const savedTokens = localStorage.getItem("gdrive_tokens");
    if (savedTokens) setTokens(JSON.parse(savedTokens));

    return () => {
      unsubscribeAuth();
      if (unsubscribeSettings) unsubscribeSettings();
      if (unsubscribeDocAi) unsubscribeDocAi();
      if (unsubscribeAnalytics) unsubscribeAnalytics();
      if (unsubscribeStats) unsubscribeStats();
      window.removeEventListener("message", handleOAuthMessage);
    };
  }, []);

  const fetchFolders = async () => {
    const q = query(collection(db, "folders"), orderBy("name"));
    const snapshot = await getDocs(q);
    setFolders(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Folder)));
  };

  const fetchThemes = async () => {
    const q = query(collection(db, "feedbackThemes"), orderBy("createdAt", "desc"));
    const snapshot = await getDocs(q);
    setThemes(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as FeedbackTheme)));
  };

  const fetchDocAiStatus = async () => {
    try {
      const res = await fetch("/api/document-ai/status");
      if (res.ok) {
        const data = await res.json();
        setDocAiStatus(data);
        if (data.processorId !== undefined) setDocAiProcessorInput(data.processorId || "");
        if (data.location !== undefined) setDocAiLocationInput(data.location || "us");
        if (data.projectId !== undefined) setDocAiProjectIdInput(data.projectId || "");
        if (data.enableDocumentAi !== undefined) setDocAiEnabledInput(data.enableDocumentAi !== false);
      }
    } catch (err) {
      console.warn("Failed to fetch Document AI status:", err);
    }
  };

  const handleSaveDocAiConfig = async () => {
    setIsSavingDocAi(true);
    try {
      // 1. Client-side direct Firestore save for instant persistence
      try {
        await setDoc(doc(db, "settings", "document_ai"), {
          processorId: docAiProcessorInput.trim(),
          location: docAiLocationInput.trim(),
          projectId: docAiProjectIdInput.trim(),
          enableDocumentAi: docAiEnabledInput,
          updatedAt: new Date(),
        }, { merge: true });
      } catch (clientFsErr: any) {
        console.warn("Client-side direct Firestore save skipped/failed:", clientFsErr.message);
      }

      // 2. Server API save for backend synchronization
      const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : "";
      const res = await fetch("/api/document-ai/config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({
          processorId: docAiProcessorInput.trim(),
          location: docAiLocationInput.trim(),
          projectId: docAiProjectIdInput.trim(),
          enableDocumentAi: docAiEnabledInput,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || errJson.details || "Failed to save Document AI settings on server");
      }

      showNotification("Document AI Layout Parser configuration saved!", "success");
      await fetchDocAiStatus();
    } catch (err: any) {
      console.error("Save config error:", err);
      showNotification(err.message || "Failed to save configuration", "error");
    } finally {
      setIsSavingDocAi(false);
    }
  };

  const fetchAnalyticsConfig = async () => {
    try {
      const res = await fetch("/api/analytics/config");
      if (res.ok) {
        const data = await res.json();
        setGaMeasurementIdInput(data.gaMeasurementId || "");
        setGtmContainerIdInput(data.gtmContainerId || "");
        setAnalyticsEnabledInput(data.enabled !== false);
        setAnalyticsTrackWidgetsInput(data.trackWidgets !== false);
        setAnalyticsSource(data.source || "unconfigured");
      }
    } catch (err) {
      console.warn("Failed to fetch analytics config:", err);
    }
  };

  const handleSaveAnalyticsConfig = async () => {
    const cleanGa = gaMeasurementIdInput.trim().toUpperCase();
    const cleanGtm = gtmContainerIdInput.trim().toUpperCase();

    if (cleanGa && !isValidGaId(cleanGa)) {
      showNotification("Invalid GA4 Measurement ID. Expected format: G-XXXXXXXXXX", "error");
      return;
    }
    if (cleanGtm && !isValidGtmId(cleanGtm)) {
      showNotification("Invalid GTM Container ID. Expected format: GTM-XXXXXXX", "error");
      return;
    }

    setIsSavingAnalytics(true);
    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) {
        throw new Error("Please sign in as an administrator to save analytics settings.");
      }

      const res = await fetch("/api/analytics/config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          gaMeasurementId: cleanGa,
          gtmContainerId: cleanGtm,
          enabled: analyticsEnabledInput,
          trackWidgets: analyticsTrackWidgetsInput,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || "Failed to save analytics configuration");
      }

      // Mirror into Firestore settings/google_analytics with admin token
      try {
        await setDoc(doc(db, "settings", "google_analytics"), {
          gaMeasurementId: cleanGa,
          gtmContainerId: cleanGtm,
          enabled: analyticsEnabledInput,
          trackWidgets: analyticsTrackWidgetsInput,
          updatedAt: new Date(),
        }, { merge: true });
      } catch (fsErr: any) {
        console.warn("Client Firestore save for analytics skipped:", fsErr.message);
      }

      setGaMeasurementIdInput(cleanGa);
      setGtmContainerIdInput(cleanGtm);
      setAnalyticsSource("saved_config");

      reconfigureAnalytics({
        gaMeasurementId: cleanGa,
        gtmContainerId: cleanGtm,
        enabled: analyticsEnabledInput,
        trackWidgets: analyticsTrackWidgetsInput,
        source: "saved_config",
      }, true);

      showNotification("Google Analytics & Tag Manager settings saved and applied live!", "success");
    } catch (err: any) {
      console.error("Save analytics config error:", err);
      showNotification(err.message || "Failed to save analytics configuration", "error");
    } finally {
      setIsSavingAnalytics(false);
    }
  };

  const handleSendTestAnalyticsEvent = () => {
    const cleanGa = gaMeasurementIdInput.trim().toUpperCase();
    const cleanGtm = gtmContainerIdInput.trim().toUpperCase();
    if (!analyticsEnabledInput) {
      showNotification("Analytics tracking is currently paused. Enable it first to send a test event.", "info");
      return;
    }
    if (!cleanGa && !cleanGtm) {
      showNotification("Enter a GA4 Measurement ID or GTM Container ID first.", "info");
      return;
    }
    if ((cleanGa && !isValidGaId(cleanGa)) || (cleanGtm && !isValidGtmId(cleanGtm))) {
      showNotification("Please fix the Measurement ID or Container ID format before testing.", "error");
      return;
    }

    reconfigureAnalytics({
      gaMeasurementId: cleanGa,
      gtmContainerId: cleanGtm,
      enabled: analyticsEnabledInput,
      trackWidgets: analyticsTrackWidgetsInput,
    }, false);

    const active = getAnalyticsConfig();
    if (!active.gaMeasurementId && !active.gtmContainerId) {
      showNotification("No valid Analytics or Tag Manager ID is active.", "error");
      return;
    }

    trackEvent("lumen_admin_test_event", {
      surface: "admin_portal",
      has_ga4: Boolean(active.gaMeasurementId),
      has_gtm: Boolean(active.gtmContainerId),
    });

    showNotification(
      "Test event 'lumen_admin_test_event' dispatched! Check GA4 DebugView or GTM Preview.",
      "success"
    );
  };

  const handleRunDocAiTest = async () => {
    if (!testSampleInput.trim()) return;
    setIsTestingDocAi(true);
    setDocAiTestResult(null);
    try {
      const res = await fetch("/api/document-ai/test-parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sampleText: testSampleInput }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.details || data.error || "Test failed");
      setDocAiTestResult(data);
      showNotification(`Successfully parsed ${data.chunks?.length || 0} contextual chunks!`, "success");
    } catch (err: any) {
      showNotification(err.message || "Test execution failed", "error");
    } finally {
      setIsTestingDocAi(false);
    }
  };

  const fetchMoodleUnits = async () => {
    const q = query(collection(db, "moodleUnits"), orderBy("unitCode"));
    const snapshot = await getDocs(q);
    setMoodleUnits(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as MoodleUnit)));
  };

  const fetchPersonas = async () => {
    const q = query(collection(db, "personas"), orderBy("display_name"));
    const snapshot = await getDocs(q);
    setPersonas(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Persona)));
  };

  const fetchActivities = async () => {
    try {
      const q = query(collection(db, "activities"), orderBy("createdAt", "desc"));
      const snapshot = await getDocs(q);
      setActivities(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Activity)));
    } catch (err) {
      console.warn("Error fetching activities:", err);
    }
  };

  const handleSaveActivity = async () => {
    if (!newActivityName || newActivityPersonas.length === 0) {
      showNotification("Please provide a name and select at least one persona.", "error");
      return;
    }
    setIsLoading(true);
    try {
      if (editingActivity) {
        await updateDoc(doc(db, "activities", editingActivity.id), {
          name: newActivityName,
          description: newActivityDesc,
          personaIds: newActivityPersonas,
          systemPrompt: newActivitySystemPrompt,
          ltiEnabled: newActivityLti
        });
        showNotification("Activity updated successfully!", "success");
      } else {
        await addDoc(collection(db, "activities"), {
          name: newActivityName,
          description: newActivityDesc,
          personaIds: newActivityPersonas,
          systemPrompt: newActivitySystemPrompt,
          ltiEnabled: newActivityLti,
          createdAt: serverTimestamp()
        });
        showNotification("Activity created successfully!", "success");
      }
      setNewActivityName("");
      setNewActivityDesc("");
      setNewActivitySystemPrompt("");
      setNewActivityPersonas([]);
      setNewActivityLti(true);
      setEditingActivity(null);
      setIsActivityModalOpen(false);
      fetchActivities();
    } catch (error) {
      console.error("Error saving activity:", error);
      showNotification("Failed to save activity", "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteActivity = async (id: string) => {
    setIsLoading(true);
    try {
      await deleteDoc(doc(db, "activities", id));
      showNotification("Activity deleted successfully!", "success");
      fetchActivities();
    } catch (error) {
      console.error("Error deleting activity:", error);
      showNotification("Failed to delete activity", "error");
    } finally {
      setIsLoading(false);
      setConfirmDeleteActivityId(null);
    }
  };

  const startEditActivity = (act: Activity) => {
    setEditingActivity(act);
    setNewActivityName(act.name);
    setNewActivityDesc(act.description || "");
    setNewActivitySystemPrompt(act.systemPrompt || "");
    setNewActivityPersonas(act.personaIds || []);
    setNewActivityLti(act.ltiEnabled !== false);
    setIsActivityModalOpen(true);
  };

  const startCopyActivity = (act: Activity) => {
    setEditingActivity(null);
    setNewActivityName(`${act.name} (Copy)`);
    setNewActivityDesc(act.description || "");
    setNewActivitySystemPrompt(act.systemPrompt || "");
    setNewActivityPersonas([...(act.personaIds || [])]);
    setNewActivityLti(act.ltiEnabled !== false);
    setIsActivityModalOpen(true);
  };

  const cancelEditActivity = () => {
    setEditingActivity(null);
    setNewActivityName("");
    setNewActivityDesc("");
    setNewActivitySystemPrompt("");
    setNewActivityPersonas([]);
    setNewActivityLti(true);
    setIsActivityModalOpen(false);
  };

  const toggleSelectPersona = (pId: string) => {
    if (newActivityPersonas.includes(pId)) {
      setNewActivityPersonas(newActivityPersonas.filter(id => id !== pId));
    } else {
      setNewActivityPersonas([...newActivityPersonas, pId]);
    }
  };

  const handleUpdateRateLimit = async (newLimit: number) => {
    setIsUpdatingLimit(true);
    try {
      await setDoc(doc(db, "settings", "rate_limit"), { value: newLimit }, { merge: true });
      setGlobalRateLimit(newLimit);
      showNotification(`Daily rate limit updated to ${newLimit} messages`, "success");
    } catch (err: any) {
      console.error("Error updating rate limit:", err);
      showNotification("Failed to update rate limit", "error");
    } finally {
      setIsUpdatingLimit(false);
    }
  };

  const handleLogin = async () => {
    const provider = new GoogleAuthProvider();
    try {
      await signInWithPopup(auth, provider);
    } catch (error: any) {
      console.error("Login error:", error);
      if (error.code === "auth/unauthorized-domain") {
        showNotification("This domain is not authorized for Firebase Authentication.", "error");
      } else {
        showNotification("Login failed: " + error.message, "error");
      }
    }
  };

  const handleConnectDrive = async () => {
    const provider = new GoogleAuthProvider();
    provider.addScope("https://www.googleapis.com/auth/drive.readonly");
    provider.addScope("https://www.googleapis.com/auth/userinfo.email");
    provider.setCustomParameters({ prompt: "consent" }); // Force consent to ensure scopes are granted
    
    setIsLoading(true);
    try {
      const result = await signInWithPopup(auth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      const token = credential?.accessToken;
      
      if (token) {
        const tokens = { access_token: token };
        setTokens(tokens);
        localStorage.setItem("gdrive_tokens", JSON.stringify(tokens));
      } else {
        throw new Error("No access token returned from Google.");
      }
    } catch (error) {
      console.error("Drive connection error:", error);
      showNotification("Failed to connect to Google Drive. Please ensure popups are allowed.", "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleAddFolder = async () => {
    const cleanId = extractDriveFolderId(newFolderId);
    if (!cleanId || !newFolderName.trim()) {
      showNotification("Please provide a valid folder ID or URL and folder name.", "error");
      return;
    }
    setIsLoading(true);
    try {
      await addDoc(collection(db, "folders"), {
        folderId: cleanId,
        name: newFolderName.trim(),
        unit: newFolderUnit || null,
        persona: newFolderPersona || null,
        audience: newFolderStaffOnly ? "staff" : "all",
        status: "pending",
        createdAt: serverTimestamp(),
        citation: true,
      });
      setNewFolderId("");
      setNewFolderName("");
      setNewFolderUnit("");
      setNewFolderPersona("");
      setNewFolderStaffOnly(false);
      setIsAddFolderModalOpen(false);
      setFolderPage(1);
      fetchFolders();
      showNotification(`Added "${newFolderName.trim()}" to folder list. Click 'Index Folder' to index.`, "success");
    } catch (error: any) {
      console.error("Error adding folder:", error);
      showNotification("Failed to add folder: " + (error.message || error), "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleToggleAudience = async (folder: Folder) => {
    const nextAudience = folder.audience === "staff" ? "all" : "staff";
    try {
      await updateDoc(doc(db, "folders", folder.id), { audience: nextAudience });
      showNotification(
        nextAudience === "staff"
          ? `"${folder.name}" marked Staff only. Re-index to update existing chunks.`
          : `"${folder.name}" marked for all users. Re-index to update existing chunks.`,
        "info"
      );
      fetchFolders();
    } catch (error) {
      console.error("Error updating audience:", error);
      showNotification("Failed to update Staff tag", "error");
    }
  };

  const handleBackfillAudience = async () => {
    setIsBackfillingAudience(true);
    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) throw new Error("Not signed in");
      const res = await fetch("/api/admin/backfill-audience", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Backfill failed");
      showNotification(
        `Backfill complete: ${data.foldersUpdated ?? 0} folders, ${data.chunksUpdated ?? 0} chunks set to audience=all.`,
        "success"
      );
      fetchFolders();
    } catch (error: any) {
      console.error("Backfill error:", error);
      showNotification(`Backfill failed: ${error.message || error}`, "error");
    } finally {
      setIsBackfillingAudience(false);
    }
  };

  const handleToggleCitation = async (folder: Folder) => {
    const nextValue = folder.citation !== false ? false : true;
    try {
      await updateDoc(doc(db, "folders", folder.id), { citation: nextValue });
      showNotification(`Citations ${nextValue ? "enabled" : "disabled"} for ${folder.name}`, "success");
      fetchFolders();
    } catch (error) {
      console.error("Error updating citation field:", error);
      showNotification("Failed to update citation setting", "error");
    }
  };

  const handleDeleteFolder = async (folder: Folder) => {
    setIsLoading(true);
    try {
      // Delete chunks first
      const q = query(collection(db, "chunks"), where("folderId", "==", folder.folderId));
      const snapshot = await getDocs(q);
      
      if (!snapshot.empty) {
        let batch = writeBatch(db);
        let count = 0;
        for (const d of snapshot.docs) {
          batch.delete(doc(db, "chunks", d.id));
          count++;
          if (count === 500) {
            await batch.commit();
            batch = writeBatch(db);
            count = 0;
          }
        }
        if (count > 0) await batch.commit();
      }

      await deleteDoc(doc(db, "folders", folder.id));
      fetchFolders();
      showNotification("Folder and associated chunks removed successfully", "success");
    } catch (error: any) {
      console.error("Error deleting folder:", error);
      try {
        handleFirestoreError(error, OperationType.DELETE, `folders/${folder.id}`);
      } catch (e: any) {
        showNotification(e.message, "error");
      }
    } finally {
      setIsLoading(false);
      setConfirmDeleteId(null);
    }
  };

  const handleAddTheme = async () => {
    if (!newThemeName || !newThemePrompt) return;
    setIsLoading(true);
    try {
      await addDoc(collection(db, "feedbackThemes"), {
        name: newThemeName,
        prompt: newThemePrompt,
        createdAt: serverTimestamp(),
      });
      setNewThemeName("");
      setNewThemePrompt("");
      setIsThemeModalOpen(false);
      fetchThemes();
      showNotification("Theme created successfully", "success");
    } catch (error) {
      console.error("Error adding theme:", error);
      showNotification("Failed to add theme", "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleStartEditTheme = (theme: FeedbackTheme) => {
    setEditingTheme(theme);
    setNewThemeName(theme.name);
    setNewThemePrompt(theme.prompt);
    setIsThemeModalOpen(true);
  };

  const handleCancelEditTheme = () => {
    setEditingTheme(null);
    setNewThemeName("");
    setNewThemePrompt("");
    setIsThemeModalOpen(false);
  };

  const handleUpdateTheme = async () => {
    if (!editingTheme || !newThemeName || !newThemePrompt) return;
    setIsLoading(true);
    try {
      await updateDoc(doc(db, "feedbackThemes", editingTheme.id), {
        name: newThemeName,
        prompt: newThemePrompt,
        updatedAt: serverTimestamp(),
      });
      setEditingTheme(null);
      setNewThemeName("");
      setNewThemePrompt("");
      setIsThemeModalOpen(false);
      fetchThemes();
      showNotification("Theme updated successfully", "success");
    } catch (error: any) {
      console.error("Error updating theme:", error);
      try {
        handleFirestoreError(error, OperationType.UPDATE, `feedbackThemes/${editingTheme.id}`);
      } catch (e: any) {
        showNotification(e.message, "error");
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteTheme = async (id: string) => {
    setIsLoading(true);
    try {
      await deleteDoc(doc(db, "feedbackThemes", id));
      fetchThemes();
      showNotification("Theme deleted successfully", "success");
    } catch (error: any) {
      console.error("Error deleting theme:", error);
      try {
        handleFirestoreError(error, OperationType.DELETE, `feedbackThemes/${id}`);
      } catch (e: any) {
        showNotification(e.message, "error");
      }
    } finally {
      setIsLoading(false);
      setConfirmDeleteId(null);
    }
  };

  const handleAddPersona = async () => {
    console.log("handleAddPersona called", { newPersonaId, newPersonaName, newPersonaPrompt });
    if (!newPersonaId || !newPersonaName || !newPersonaPrompt) {
      showNotification("Please fill in all required fields", "error");
      return;
    }
    setIsLoading(true);
    try {
      console.log("Setting doc in personas collection for ID:", newPersonaId);
      await setDoc(doc(db, "personas", newPersonaId), {
        persona_id: newPersonaId,
        display_name: newPersonaName,
        system_prompt: newPersonaPrompt,
        greeting_message: newPersonaGreeting || null,
        visibleInChat: newPersonaVisibleInChat,
        createdAt: serverTimestamp(),
      });
      console.log("setDoc successful");
      setNewPersonaId("");
      setNewPersonaName("");
      setNewPersonaPrompt("");
      setNewPersonaGreeting("");
      setNewPersonaVisibleInChat(true);
      setIsPersonaModalOpen(false);
      await fetchPersonas();
      showNotification("Persona created successfully", "success");
    } catch (error: any) {
      console.error("Error adding persona:", error);
      showNotification("Failed to add persona: " + error.message, "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeletePersona = async (id: string) => {
    setIsLoading(true);
    try {
      await deleteDoc(doc(db, "personas", id));
      fetchPersonas();
      showNotification("Persona deleted successfully", "success");
    } catch (error) {
      console.error("Error deleting persona:", error);
      showNotification("Failed to delete persona", "error");
    } finally {
      setIsLoading(false);
      setConfirmDeleteId(null);
    }
  };

  const handleStartEditPersona = (persona: Persona) => {
    setEditingPersona(persona);
    setNewPersonaId(persona.persona_id);
    setNewPersonaName(persona.display_name);
    setNewPersonaPrompt(persona.system_prompt);
    setNewPersonaGreeting(persona.greeting_message || "");
    setNewPersonaVisibleInChat(persona.visibleInChat !== false);
    setIsPersonaModalOpen(true);
  };

  const handleCopyPersona = (persona: Persona) => {
    let candidateId = `${persona.persona_id}_copy`;
    let counter = 2;
    while (personas.some((p) => p.persona_id === candidateId)) {
      candidateId = `${persona.persona_id}_copy_${counter}`;
      counter++;
    }
    setEditingPersona(null);
    setNewPersonaId(candidateId);
    setNewPersonaName(`${persona.display_name} (Copy)`);
    setNewPersonaPrompt(persona.system_prompt);
    setNewPersonaGreeting(persona.greeting_message || "");
    setNewPersonaVisibleInChat(persona.visibleInChat !== false);
    setIsPersonaModalOpen(true);
  };

  const handleCancelEditPersona = () => {
    setEditingPersona(null);
    setNewPersonaId("");
    setNewPersonaName("");
    setNewPersonaPrompt("");
    setNewPersonaGreeting("");
    setNewPersonaVisibleInChat(true);
    setIsPersonaModalOpen(false);
  };

  const handleUpdatePersona = async () => {
    if (!editingPersona || !newPersonaName || !newPersonaPrompt) return;
    setIsLoading(true);
    try {
      await updateDoc(doc(db, "personas", editingPersona.id), {
        display_name: newPersonaName,
        system_prompt: newPersonaPrompt,
        greeting_message: newPersonaGreeting || null,
        visibleInChat: newPersonaVisibleInChat,
        updatedAt: serverTimestamp(),
      });
      
      handleCancelEditPersona();
      await fetchPersonas();
      showNotification("Persona updated successfully", "success");
    } catch (error: any) {
      console.error("Error updating persona:", error);
      showNotification("Failed to update persona: " + error.message, "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleTogglePersonaVisibility = async (persona: Persona) => {
    const nextVisible = persona.visibleInChat === false ? true : false;
    try {
      await updateDoc(doc(db, "personas", persona.id), {
        visibleInChat: nextVisible,
        updatedAt: serverTimestamp(),
      });
      await fetchPersonas();
      showNotification(
        nextVisible
          ? `"${persona.display_name}" is now visible in the Chat UI menu.`
          : `"${persona.display_name}" is now Activity-only (hidden from Chat UI).`,
        "info"
      );
    } catch (error: any) {
      console.error("Error toggling persona visibility:", error);
      showNotification("Failed to update persona visibility: " + (error.message || error), "error");
    }
  };

  const showNotification = (message: string, type: "success" | "error" | "info" = "info") => {
    setNotification({ message, type });
    setTimeout(() => setNotification(null), 5000);
  };

  const handleViewChunks = async (unitCode: string | null, personaId?: string | null, folderId?: string | null) => {
    setIsLoading(true);
    setViewingUnitCode(unitCode || personaId || (folderId ? `Folder: ${folderId}` : "Global"));
    try {
      let q;
      if (folderId) {
        q = query(collection(db, "chunks"), where("folderId", "==", folderId));
      } else if (personaId) {
        q = query(collection(db, "chunks"), where("persona", "==", personaId));
      } else {
        q = query(collection(db, "chunks"), where("unit", "==", unitCode));
      }
      const snapshot = await getDocs(q);
      let docs = snapshot.docs.map(doc => ({ id: doc.id, ...(doc.data() as any) }));
      if (!personaId && !folderId) {
        // Filter out chunk documents that are assigned specifically to a persona
        docs = docs.filter(chunk => !chunk.persona);
      }
      setSelectedUnitChunks(docs);
      setIsChunksModalOpen(true);
    } catch (error) {
      console.error("Error fetching chunks:", error);
      showNotification("Failed to fetch chunks", "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleCatalogueMoodleUnit = async () => {
    if (!newMoodleUnitCode) return;
    setIsLoading(true);
    
    // Create or locate the document first
    const existingQ = query(collection(db, "moodleUnits"), where("unitCode", "==", newMoodleUnitCode));
    const existingSnap = await getDocs(existingQ);
    let unitRef;
    
    if (!existingSnap.empty) {
      unitRef = doc(db, "moodleUnits", existingSnap.docs[0].id);
    } else {
      unitRef = doc(collection(db, "moodleUnits"));
    }

    let logsAccumulator: any[] = [];
    const pushLocalLog = (level: "info" | "warning" | "error", message: string) => {
      const timestamp = new Date().toISOString();
      logsAccumulator.push({ level, message, timestamp });
    };

    try {
      pushLocalLog("info", "Starting catalogue request to backend...");
      
      // Update unit to indexing-progress
      await setDoc(unitRef, {
        unitCode: newMoodleUnitCode,
        status: "cataloguing",
        cataloguedAt: serverTimestamp(),
        logs: [{ level: "info", message: "Dispatched catalogue job to API proxy server.", timestamp: new Date().toISOString() }]
      }, { merge: true });

      // 1. Call backend to catalogue
      const res = await fetch("/api/moodle/catalogue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unitCode: newMoodleUnitCode }),
      });
      const data = await res.json();

      if (!res.ok) {
        // Backend failure
        const backendError = data.error || "Failed to catalogue unit";
        const backendLogs = data.logs || [];
        
        await setDoc(unitRef, {
          status: "error",
          errorDetail: backendError,
          logs: [...backendLogs, { level: "error", message: `Backend error: ${backendError}`, timestamp: new Date().toISOString() }]
        }, { merge: true });
        
        throw new Error(backendError);
      }

      // Merge backend logs and local logs
      const combinedLogs = [...(data.logs || []), ...logsAccumulator];
      
      await setDoc(unitRef, {
        unitCode: newMoodleUnitCode,
        courseId: data.courseId,
        fullname: data.fullname,
        status: "cataloguing",
        cataloguedAt: serverTimestamp(),
        stats: data.stats || null,
        modulesLog: data.modulesLog || [],
        logs: combinedLogs
      }, { merge: true });

      // 3. Store chunks in Firestore (with embeddings generated on frontend)
      // First, delete old chunks if re-cataloguing
      pushLocalLog("info", "Purging existing indexed chunks for this unit from vector database...");
      const oldChunksQ = query(collection(db, "chunks"), where("unit", "==", newMoodleUnitCode));
      const oldChunksSnap = await getDocs(oldChunksQ);
      
      if (!oldChunksSnap.empty) {
        let batch = writeBatch(db);
        let count = 0;
        for (const d of oldChunksSnap.docs) {
          batch.delete(doc(db, "chunks", d.id));
          count++;
          if (count === 500) {
            await batch.commit();
            batch = writeBatch(db);
            count = 0;
          }
        }
        if (count > 0) await batch.commit();
        pushLocalLog("info", `Successfully purged ${oldChunksSnap.size} outdated chunks.`);
      }

      // Generate embeddings in batches of concurrent requests (concurrency limit = 10)
      const CONCURRENCY_LIMIT = 10;
      const chunksWithEmbeddings: any[] = [];
      const chunkList = data.chunks || [];
      
      pushLocalLog("info", `Starting embeddings generation for ${chunkList.length} text chunks using Gemini Proxy...`);
      // Update intermediate logs
      await setDoc(unitRef, {
        logs: [...combinedLogs, ...logsAccumulator]
      }, { merge: true });

      let embeddingFailures = 0;

      for (let i = 0; i < chunkList.length; i += CONCURRENCY_LIMIT) {
        const batchSlice = chunkList.slice(i, i + CONCURRENCY_LIMIT);
        pushLocalLog("info", `Generating embeddings: processing chunks ${i + 1} to ${Math.min(i + CONCURRENCY_LIMIT, chunkList.length)}...`);
        
        const promises = batchSlice.map(async (chunk: any) => {
          try {
            const embedding = await getEmbeddings(chunk.text);
            return { ...chunk, embedding };
          } catch (error: any) {
            embeddingFailures++;
            pushLocalLog("warning", `Failed to generate embedding for chunk in file "${chunk.fileName}": ${error.message || error}`);
            console.error("Failed to generate embedding for chunk:", chunk, error);
            return null;
          }
        });
        
        // Wait for this slice
        const results = await Promise.all(promises);
        for (const r of results) {
          if (r) chunksWithEmbeddings.push(r);
        }

        // Periodically update progress in Firestore so the user can see realtime progress of embedding generation!
        await setDoc(unitRef, {
          logs: [...combinedLogs, ...logsAccumulator]
        }, { merge: true });
      }

      pushLocalLog("info", `Embeddings complete. Succeeded: ${chunksWithEmbeddings.length}, Failed: ${embeddingFailures}. Initiating bulk upload...`);

      let addBatch = writeBatch(db);
      let addCount = 0;
      for (const chunk of chunksWithEmbeddings) {
        const newDocRef = doc(collection(db, "chunks"));
        addBatch.set(newDocRef, {
          unit: chunk.unit,
          fileName: chunk.fileName,
          text: chunk.text,
          url: chunk.url,
          persona: null,
          audience: "all",
          embedding: vector(chunk.embedding),
          indexedAt: serverTimestamp(),
        });
        addCount++;
        
        if (addCount === 500) {
          try {
            await addBatch.commit();
          } catch (e) {
            handleFirestoreError(e, OperationType.WRITE, "chunks (batch)");
          }
          addBatch = writeBatch(db);
          addCount = 0;
        }
      }
      if (addCount > 0) {
        try {
          await addBatch.commit();
        } catch (e) {
          handleFirestoreError(e, OperationType.WRITE, "chunks (batch)");
        }
      }

      pushLocalLog("info", `Bulk upload finished. Successfully saved ${chunksWithEmbeddings.length} active chunks into vectors database.`);

      try {
        await updateDoc(unitRef, { 
          status: "completed",
          logs: [...combinedLogs, ...logsAccumulator],
          errorDetail: embeddingFailures > 0 ? `Completed but with ${embeddingFailures} embedding generation failures.` : null
        });
      } catch (e) {
        handleFirestoreError(e, OperationType.UPDATE, "moodleUnits");
      }
      
      showNotification(`Successfully catalogued ${newMoodleUnitCode}`, "success");
      setNewMoodleUnitCode("");
      setIsMoodleModalOpen(false);
      fetchMoodleUnits();
    } catch (error: any) {
      console.error("Moodle cataloguing error:", error);
      pushLocalLog("error", `Process terminated due to error: ${error.message || error}`);
      
      // Update unit status to error
      try {
        await setDoc(unitRef, {
          status: "error",
          errorDetail: error.message || "Failed during indexing step.",
          logs: [...logsAccumulator]
        }, { merge: true });
      } catch (e) {
        console.error("Error setting error status on unit:", e);
      }

      showNotification(error.message, "error");
      fetchMoodleUnits();
    } finally {
      setIsLoading(false);
    }
  };

  const runMoodleDiagnostic = async () => {
    if (!newMoodleUnitCode) {
      showNotification("Please enter a Unit Code to test against.", "info");
      return;
    }
    setIsLoading(true);
    setMoodleDiagnostic({ auth: null, lookup: null, contents: null, books: null, chapters: null });
    
    try {
      const res = await fetch("/api/moodle/diagnostic", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unitCode: newMoodleUnitCode }),
      });
      const data = await res.json();
      setMoodleDiagnostic(data);
    } catch (error: any) {
      setMoodleDiagnostic({ auth: false, lookup: false, contents: false, books: false, chapters: false, error: error.message });
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteMoodleUnit = async (unit: MoodleUnit) => {
    setIsLoading(true);
    try {
      // Delete chunks first
      const q = query(collection(db, "chunks"), where("unit", "==", unit.unitCode));
      const snapshot = await getDocs(q);
      
      // Batch deletion
      if (!snapshot.empty) {
        let batch = writeBatch(db);
        let count = 0;
        for (const d of snapshot.docs) {
          batch.delete(doc(db, "chunks", d.id));
          count++;
          if (count === 500) {
            await batch.commit();
            batch = writeBatch(db);
            count = 0;
          }
        }
        if (count > 0) await batch.commit();
      }
      
      // Delete unit record
      await deleteDoc(doc(db, "moodleUnits", unit.id));
      fetchMoodleUnits();
      showNotification(`Successfully removed ${unit.unitCode}`, "success");
    } catch (error: any) {
      console.error("Error deleting unit:", error);
      try {
        handleFirestoreError(error, OperationType.DELETE, `moodleUnits/${unit.id}`);
      } catch (e: any) {
        showNotification(e.message, "error");
      }
    } finally {
      setIsLoading(false);
      setConfirmDeleteId(null);
    }
  };

  const handleResetFolderStatus = async (folder: Folder) => {
    try {
      await updateDoc(doc(db, "folders", folder.id), { 
        status: "completed",
        indexedAt: serverTimestamp()
      });
      fetchFolders();
      showNotification(`Reset status for "${folder.name}" to completed.`, "info");
    } catch (e: any) {
      showNotification(`Failed to reset folder status: ${e.message}`, "error");
    }
  };

  const handleIndexFolder = async (folder: Folder) => {
    if (!tokens) {
      showNotification("Please connect to Google Drive first using 'Connect Drive'.", "info");
      return;
    }

    const cleanFolderId = extractDriveFolderId(folder.folderId);
    if (!cleanFolderId) {
      showNotification(`Invalid folder ID or URL for "${folder.name}".`, "error");
      return;
    }

    setIsLoading(true);
    // Persist cleaned folderId if stored with URL or trailing slashes
    if (cleanFolderId !== folder.folderId) {
      await updateDoc(doc(db, "folders", folder.id), { folderId: cleanFolderId, status: "indexing" });
    } else {
      await updateDoc(doc(db, "folders", folder.id), { status: "indexing" });
    }
    fetchFolders();
    showNotification(`Starting indexing for "${folder.name}". Please keep this tab open until complete...`, "info");

    try {
      console.log("Indexing folder:", cleanFolderId, "with tokens:", tokens ? "Present" : "Missing");

      // 0. Purge any outdated chunks for this folder to prevent duplication
      try {
        const idsToPurge = Array.from(new Set([cleanFolderId, folder.folderId]));
        for (const fId of idsToPurge) {
          const oldChunksQuery = query(collection(db, "chunks"), where("folderId", "==", fId));
          const oldChunksSnap = await getDocs(oldChunksQuery);
          if (!oldChunksSnap.empty) {
            let purgeBatch = writeBatch(db);
            let purgeCount = 0;
            for (const docSnap of oldChunksSnap.docs) {
              purgeBatch.delete(docSnap.ref);
              purgeCount++;
              if (purgeCount === 500) {
                await purgeBatch.commit();
                purgeBatch = writeBatch(db);
                purgeCount = 0;
              }
            }
            if (purgeCount > 0) await purgeBatch.commit();
            console.log(`[IndexFolder] Purged ${oldChunksSnap.size} outdated chunks for folder ${folder.name} (id: ${fId})`);
          }
        }
      } catch (purgeErr) {
        console.warn("[IndexFolder] Could not purge old chunks:", purgeErr);
      }

      // 1. List files in Google Drive folder (with Shared Drive & subfolder crawler)
      const listRes = await fetch("/api/drive/list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tokens, folderId: cleanFolderId }),
      });
      
      const listData = await listRes.json();

      if (!listRes.ok) {
        if (listRes.status === 401) {
          throw new Error("Google Drive session expired. Please click 'Connect Drive' again.");
        }
        throw new Error(listData.details || listData.error || "Failed to list files in folder");
      }

      const files = listData;
      if (!Array.isArray(files)) throw new Error("Google Drive API returned invalid file list format");

      const allowedMimeTypes = [
        "text/plain",
        "application/pdf",
        "application/vnd.google-apps.document",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      ];

      const eligibleFiles = files.filter(f => allowedMimeTypes.includes(f.mimeType));

      if (eligibleFiles.length === 0) {
        await updateDoc(doc(db, "folders", folder.id), { 
          status: "completed", 
          errorDetail: null,
          indexedAt: serverTimestamp() 
        });
        showNotification(`No supported documents found in "${folder.name}". Marked as completed.`, "info");
        return;
      }

      let totalChunksIndexed = 0;
      let failedFilesCount = 0;

      for (let fileIdx = 0; fileIdx < eligibleFiles.length; fileIdx++) {
        const file = eligibleFiles[fileIdx];
        showNotification(`Parsing & indexing file ${fileIdx + 1} of ${eligibleFiles.length}: "${file.name}"...`, "info");

        try {
          const contentRes = await fetch("/api/drive/content", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tokens, fileId: file.id, returnChunks: true }),
          });
          
          if (!contentRes.ok) {
            failedFilesCount++;
            const errorData = await contentRes.json().catch(() => ({}));
            console.error(`Failed to get content for ${file.name}:`, errorData);
            continue;
          }

          let chunksToEmbed: { text: string; heading?: string }[] = [];
          const contentType = contentRes.headers.get("content-type") || "";

          if (contentType.includes("application/json")) {
            const data = await contentRes.json();
            if (Array.isArray(data.chunks) && data.chunks.length > 0) {
              chunksToEmbed = data.chunks.map((c: any) => ({
                text: typeof c === "string" ? c : c.text,
                heading: c.heading || undefined,
              }));
            } else if (data.text) {
              chunksToEmbed = splitIntoSemanticChunks(data.text, 1200);
            }
          } else {
            const text = await contentRes.text();
            if (!text || text.trim().length === 0) continue;
            chunksToEmbed = splitIntoSemanticChunks(text, 1200);
          }

          if (chunksToEmbed.length === 0) continue;
          
          // Generate embeddings in batches of concurrent requests (concurrency limit = 10)
          const CONCURRENCY_LIMIT = 10;
          const chunksWithEmbeddings: any[] = [];
          
          for (let i = 0; i < chunksToEmbed.length; i += CONCURRENCY_LIMIT) {
            const batchSlice = chunksToEmbed.slice(i, i + CONCURRENCY_LIMIT);
            const promises = batchSlice.map(async (chunkItem) => {
              try {
                const embedding = await getEmbeddings(chunkItem.text);
                return { 
                  text: chunkItem.text, 
                  heading: chunkItem.heading,
                  embedding 
                };
              } catch (error) {
                console.error("Failed to generate embedding for chunk:", error);
                return null;
              }
            });
            
            const results = await Promise.all(promises);
            for (const res of results) {
              if (res) chunksWithEmbeddings.push(res);
            }
          }

          let batch = writeBatch(db);
          let count = 0;
          
          for (const chunk of chunksWithEmbeddings) {
            const newDocRef = doc(collection(db, "chunks"));
            batch.set(newDocRef, {
              folderId: cleanFolderId,
              fileId: file.id,
              fileName: file.name,
              text: chunk.text,
              heading: chunk.heading || null,
              embedding: vector(chunk.embedding),
              unit: (folder as any).unit || null,
              persona: (folder as any).persona || null,
              audience: folder.audience === "staff" ? "staff" : "all",
              indexedAt: serverTimestamp(),
            });
            count++;
            totalChunksIndexed++;
            
            if (count === 500) {
              await batch.commit();
              batch = writeBatch(db);
              count = 0;
            }
          }
          if (count > 0) await batch.commit();
        } catch (e) {
          failedFilesCount++;
          console.error(`Error processing file ${file.name}:`, e);
        }
      }

      if (totalChunksIndexed === 0 && eligibleFiles.length > 0) {
        throw new Error(`All ${eligibleFiles.length} file(s) failed extraction or embedding. Please check your connected Google Drive permissions.`);
      }

      await updateDoc(doc(db, "folders", folder.id), { 
        status: "completed", 
        errorDetail: null,
        indexedAt: serverTimestamp() 
      });
      showNotification(`Successfully indexed "${folder.name}" (${totalChunksIndexed} chunks)!${failedFilesCount > 0 ? ` (${failedFilesCount} files had issues)` : ""}`, "success");
    } catch (error: any) {
      console.error("Indexing error:", error);
      const errMsg = error.message || String(error);
      await updateDoc(doc(db, "folders", folder.id), { 
        status: "error",
        errorDetail: errMsg,
      });
      showNotification(`Indexing failed for "${folder.name}": ${errMsg}`, "error");
    } finally {
      setIsLoading(false);
      fetchFolders();
    }
  };

  const handleSignOut = async () => {
    await auth.signOut();
    setIsAdmin(false);
    setUser(null);
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center p-6">
        <Loader2 size={48} className="animate-spin text-oca-verdigris" />
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center p-6 text-oca-blue">
        <div className="max-w-md w-full bg-white p-12 rounded-[2.5rem] shadow-2xl border-2 border-oca-blue text-center">
          <div className="flex justify-center mb-8">
            <OCALogo />
          </div>
          <h1 className="text-3xl font-black uppercase tracking-tight mb-4">Admin Portal</h1>
          {user ? (
            <p className="text-gray-500 mb-6 font-medium">Logged in as <span className="text-oca-blue font-bold">{user.email}</span>. Not authorized.</p>
          ) : (
            <p className="text-gray-500 mb-10 font-medium">Access is restricted to authorized OCA administrators only.</p>
          )}
          <button 
            onClick={handleLogin}
            className="w-full py-4 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest hover:bg-oca-verdigris transition-all flex items-center justify-center gap-3 active:scale-95 border-2 border-oca-blue-tint"
          >
            <LogIn size={20} />
            {user ? "Try Different Account" : "Sign in with Google"}
          </button>
          <div className="mt-8">
            <Link to="/" className="text-sm font-bold text-oca-verdigris hover:underline uppercase tracking-wide">Back to Landing Page</Link>
          </div>
        </div>
      </div>
    );
  }

  const normalizedFolderSearch = folderSearchQuery.trim().toLowerCase();
  const filteredFolders = folders.filter((folder) => {
    if (folderTypeFilter === "is_persona" && !folder.persona) return false;
    if (folderTypeFilter === "not_persona" && Boolean(folder.persona)) return false;
    if (folderTypeFilter === "staff_only" && folder.audience !== "staff") return false;
    if (folderTypeFilter === "units") {
      const unitVal = (folder.unit || "").trim().toLowerCase();
      if (!unitVal || unitVal === "global") return false;
    }
    if (normalizedFolderSearch) {
      const hay = `${folder.name} ${folder.unit || "global"} ${folder.persona || ""} ${folder.folderId}`.toLowerCase();
      if (!hay.includes(normalizedFolderSearch)) return false;
    }
    return true;
  });

  const totalFolderPages = Math.max(1, Math.ceil(filteredFolders.length / ITEMS_PER_PAGE));
  const safeFolderPage = Math.min(folderPage, totalFolderPages);
  const paginatedFolders = filteredFolders.slice(
    (safeFolderPage - 1) * ITEMS_PER_PAGE,
    safeFolderPage * ITEMS_PER_PAGE
  );

  const totalPersonaPages = Math.max(1, Math.ceil(personas.length / ITEMS_PER_PAGE));
  const safePersonaPage = Math.min(personaPage, totalPersonaPages);
  const paginatedPersonas = personas.slice(
    (safePersonaPage - 1) * ITEMS_PER_PAGE,
    safePersonaPage * ITEMS_PER_PAGE
  );

  const totalActivityPages = Math.max(1, Math.ceil(activities.length / ITEMS_PER_PAGE));
  const safeActivityPage = Math.min(activityPage, totalActivityPages);
  const paginatedActivities = activities.slice(
    (safeActivityPage - 1) * ITEMS_PER_PAGE,
    safeActivityPage * ITEMS_PER_PAGE
  );

  const totalMoodlePages = Math.max(1, Math.ceil(moodleUnits.length / ITEMS_PER_PAGE));
  const safeMoodlePage = Math.min(moodlePage, totalMoodlePages);
  const paginatedMoodleUnits = moodleUnits.slice(
    (safeMoodlePage - 1) * ITEMS_PER_PAGE,
    safeMoodlePage * ITEMS_PER_PAGE
  );

  const totalThemePages = Math.max(1, Math.ceil(themes.length / ITEMS_PER_PAGE));
  const safeThemePage = Math.min(themePage, totalThemePages);
  const paginatedThemes = themes.slice(
    (safeThemePage - 1) * ITEMS_PER_PAGE,
    safeThemePage * ITEMS_PER_PAGE
  );

  return (
    <div className="min-h-screen bg-gray-50 text-oca-blue font-sans">
      <AnimatePresence>
        {notification && (
          <motion.div
            initial={{ opacity: 0, y: -16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -16 }}
            className={cn(
              "fixed top-20 right-6 z-[70] max-w-md px-5 py-3.5 rounded-2xl shadow-xl border-2 flex items-center gap-3 text-sm font-bold",
              notification.type === "success"
                ? "bg-emerald-50 text-emerald-900 border-emerald-300"
                : notification.type === "error"
                  ? "bg-red-50 text-red-900 border-red-300"
                  : "bg-oca-blue-tint text-oca-blue border-oca-blue"
            )}
          >
            {notification.type === "success" ? (
              <CheckCircle size={18} className="text-emerald-600 shrink-0" />
            ) : notification.type === "error" ? (
              <AlertCircle size={18} className="text-red-600 shrink-0" />
            ) : (
              <AlertCircle size={18} className="text-oca-blue shrink-0" />
            )}
            <span className="flex-1">{notification.message}</span>
            <button onClick={() => setNotification(null)} className="p-1 hover:bg-black/5 rounded-lg">
              <X size={14} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <nav className="bg-white border-b-2 border-oca-blue px-6 py-4 sticky top-0 z-50">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-8">
            <OCALogo />
            <div className="h-8 w-px bg-gray-200 hidden md:block"></div>
            <h1 className="text-sm font-black uppercase tracking-[0.2em] text-oca-verdigris hidden md:block">Portal Admin</h1>
          </div>
          <div className="flex items-center gap-4">
            <Link to="/" className="flex items-center gap-2 px-4 py-2 text-sm font-bold text-gray-600 hover:text-oca-blue transition-colors">
              <ArrowLeft size={16} />
              Exit
            </Link>
            <div className="flex items-center gap-4 pl-4 border-l border-gray-100">
              <div className="flex items-center gap-2 px-4 py-2 bg-oca-blue-tint text-oca-blue rounded-full text-xs font-black uppercase tracking-wider border border-oca-blue">
                <GraduationCap size={16} />
                {user?.email?.split('@')[0]}
              </div>
              <button 
                onClick={handleSignOut}
                className="text-xs font-black uppercase tracking-widest text-gray-400 hover:text-red-600 transition-colors"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      </nav>

      <div className="max-w-7xl mx-auto px-6 py-12">
        <header className="mb-8 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <Link to="/" className="text-oca-verdigris hover:text-oca-blue flex items-center gap-2 text-xs font-black uppercase tracking-widest mb-4">
              <ArrowLeft size={14} />
              Back to Site
            </Link>
            <h1 className="text-4xl font-black uppercase tracking-tight text-oca-blue mb-2">Knowledge Base</h1>
            <p className="text-gray-500 font-medium">Manage Google Drive folders and index documents for the OCA chatbot.</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button 
              onClick={handleConnectDrive}
              className={cn("px-6 py-3.5 rounded-2xl font-black uppercase tracking-widest text-xs flex items-center gap-2.5 transition-all shadow-md active:scale-95 border-2 cursor-pointer", 
                tokens ? "bg-white text-oca-verdigris border-oca-verdigris" : "bg-oca-blue text-white border-oca-blue-tint hover:bg-oca-verdigris")}
            >
              {tokens ? <CheckCircle size={18} /> : <ExternalLink size={18} />}
              {tokens ? "Drive Connected" : "Connect Drive"}
            </button>
            <button
              onClick={() => setIsAddFolderModalOpen(true)}
              className="px-6 py-3.5 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest text-xs flex items-center gap-2 hover:bg-oca-verdigris transition-all shadow-lg active:scale-95 border-2 border-oca-blue-tint cursor-pointer"
            >
              <FolderPlus size={18} />
              Add Folder
            </button>
          </div>
        </header>

        {/* Knowledge Base Full-Width Filter Bar & Table */}
        <div className="space-y-4">
          <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2 bg-gray-50 border border-gray-200 rounded-xl px-3 py-2">
                <Filter size={14} className="text-oca-blue shrink-0" />
                <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Type:</span>
                <select
                  value={folderTypeFilter}
                  onChange={(e) => {
                    setFolderTypeFilter(e.target.value as any);
                    setFolderPage(1);
                  }}
                  className="bg-transparent text-xs font-bold text-oca-blue outline-none cursor-pointer pr-2"
                >
                  <option value="all">All Folders ({folders.length})</option>
                  <option value="is_persona">Persona: Assigned (Is a Persona)</option>
                  <option value="not_persona">Persona: None (Not a Persona)</option>
                  <option value="staff_only">Staff Only</option>
                  <option value="units">Units (Non-Global Only)</option>
                </select>
              </div>

              <div className="relative min-w-[220px] flex-1 sm:flex-initial">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input
                  type="text"
                  value={folderSearchQuery}
                  onChange={(e) => {
                    setFolderSearchQuery(e.target.value);
                    setFolderPage(1);
                  }}
                  placeholder="Search folder, unit, persona..."
                  className="w-full pl-9 pr-8 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs font-medium text-gray-700 focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none"
                />
                {folderSearchQuery && (
                  <button
                    onClick={() => {
                      setFolderSearchQuery("");
                      setFolderPage(1);
                    }}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                    title="Clear search"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {(folderTypeFilter !== "all" || folderSearchQuery) && (
                <span className="text-xs font-bold text-oca-verdigris bg-oca-verdigris-tint px-3 py-1.5 rounded-full">
                  {filteredFolders.length} matching
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={handleBackfillAudience}
                disabled={isBackfillingAudience || isLoading}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-bold uppercase tracking-widest text-oca-blue border-2 border-oca-blue rounded-xl hover:bg-oca-blue-tint disabled:opacity-50 transition-colors cursor-pointer"
                title="Set audience=all on folders/chunks missing the field (required before staff isolation filters)"
              >
                {isBackfillingAudience ? <Loader2 size={14} className="animate-spin" /> : <Database size={14} />}
                Backfill audience=all
              </button>
            </div>
          </div>

          <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Folder</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Unit</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Persona</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Audience</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Citation</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Status</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700 min-w-[140px] text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {paginatedFolders.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-6 py-12 text-center text-gray-500">
                        {folders.length === 0
                          ? "No folders added yet. Click 'Add Folder' to start indexing."
                          : "No folders match the selected Type filter or search query."}
                      </td>
                    </tr>
                  )}
                  {paginatedFolders.map((folder) => (
                    <tr key={folder.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-6 py-4">
                        <div className="font-medium text-gray-900 flex items-center gap-2">
                          {folder.name}
                          {folder.audience === "staff" && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-amber-100 text-amber-800 border border-amber-200">
                              <Shield size={10} /> Staff
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-gray-400 font-mono truncate max-w-[240px]" title={folder.folderId}>{folder.folderId}</div>
                      </td>
                      <td className="px-6 py-4">
                        <span className="text-sm text-gray-600">{folder.unit || "Global"}</span>
                      </td>
                      <td className="px-6 py-4">
                        <span className="text-sm font-bold text-oca-blue">{(folder as any).persona || "None"}</span>
                      </td>
                      <td className="px-6 py-4">
                        <button
                          onClick={() => handleToggleAudience(folder)}
                          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-hidden ${
                            folder.audience === "staff" ? "bg-amber-500" : "bg-gray-200"
                          }`}
                          title={folder.audience === "staff" ? "Staff only — click to make available to all (re-index required)" : "All users — click to mark Staff only (re-index required)"}
                        >
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                              folder.audience === "staff" ? "translate-x-5" : "translate-x-0"
                            }`}
                          />
                        </button>
                      </td>
                      <td className="px-6 py-4">
                        <button
                          onClick={() => handleToggleCitation(folder)}
                          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-hidden ${
                            folder.citation !== false ? "bg-oca-verdigris" : "bg-gray-200"
                          }`}
                          title={`Click to ${folder.citation !== false ? "disable" : "enable"} citations of sources from this folder.`}
                        >
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                              folder.citation !== false ? "translate-x-5" : "translate-x-0"
                            }`}
                          />
                        </button>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-2">
                          <StatusBadge status={folder.status} />
                          {folder.status === "error" && folder.errorDetail && (
                            <span 
                              title={folder.errorDetail}
                              className="inline-flex items-center text-red-500 hover:text-red-700 cursor-help transition-colors"
                            >
                              <AlertCircle size={15} />
                            </span>
                          )}
                          {folder.indexedAt && (
                            <span className="text-[10px] text-gray-400">
                              {new Date(folder.indexedAt.seconds * 1000).toLocaleDateString()}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-2">
                          <button 
                            onClick={() => handleViewChunks(folder.unit || null, (folder as any).persona || null, folder.folderId)}
                            title="View Chunks"
                            className="p-2 text-oca-blue hover:bg-oca-blue-tint rounded-lg transition-colors border border-transparent hover:border-oca-blue cursor-pointer"
                          >
                            <Eye size={18} />
                          </button>
                          <button 
                            onClick={() => handleIndexFolder(folder)}
                            disabled={isLoading || !tokens}
                            title={folder.status === "indexing" ? "Folder is currently marked as indexing. Click to re-run indexing now." : "Index Folder"}
                            className="p-2 text-oca-blue hover:bg-oca-blue-tint rounded-lg transition-colors disabled:opacity-30 border border-transparent hover:border-oca-blue cursor-pointer"
                          >
                            {isLoading && folder.status === "indexing" ? <Loader2 size={18} className="animate-spin" /> : <RefreshCw size={18} />}
                          </button>

                          {folder.status === "indexing" && (
                            <button
                              onClick={() => handleResetFolderStatus(folder)}
                              disabled={isLoading}
                              title="Clear stuck indexing status and mark completed"
                              className="p-2 text-amber-600 hover:bg-amber-50 rounded-lg transition-colors text-xs font-bold border border-transparent hover:border-amber-200 cursor-pointer"
                            >
                              <Check size={18} />
                            </button>
                          )}
                          
                          {confirmDeleteId === folder.id ? (
                            <div className="flex items-center gap-2">
                              <button 
                                onClick={() => handleDeleteFolder(folder)}
                                className="px-2 py-1 bg-red-600 text-white text-[10px] font-bold rounded hover:bg-red-700 transition-colors cursor-pointer"
                              >
                                Confirm
                              </button>
                              <button 
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2 py-1 bg-gray-200 text-gray-600 text-[10px] font-bold rounded hover:bg-gray-300 transition-colors cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button 
                              onClick={() => setConfirmDeleteId(folder.id)}
                              disabled={isLoading}
                              title="Delete Folder"
                              className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-30 cursor-pointer"
                            >
                              <Trash2 size={18} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TablePagination
              currentPage={safeFolderPage}
              totalItems={filteredFolders.length}
              pageSize={ITEMS_PER_PAGE}
              onPageChange={setFolderPage}
              itemLabel="folders"
            />
          </div>
        </div>

        {/* Persona Management Section */}
        <div className="mt-20">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-oca-blue text-white flex items-center justify-center shadow-lg border-2 border-oca-blue-tint">
                <Bot size={24} />
              </div>
              <div>
                <h2 className="text-2xl font-black uppercase tracking-tight">AI Personas</h2>
                <p className="text-sm text-gray-500 font-medium">Define specific characters, tones, or industry roles for Lumen and choose whether they appear in the Chat UI menu.</p>
              </div>
            </div>
            <button
              onClick={() => {
                handleCancelEditPersona();
                setIsPersonaModalOpen(true);
              }}
              className="px-5 py-3 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest text-xs flex items-center gap-2 hover:bg-oca-verdigris transition-all shadow-md active:scale-95 border-2 border-oca-blue-tint cursor-pointer self-start sm:self-auto"
            >
              <Plus size={16} />
              Create Persona
            </button>
          </div>

          <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden text-oca-blue">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Display Name</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">ID</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Chat UI Visibility</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {paginatedPersonas.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-6 py-12 text-center text-gray-500">
                        No personas created yet. Click &ldquo;Create Persona&rdquo; to add one.
                      </td>
                    </tr>
                  )}
                  {paginatedPersonas.map((persona) => {
                    const isVisibleInChat = persona.visibleInChat !== false;
                    return (
                      <tr key={persona.id} className="hover:bg-gray-50 transition-colors">
                        <td className="px-6 py-4">
                          <div className="font-bold text-oca-blue">{persona.display_name}</div>
                          {persona.greeting_message && (
                            <div className="text-xs text-gray-400 truncate max-w-md mt-0.5">{persona.greeting_message}</div>
                          )}
                        </td>
                        <td className="px-6 py-4 font-mono text-xs text-gray-500">
                          {persona.persona_id}
                        </td>
                        <td className="px-6 py-4">
                          <div className="flex items-center gap-3">
                            <button
                              onClick={() => handleTogglePersonaVisibility(persona)}
                              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-hidden ${
                                isVisibleInChat ? "bg-oca-verdigris" : "bg-gray-300"
                              }`}
                              title={isVisibleInChat ? "Visible in Chat UI dropdown — click to make Activity-only" : "Hidden from Chat UI (Activity-only) — click to show in Chat UI"}
                            >
                              <span
                                aria-hidden="true"
                                className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                                  isVisibleInChat ? "translate-x-5" : "translate-x-0"
                                }`}
                              />
                            </button>
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider border",
                                isVisibleInChat
                                  ? "bg-oca-verdigris-tint text-oca-verdigris border-oca-verdigris/30"
                                  : "bg-slate-100 text-slate-600 border-slate-200"
                              )}
                            >
                              {isVisibleInChat ? <Eye size={11} /> : <EyeOff size={11} />}
                              {isVisibleInChat ? "Chat Menu" : "Activity Only"}
                            </span>
                          </div>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <div className="flex justify-end gap-2">
                            <button 
                              onClick={() => handleCopyPersona(persona)}
                              className="p-2 text-oca-verdigris hover:bg-oca-verdigris-tint rounded-lg transition-colors border border-transparent hover:border-oca-verdigris/30 cursor-pointer"
                              title="Copy Persona"
                            >
                              <Copy size={18} />
                            </button>
                            <button 
                              onClick={() => handleStartEditPersona(persona)}
                              className="p-2 text-oca-blue hover:bg-oca-blue-tint rounded-lg transition-colors border border-transparent hover:border-oca-blue cursor-pointer"
                              title="Edit Persona"
                            >
                              <Palette size={18} />
                            </button>
                            
                            {confirmDeleteId === persona.id ? (
                              <div className="flex items-center gap-2">
                                <button 
                                  onClick={() => handleDeletePersona(persona.id)}
                                  className="px-2 py-1 bg-red-600 text-white text-[10px] font-bold rounded cursor-pointer"
                                >
                                  Confirm
                                </button>
                                <button 
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="px-2 py-1 bg-gray-200 text-gray-600 text-[10px] font-bold rounded cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button 
                                onClick={() => setConfirmDeleteId(persona.id)}
                                className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors border border-transparent hover:border-red-200 cursor-pointer"
                                title="Delete Persona"
                              >
                                <Trash2 size={18} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <TablePagination
              currentPage={safePersonaPage}
              totalItems={personas.length}
              pageSize={ITEMS_PER_PAGE}
              onPageChange={setPersonaPage}
              itemLabel="personas"
            />
          </div>
        </div>

        {/* Interactive AI Activities Section */}
        <div className="mt-20">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-oca-verdigris text-white flex items-center justify-center shadow-lg border-2 border-oca-blue-tint">
                <ClipboardList size={24} />
              </div>
              <div>
                <h2 className="text-2xl font-black uppercase tracking-tight">Interactive AI Activities</h2>
                <p className="text-sm text-gray-500 font-medium">Create embeddable contextual task sheets or chat interfaces with persona support.</p>
              </div>
            </div>
            <button
              onClick={() => {
                cancelEditActivity();
                setIsActivityModalOpen(true);
              }}
              className="px-5 py-3 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest text-xs flex items-center gap-2 hover:bg-oca-verdigris transition-all shadow-md active:scale-95 border-2 border-oca-blue-tint cursor-pointer self-start sm:self-auto"
            >
              <Plus size={16} />
              Create Activity
            </button>
          </div>

          <div className="bg-white rounded-[2rem] shadow-sm border-2 border-gray-100 overflow-hidden text-oca-blue">
            <div className="px-8 py-5 border-b border-gray-100 flex items-center justify-between">
              <h3 className="text-lg font-black uppercase tracking-tight">Existing Activities</h3>
              <span className="text-xs font-bold bg-indigo-50 text-indigo-600 px-3 py-1 rounded-full">
                {activities.length} Total
              </span>
            </div>

            <div className="overflow-x-auto font-sans">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-100">
                    <th className="px-6 py-4 text-[10px] font-black uppercase tracking-widest text-gray-400">Activity Details</th>
                    <th className="px-6 py-4 text-[10px] font-black uppercase tracking-widest text-gray-400">Associated Personas</th>
                    <th className="px-6 py-4 text-[10px] font-black uppercase tracking-widest text-gray-400">Status & Override</th>
                    <th className="px-6 py-4 text-[10px] font-black uppercase tracking-widest text-gray-400">Embed Codes</th>
                    <th className="px-6 py-4 text-right text-[10px] font-black uppercase tracking-widest text-gray-400">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {paginatedActivities.map(activity => {
                    const hasOverride = !!activity.systemPrompt?.trim();
                    return (
                      <React.Fragment key={activity.id}>
                        <tr className="hover:bg-gray-50/55 transition-colors">
                          <td className="px-6 py-5">
                            <div className="font-bold text-gray-800 text-sm">{activity.name}</div>
                            {activity.description && (
                              <div className="text-xs text-gray-400 mt-1 max-w-md truncate">{activity.description}</div>
                            )}
                            <div className="text-[10px] text-gray-400 mt-1 font-mono">{activity.id}</div>
                          </td>
                          <td className="px-6 py-5">
                            <div className="flex flex-wrap gap-1">
                              {activity.personaIds?.map(pId => {
                                const matchPersona = personas.find(p => p.id === pId);
                                return (
                                  <span key={pId} className="px-2 py-0.5 bg-gray-100 text-gray-600 rounded-full text-[10px] font-medium border border-gray-200">
                                    {matchPersona ? matchPersona.display_name : `Id: ${pId}`}
                                  </span>
                                );
                              })}
                            </div>
                          </td>
                          <td className="px-6 py-5">
                            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold border ${
                              hasOverride 
                                ? "bg-green-50 text-green-700 border-green-200" 
                                : "bg-gray-50 text-gray-500 border-gray-200"
                            }`}>
                              {hasOverride ? "System Override Active" : "No Custom Override"}
                            </span>
                            <div className="mt-1.5 text-[9px] text-gray-400 font-bold">
                              {activity.ltiEnabled !== false ? "LTI 1.3 Active" : "Internal"}
                            </div>
                          </td>
                          <td className="px-6 py-5">
                            <button
                              onClick={() => setActiveEmbedCodesId(activeEmbedCodesId === activity.id ? null : activity.id)}
                              className="px-3 py-1.5 bg-indigo-50 hover:bg-slate-100 text-indigo-600 rounded-lg text-xs font-bold transition-all border border-indigo-200 flex items-center gap-1.5 cursor-pointer"
                            >
                              <Code size={14} />
                              Embed Info
                            </button>
                          </td>
                          <td className="px-6 py-5 text-right">
                            <div className="flex items-center justify-end gap-2">
                              <button 
                                onClick={() => startCopyActivity(activity)}
                                className="p-2 text-oca-verdigris hover:bg-oca-verdigris-tint rounded-lg transition-all border border-transparent hover:border-oca-verdigris/30 cursor-pointer"
                                title="Copy Activity"
                              >
                                <Copy size={18} />
                              </button>
                              <button 
                                onClick={() => startEditActivity(activity)}
                                className="p-2 text-gray-500 hover:bg-gray-50 hover:text-oca-blue rounded-lg transition-all border border-transparent hover:border-gray-100 cursor-pointer"
                                title="Edit Activity"
                              >
                                <Bot size={18} />
                              </button>

                              {confirmDeleteActivityId === activity.id ? (
                                <div className="flex items-center gap-1 bg-red-50 p-1 rounded-lg border border-red-100">
                                  <button 
                                    onClick={() => handleDeleteActivity(activity.id)}
                                    className="px-2 py-1 bg-red-600 text-white text-[10px] font-bold rounded hover:bg-red-700 whitespace-nowrap cursor-pointer"
                                  >
                                    Confirm
                                  </button>
                                  <button 
                                    onClick={() => setConfirmDeleteActivityId(null)}
                                    className="px-2 py-1 bg-gray-200 text-gray-600 text-[10px] font-bold rounded cursor-pointer"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <button 
                                  onClick={() => setConfirmDeleteActivityId(activity.id)}
                                  className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors border border-transparent hover:border-red-200 cursor-pointer"
                                  title="Delete Activity"
                                >
                                  <Trash2 size={18} />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                        
                        {activeEmbedCodesId === activity.id && (
                          <tr>
                            <td colSpan={5} className="bg-gray-50/70 px-8 py-6 border-b border-gray-100">
                              <div className="space-y-4">
                                <div className="flex items-center justify-between pb-2 border-b border-gray-200">
                                  <h4 className="text-xs font-black uppercase tracking-wider text-indigo-900">Activity Embedding Codes</h4>
                                  <button
                                    onClick={() => setActiveEmbedCodesId(null)}
                                    className="text-gray-400 hover:text-gray-600 cursor-pointer"
                                  >
                                    <X size={16} />
                                  </button>
                                </div>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-left">
                                  <div className="space-y-1">
                                    <span className="block text-[9px] font-black uppercase tracking-widest text-gray-400">Web Component Embed Code (iframe)</span>
                                    <p className="text-[10px] text-gray-550 mb-1 leading-normal">Copy this code to place the full-width interactive activity on any HTML page or VLE.</p>
                                    <div className="relative">
                                      <textarea 
                                        readOnly 
                                        value={`<iframe src="${window.location.origin}/activity/${activity.id}" width="100%" height="600" style="border:1px solid #e2e8f0; border-radius:16px;" allow="microphone; camera"></iframe>`}
                                        className="w-full bg-gray-900 text-gray-300 p-3 rounded-lg text-[10px] font-mono select-all h-20 outline-none leading-relaxed"
                                      />
                                      <button
                                        onClick={() => {
                                          navigator.clipboard.writeText(`<iframe src="${window.location.origin}/activity/${activity.id}" width="100%" height="600" style="border:1px solid #e2e8f0; border-radius:16px;" allow="microphone; camera"></iframe>`);
                                          showNotification("Iframe embed code copied!", "success");
                                        }}
                                        className="absolute bottom-2 right-2 p-1.5 bg-gray-800 text-gray-400 hover:bg-gray-700 hover:text-white rounded transition-all cursor-pointer"
                                        title="Copy Code"
                                      >
                                        <Copy size={12} />
                                      </button>
                                    </div>
                                  </div>

                                  <div className="space-y-1">
                                    <span className="block text-[9px] font-black uppercase tracking-widest text-gray-400">LTI 1.3 / Moodle Registration URLs</span>
                                    <p className="text-[10px] text-gray-550 mb-1 leading-normal">Use these endpoint URLs to configure this activity inside your Moodle External Tool settings.</p>
                                    
                                    <div className="space-y-2">
                                      <div>
                                        <div className="flex justify-between items-center text-[9px] text-gray-500 font-bold">
                                          <span>Tool / Launch URL</span>
                                          <button
                                            onClick={() => {
                                              navigator.clipboard.writeText(`${window.location.origin}/lti/launch?activity=${activity.id}`);
                                              showNotification("Launch URL copied!", "success");
                                            }}
                                            className="text-indigo-600 hover:underline cursor-pointer"
                                          >
                                            Copy
                                          </button>
                                        </div>
                                        <div className="p-2 bg-white border border-gray-200 rounded font-mono text-[9px] text-gray-600 select-all">
                                          {window.location.origin}/lti/launch?activity={activity.id}
                                        </div>
                                      </div>
                                      
                                      <div>
                                        <div className="flex justify-between items-center text-[9px] text-gray-500 font-bold">
                                          <span>Initiate Login URL</span>
                                          <button
                                            onClick={() => {
                                              navigator.clipboard.writeText(`${window.location.origin}/lti/login`);
                                              showNotification("Login URL copied!", "success");
                                            }}
                                            className="text-indigo-600 hover:underline cursor-pointer"
                                          >
                                            Copy
                                          </button>
                                        </div>
                                        <div className="p-2 bg-white border border-gray-200 rounded font-mono text-[9px] text-gray-600 select-all">
                                          {window.location.origin}/lti/login
                                        </div>
                                      </div>

                                      <div>
                                        <div className="flex justify-between items-center text-[9px] text-gray-500 font-bold">
                                          <span>Redirection URI(s)</span>
                                          <button
                                            onClick={() => {
                                              navigator.clipboard.writeText(`${window.location.origin}/lti/launch`);
                                              showNotification("Redirection URI copied!", "success");
                                            }}
                                            className="text-indigo-600 hover:underline cursor-pointer"
                                          >
                                            Copy
                                          </button>
                                        </div>
                                        <div className="p-2 bg-white border border-gray-200 rounded font-mono text-[9px] text-gray-600 select-all">
                                          {window.location.origin}/lti/launch
                                        </div>
                                      </div>

                                      <div>
                                        <div className="flex justify-between items-center text-[9px] text-gray-500 font-bold">
                                          <span>Public Keyset URL</span>
                                          <button
                                            onClick={() => {
                                              navigator.clipboard.writeText(`${window.location.origin}/lti/keyset`);
                                              showNotification("Keyset URL copied!", "success");
                                            }}
                                            className="text-indigo-600 hover:underline cursor-pointer"
                                          >
                                            Copy
                                          </button>
                                        </div>
                                        <div className="p-2 bg-white border border-gray-200 rounded font-mono text-[9px] text-gray-600 select-all">
                                          {window.location.origin}/lti/keyset
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                  {activities.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-6 py-12 text-center text-xs text-gray-400">
                        No activities configured. Click &ldquo;Create Activity&rdquo; to add one.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <TablePagination
              currentPage={safeActivityPage}
              totalItems={activities.length}
              pageSize={ITEMS_PER_PAGE}
              onPageChange={setActivityPage}
              itemLabel="activities"
            />
          </div>
        </div>

        {/* Moodle Cataloguing Section */}
        <div className="mt-20">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-oca-blue text-white flex items-center justify-center shadow-lg border-2 border-oca-blue-tint">
                <GraduationCap size={24} />
              </div>
              <div>
                <h2 className="text-2xl font-black uppercase tracking-tight">Moodle Course Cataloguing</h2>
                <p className="text-sm text-gray-500 font-medium">Catalogue OCA Learn course units for unit-specific AI knowledge.</p>
              </div>
            </div>
            <button
              onClick={() => setIsMoodleModalOpen(true)}
              className="px-5 py-3 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest text-xs flex items-center gap-2 hover:bg-oca-verdigris transition-all shadow-md active:scale-95 border-2 border-oca-blue-tint cursor-pointer self-start sm:self-auto"
            >
              <Plus size={16} />
              Catalogue Unit
            </button>
          </div>

          <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden text-oca-blue">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Unit Code</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Course Name</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700">Status</th>
                    <th className="px-6 py-4 text-sm font-semibold text-gray-700 min-w-[140px] text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {paginatedMoodleUnits.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-6 py-12 text-center text-gray-500">
                        No Moodle units catalogued yet. Click &ldquo;Catalogue Unit&rdquo; to index a unit.
                      </td>
                    </tr>
                  )}
                  {paginatedMoodleUnits.map((unit) => (
                    <tr key={unit.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-6 py-4">
                        <div className="font-black text-oca-verdigris uppercase tracking-tight">{unit.unitCode}</div>
                        <div className="text-[10px] text-gray-400 font-mono italic">ID: {unit.courseId}</div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="text-sm text-gray-700 line-clamp-1">{unit.fullname}</div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-2">
                          <StatusBadge status={unit.status} />
                          {unit.cataloguedAt && (
                            <span className="text-[10px] text-gray-400">
                              {new Date(unit.cataloguedAt.seconds * 1000).toLocaleDateString()}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-2">
                          <button 
                            onClick={() => setSelectedAuditUnit(unit)}
                            title="Indexing Audit Report"
                            className="p-2 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors border border-transparent hover:border-indigo-200 cursor-pointer"
                          >
                            <ClipboardList size={18} />
                          </button>
                          <button 
                            onClick={() => handleViewChunks(unit.unitCode)}
                            title="View Chunks"
                            className="p-2 text-oca-blue hover:bg-oca-blue-tint rounded-lg transition-colors border border-transparent hover:border-oca-blue cursor-pointer"
                          >
                            <Eye size={18} />
                          </button>
                          {confirmDeleteId === unit.id ? (
                          <div className="flex items-center gap-2">
                            <button 
                              onClick={() => handleDeleteMoodleUnit(unit)}
                              className="px-3 py-1 bg-red-600 text-white text-xs font-bold rounded-lg hover:bg-red-700 transition-colors cursor-pointer"
                            >
                              Confirm
                            </button>
                            <button 
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-3 py-1 bg-gray-200 text-gray-600 text-xs font-bold rounded-lg hover:bg-gray-300 transition-colors cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button 
                            onClick={() => setConfirmDeleteId(unit.id)}
                            disabled={isLoading}
                            className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-30 cursor-pointer"
                          >
                            <Trash2 size={18} />
                          </button>
                        )}
                      </div>
                    </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TablePagination
              currentPage={safeMoodlePage}
              totalItems={moodleUnits.length}
              pageSize={ITEMS_PER_PAGE}
              onPageChange={setMoodlePage}
              itemLabel="units"
            />
          </div>
        </div>

        {/* Feedback Themes Section */}
        <div className="mt-16">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-indigo-50 flex items-center justify-center text-indigo-600">
                <Palette size={20} />
              </div>
              <div>
                <h2 className="text-xl font-bold">Creative Feedback Themes</h2>
                <p className="text-sm text-gray-500">Configure custom prompts for different artistic disciplines.</p>
              </div>
            </div>
            <button
              onClick={() => {
                handleCancelEditTheme();
                setIsThemeModalOpen(true);
              }}
              className="px-5 py-3 bg-indigo-600 text-white rounded-2xl font-black uppercase tracking-widest text-xs flex items-center gap-2 hover:bg-indigo-700 transition-all shadow-md active:scale-95 cursor-pointer self-start sm:self-auto"
            >
              <Plus size={16} />
              Add Theme
            </button>
          </div>

          <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between">
              <h3 className="font-bold">Existing Themes</h3>
              <span className="text-xs font-bold text-gray-400">{themes.length} Total</span>
            </div>
            <div className="divide-y divide-gray-100">
              {paginatedThemes.length === 0 && (
                <div className="p-12 text-center text-gray-500">
                  No themes configured yet. Click &ldquo;Add Theme&rdquo; to create one.
                </div>
              )}
              {paginatedThemes.map((theme) => {
                const isEditingThis = editingTheme?.id === theme.id;
                return (
                  <div 
                    key={theme.id} 
                    className={cn(
                      "p-6 transition-colors group relative border-l-4",
                      isEditingThis 
                        ? "bg-indigo-50/50 border-l-indigo-600" 
                        : "hover:bg-gray-50 border-l-transparent"
                    )}
                  >
                    <div className="flex justify-between items-start mb-2">
                      <div className="flex items-center gap-2">
                        <h4 className="font-bold text-indigo-600">{theme.name}</h4>
                        {isEditingThis && (
                          <span className="text-[10px] bg-indigo-100 text-indigo-700 font-semibold px-2 py-0.5 rounded-full">
                            Editing
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        <button 
                          onClick={() => handleStartEditTheme(theme)}
                          disabled={isLoading}
                          className="p-1.5 text-indigo-600 hover:bg-indigo-100/60 rounded-lg transition-all cursor-pointer"
                          title="Edit Prompt"
                        >
                          <Pencil size={16} />
                        </button>
                        {confirmDeleteId === theme.id ? (
                          <div className="flex items-center gap-1 ml-1">
                            <button 
                              onClick={() => handleDeleteTheme(theme.id)}
                              className="px-2 py-1 bg-red-600 text-white text-[10px] font-bold rounded hover:bg-red-700 transition-colors cursor-pointer"
                            >
                              Confirm
                            </button>
                            <button 
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2 py-1 bg-gray-200 text-gray-600 text-[10px] font-bold rounded hover:bg-gray-300 transition-colors cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button 
                            onClick={() => setConfirmDeleteId(theme.id)}
                            disabled={isLoading}
                            className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-all disabled:opacity-30 cursor-pointer"
                            title="Delete Theme"
                          >
                            <Trash2 size={16} />
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="text-xs text-gray-600 line-clamp-3 leading-relaxed italic whitespace-pre-wrap">
                      &ldquo;{theme.prompt}&rdquo;
                    </p>
                  </div>
                );
              })}
            </div>
            <TablePagination
              currentPage={safeThemePage}
              totalItems={themes.length}
              pageSize={ITEMS_PER_PAGE}
              onPageChange={setThemePage}
              itemLabel="themes"
            />
          </div>
        </div>

        {/* Add Folder Popover Modal */}
        <AnimatePresence>
          {isAddFolderModalOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
              onClick={() => setIsAddFolderModalOpen(false)}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 12 }}
                onClick={(e) => e.stopPropagation()}
                className="bg-white rounded-[2rem] shadow-2xl border-2 border-oca-blue w-full max-w-lg max-h-[90vh] overflow-y-auto p-8"
              >
                <div className="flex items-center justify-between mb-6 pb-4 border-b border-gray-100">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-oca-blue-tint flex items-center justify-center text-oca-blue border border-oca-blue">
                      <FolderPlus size={20} />
                    </div>
                    <div>
                      <h2 className="text-xl font-black uppercase tracking-tight">Add Folder</h2>
                      <p className="text-[10px] text-gray-400 font-bold uppercase tracking-widest">Knowledge Base</p>
                    </div>
                  </div>
                  <button
                    onClick={() => setIsAddFolderModalOpen(false)}
                    className="p-2 hover:bg-gray-100 rounded-full transition-colors cursor-pointer"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="space-y-5">
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Folder Name</label>
                    <input 
                      type="text" 
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      placeholder="e.g. Policies & Guidance"
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-medium"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">GDrive Folder ID</label>
                    <input 
                      type="text" 
                      value={newFolderId}
                      onChange={(e) => setNewFolderId(e.target.value)}
                      placeholder="1abc123... or Google Drive folder URL"
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-mono text-sm"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Unit Context (Optional)</label>
                      <input 
                        type="text" 
                        value={newFolderUnit}
                        onChange={(e) => setNewFolderUnit(e.target.value)}
                        placeholder="e.g. GD101"
                        className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-bold"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Persona Scope (Optional)</label>
                      <select 
                        value={newFolderPersona}
                        onChange={(e) => setNewFolderPersona(e.target.value)}
                        className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-bold"
                      >
                        <option value="">Global / No Persona</option>
                        {personas.map(p => (
                          <option key={p.id} value={p.persona_id}>{p.display_name}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <label className="flex items-start gap-3 p-4 rounded-xl border-2 border-gray-100 bg-gray-50 cursor-pointer hover:border-oca-blue/40 transition-colors">
                    <input
                      type="checkbox"
                      checked={newFolderStaffOnly}
                      onChange={(e) => setNewFolderStaffOnly(e.target.checked)}
                      className="mt-1 h-4 w-4 rounded border-gray-300 text-oca-blue focus:ring-oca-blue"
                    />
                    <span>
                      <span className="flex items-center gap-2 text-sm font-black uppercase tracking-wide text-oca-blue">
                        <Shield size={14} /> Staff only
                      </span>
                      <span className="block text-xs text-gray-500 mt-1 font-medium">
                        Indexed content is available only in the staff desktop assistant — never in student Lumen chat.
                      </span>
                    </span>
                  </label>
                  <div className="flex gap-3 pt-2">
                    <button
                      onClick={() => setIsAddFolderModalOpen(false)}
                      className="flex-1 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black uppercase tracking-widest hover:bg-gray-200 transition-all cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button 
                      onClick={handleAddFolder}
                      disabled={isLoading || !newFolderId || !newFolderName}
                      className="flex-[2] py-4 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest hover:bg-oca-verdigris disabled:opacity-50 transition-all shadow-lg active:scale-95 border-2 border-oca-blue-tint cursor-pointer"
                    >
                      Add to Index List
                    </button>
                  </div>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Create / Edit Persona Popover Modal */}
        <AnimatePresence>
          {isPersonaModalOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
              onClick={handleCancelEditPersona}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 12 }}
                onClick={(e) => e.stopPropagation()}
                className="bg-white rounded-[2rem] shadow-2xl border-2 border-oca-blue w-full max-w-lg max-h-[90vh] overflow-y-auto p-8 text-oca-blue"
              >
                <div className="flex items-center justify-between mb-6 pb-4 border-b border-gray-100">
                  <h3 className="text-xl font-black uppercase tracking-tight flex items-center gap-2">
                    {editingPersona ? (
                      <Palette size={20} className="text-oca-verdigris" />
                    ) : (
                      <Plus size={20} className="text-oca-verdigris" />
                    )}
                    {editingPersona ? "Edit Persona" : "Create Persona"}
                  </h3>
                  <button
                    onClick={handleCancelEditPersona}
                    className="p-2 hover:bg-gray-100 rounded-full transition-colors cursor-pointer"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="space-y-5">
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Persona ID (URL Friendly)</label>
                    <input 
                      type="text" 
                      value={newPersonaId}
                      onChange={(e) => setNewPersonaId(e.target.value)}
                      disabled={!!editingPersona}
                      placeholder="e.g. van_gogh"
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-mono disabled:opacity-50"
                    />
                    {editingPersona && (
                      <p className="text-[9px] text-gray-400 mt-1 ml-1">ID cannot be changed after creation.</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Display Name</label>
                    <input 
                      type="text" 
                      value={newPersonaName}
                      onChange={(e) => setNewPersonaName(e.target.value)}
                      placeholder="e.g. Vincent van Gogh"
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-bold"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">System Prompt / Instructions</label>
                    <textarea 
                      value={newPersonaPrompt}
                      onChange={(e) => setNewPersonaPrompt(e.target.value)}
                      placeholder="Define the persona's tone, focus, and personality..."
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-medium h-32"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Greeting Message (Optional)</label>
                    <input 
                      type="text" 
                      value={newPersonaGreeting}
                      onChange={(e) => setNewPersonaGreeting(e.target.value)}
                      placeholder="e.g. Welcome to my studio."
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-medium"
                    />
                  </div>
                  <label className="flex items-center justify-between gap-4 p-4 rounded-xl border-2 border-gray-100 bg-gray-50 cursor-pointer hover:border-oca-blue/40 transition-colors">
                    <div>
                      <span className="flex items-center gap-2 text-xs font-black uppercase tracking-wide text-oca-blue">
                        {newPersonaVisibleInChat ? <Eye size={14} className="text-oca-verdigris" /> : <EyeOff size={14} className="text-gray-400" />}
                        Show in Chat UI Menu
                      </span>
                      <span className="block text-[11px] text-gray-500 mt-0.5 font-medium">
                        When disabled, this persona can still be used inside Interactive Activities without appearing in the main Chatbot selector.
                      </span>
                    </div>
                    <input
                      type="checkbox"
                      checked={newPersonaVisibleInChat}
                      onChange={(e) => setNewPersonaVisibleInChat(e.target.checked)}
                      className="h-5 w-5 rounded border-gray-300 accent-oca-verdigris shrink-0 cursor-pointer"
                    />
                  </label>
                  <div className="flex gap-3 pt-2">
                    <button 
                      onClick={handleCancelEditPersona}
                      className="flex-1 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black uppercase tracking-widest hover:bg-gray-200 transition-all border-2 border-transparent cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button 
                      onClick={editingPersona ? handleUpdatePersona : handleAddPersona}
                      disabled={isLoading || !newPersonaId || !newPersonaName || !newPersonaPrompt}
                      className="flex-[2] py-4 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest hover:bg-oca-verdigris disabled:opacity-50 transition-all shadow-lg border-2 border-oca-blue-tint flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isLoading && <Loader2 size={20} className="animate-spin" />}
                      {isLoading ? "Processing..." : (editingPersona ? "Update Persona" : "Add Persona")}
                    </button>
                  </div>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Create / Edit Activity Popover Modal */}
        <AnimatePresence>
          {isActivityModalOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
              onClick={cancelEditActivity}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 12 }}
                onClick={(e) => e.stopPropagation()}
                className="bg-white rounded-[2rem] shadow-2xl border-2 border-oca-blue w-full max-w-xl max-h-[90vh] overflow-y-auto p-8 text-oca-blue"
              >
                <div className="flex items-center justify-between mb-6 pb-4 border-b border-gray-100">
                  <h3 className="text-xl font-black uppercase tracking-tight flex items-center gap-2">
                    {editingActivity ? (
                      <Palette size={20} className="text-oca-verdigris" />
                    ) : (
                      <Plus size={20} className="text-oca-verdigris" />
                    )}
                    {editingActivity ? "Edit Activity" : "Create Activity"}
                  </h3>
                  <button
                    onClick={cancelEditActivity}
                    className="p-2 hover:bg-gray-100 rounded-full transition-colors cursor-pointer"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="space-y-5">
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Activity Name</label>
                    <input 
                      type="text" 
                      value={newActivityName}
                      onChange={(e) => setNewActivityName(e.target.value)}
                      placeholder="e.g. Creative Photography Critique"
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-bold text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Short Description</label>
                    <input 
                      type="text" 
                      value={newActivityDesc}
                      onChange={(e) => setNewActivityDesc(e.target.value)}
                      placeholder="e.g. Exercises for finding focus and style."
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-medium text-sm"
                    />
                  </div>
                  
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Associate AI Personas (Select 1 or more)</label>
                    <p className="text-[10px] text-gray-400 mb-2 ml-1">The first chosen persona will act as the default voice. Both Chat Menu and Activity-Only personas can be selected.</p>
                    <div className="max-h-44 overflow-y-auto border-2 border-gray-100 rounded-xl p-3 bg-gray-50 space-y-2">
                      {personas.map(persona => {
                        const isSelected = newActivityPersonas.includes(persona.id);
                        return (
                          <label key={persona.id} className="flex items-center gap-3 p-2.5 bg-white rounded-lg border border-gray-100 hover:border-oca-blue-tint cursor-pointer select-none transition-all">
                            <input 
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelectPersona(persona.id)}
                              className="rounded border-gray-300 text-oca-blue focus:ring-oca-blue"
                            />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <p className="text-xs font-bold text-gray-700 truncate">{persona.display_name}</p>
                                {persona.visibleInChat === false && (
                                  <span className="px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded text-[9px] font-bold uppercase tracking-wider border border-slate-200">
                                    Activity Only
                                  </span>
                                )}
                              </div>
                              <p className="text-[9px] text-gray-400">ID: {persona.persona_id}</p>
                            </div>
                          </label>
                        );
                      })}
                      {personas.length === 0 && (
                        <p className="text-xs text-gray-400 py-4 text-center">No personas created yet.</p>
                      )}
                    </div>
                  </div>

                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">
                      System Prompt Override (Optional)
                    </label>
                    <p className="text-[10px] text-gray-400 mb-2 ml-1">Overrides whatever instruction has been setup for the associated personas.</p>
                    <textarea 
                      value={newActivitySystemPrompt}
                      onChange={(e) => setNewActivitySystemPrompt(e.target.value)}
                      placeholder="Write your special instructions here to steer the activity..."
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-medium text-xs h-32 animate-none"
                    />
                  </div>

                  <div className="flex items-center gap-2 px-1">
                    <input 
                      type="checkbox"
                      id="lti-enabled-toggle"
                      checked={newActivityLti}
                      onChange={(e) => setNewActivityLti(e.target.checked)}
                      className="rounded border-gray-300 text-oca-blue focus:ring-oca-blue h-4 w-4"
                    />
                    <label htmlFor="lti-enabled-toggle" className="text-xs font-bold text-gray-600 select-none cursor-pointer">
                      Enable LTI 1.3 Deep Linking for Moodle
                    </label>
                  </div>

                  <div className="flex gap-3 pt-2">
                    <button 
                      onClick={cancelEditActivity}
                      className="flex-1 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black uppercase tracking-widest hover:bg-gray-200 transition-all border-2 border-transparent cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button 
                      onClick={handleSaveActivity}
                      disabled={isLoading}
                      className="flex-[2] py-4 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest hover:bg-oca-verdigris disabled:opacity-50 transition-all flex items-center justify-center gap-2 shadow-lg active:scale-95 border-2 border-oca-blue-tint cursor-pointer"
                    >
                      {isLoading ? <Loader2 size={18} className="animate-spin" /> : <Check size={18} />}
                      {editingActivity ? "Update" : "Create"}
                    </button>
                  </div>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Catalogue Moodle Unit Popover Modal */}
        <AnimatePresence>
          {isMoodleModalOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
              onClick={() => setIsMoodleModalOpen(false)}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 12 }}
                onClick={(e) => e.stopPropagation()}
                className="bg-white rounded-[2rem] shadow-2xl border-2 border-oca-blue w-full max-w-lg max-h-[90vh] overflow-y-auto p-8 text-oca-blue"
              >
                <div className="flex items-center justify-between mb-6 pb-4 border-b border-gray-100">
                  <h3 className="text-xl font-black uppercase tracking-tight flex items-center gap-2">
                    <Plus size={20} className="text-oca-verdigris" />
                    Catalogue Moodle Unit
                  </h3>
                  <button
                    onClick={() => setIsMoodleModalOpen(false)}
                    className="p-2 hover:bg-gray-100 rounded-full transition-colors cursor-pointer"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="space-y-6">
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2 ml-1">Unit Code</label>
                    <input 
                      type="text" 
                      value={newMoodleUnitCode}
                      onChange={(e) => setNewMoodleUnitCode(e.target.value)}
                      placeholder="e.g. PH4APH0925"
                      className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-bold"
                    />
                  </div>
                  <div className="flex gap-3">
                    <button
                      onClick={() => setIsMoodleModalOpen(false)}
                      className="px-5 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black uppercase tracking-widest hover:bg-gray-200 transition-all cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button 
                      onClick={handleCatalogueMoodleUnit}
                      disabled={isLoading || !newMoodleUnitCode}
                      className="flex-1 py-4 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest hover:bg-oca-verdigris disabled:opacity-50 transition-all flex items-center justify-center gap-2 shadow-lg active:scale-95 border-2 border-oca-blue-tint cursor-pointer"
                    >
                      {isLoading ? <Loader2 size={20} className="animate-spin" /> : <RefreshCw size={20} />}
                      Catalogue
                    </button>
                    <button 
                      onClick={runMoodleDiagnostic}
                      disabled={isLoading || !newMoodleUnitCode}
                      title="Run Connection Diagnostic"
                      className="px-4 py-4 bg-gray-100 text-gray-600 rounded-2xl hover:bg-oca-blue-tint hover:text-oca-blue disabled:opacity-50 transition-all border-2 border-transparent hover:border-oca-blue cursor-pointer font-bold text-xs flex items-center gap-1.5"
                    >
                      <Activity size={18} />
                      Test
                    </button>
                  </div>

                  {moodleDiagnostic && (
                    <div className="bg-gray-50 rounded-2xl border border-gray-200 p-5">
                      <h4 className="text-xs font-bold mb-3 uppercase tracking-wider text-gray-500">Connection Diagnostic</h4>
                      <div className="space-y-2.5">
                        <DiagnosticItem label="Token Authentication" status={moodleDiagnostic.auth} />
                        <DiagnosticItem label="Course Lookup" status={moodleDiagnostic.lookup} />
                        <DiagnosticItem label="Content Access" status={moodleDiagnostic.contents} />
                        <DiagnosticItem label="Book Module Detection" status={moodleDiagnostic.books} />
                        <DiagnosticItem label="Book Content Extraction" status={moodleDiagnostic.chapters} />
                      </div>
                      {moodleDiagnostic.error && (
                        <div className="mt-4 p-3 bg-red-50 text-red-600 text-xs rounded-lg border border-red-100">
                          <strong>Error:</strong> {moodleDiagnostic.error}
                        </div>
                      )}
                      {moodleDiagnostic.contents === false && (
                        <div className="mt-4 p-3 bg-amber-50 text-amber-700 text-[10px] rounded-lg border border-amber-100 leading-relaxed">
                          <strong>Fix:</strong> Ask your Moodle Admin to add <code>core_course_get_contents</code> to the Web Service functions.
                        </div>
                      )}
                      {moodleDiagnostic.chapters === false && (
                        <div className="mt-4 p-3 bg-amber-50 text-amber-700 text-[10px] rounded-lg border border-amber-100 leading-relaxed">
                          <strong>Note:</strong> No downloadable HTML content found for books in this course. Lumen will fall back to indexing book descriptions.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Add / Edit Theme Popover Modal */}
        <AnimatePresence>
          {isThemeModalOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
              onClick={handleCancelEditTheme}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 12 }}
                onClick={(e) => e.stopPropagation()}
                className="bg-white rounded-[2rem] shadow-2xl border-2 border-indigo-200 w-full max-w-lg max-h-[90vh] overflow-y-auto p-8"
              >
                <div className="flex items-center justify-between mb-6 pb-4 border-b border-gray-100">
                  <h3 className="text-xl font-bold flex items-center gap-2 text-gray-900">
                    {editingTheme ? (
                      <>
                        <Pencil size={18} className="text-indigo-600" />
                        Edit Theme
                      </>
                    ) : (
                      <>
                        <Plus size={18} className="text-indigo-600" />
                        Add Theme
                      </>
                    )}
                  </h3>
                  <button
                    onClick={handleCancelEditTheme}
                    className="p-2 hover:bg-gray-100 rounded-full transition-colors cursor-pointer"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Theme Name</label>
                    <input 
                      type="text" 
                      value={newThemeName}
                      onChange={(e) => setNewThemeName(e.target.value)}
                      placeholder="e.g. Photography"
                      className="w-full px-4 py-2.5 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-indigo-500 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">System Prompt</label>
                    <textarea 
                      value={newThemePrompt}
                      onChange={(e) => setNewThemePrompt(e.target.value)}
                      placeholder="You are an expert tutor in..."
                      rows={6}
                      className="w-full px-4 py-2.5 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-indigo-500 outline-none text-xs"
                    />
                  </div>
                  <div className="flex gap-3 pt-2">
                    <button 
                      onClick={handleCancelEditTheme}
                      className="flex-1 py-3 bg-gray-100 text-gray-700 rounded-xl font-semibold hover:bg-gray-200 transition-colors cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button 
                      onClick={editingTheme ? handleUpdateTheme : handleAddTheme}
                      disabled={isLoading || !newThemeName || !newThemePrompt}
                      className="flex-[2] py-3 bg-indigo-600 text-white rounded-xl font-semibold hover:bg-indigo-700 disabled:opacity-50 transition-colors cursor-pointer"
                    >
                      {editingTheme ? "Update Theme" : "Save Theme"}
                    </button>
                  </div>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Chunks Modal */}
        <AnimatePresence>
          {isChunksModalOpen && (
            <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
              <motion.div 
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.95 }}
                className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[80vh] flex flex-col overflow-hidden"
              >
                <div className="p-6 border-b-2 border-oca-blue flex items-center justify-between bg-white text-oca-blue">
                  <div>
                    <h3 className="text-xl font-black uppercase tracking-tight">Knowledge Base Chunks</h3>
                    <p className="text-oca-verdigris text-xs font-black uppercase tracking-widest mt-1">Viewing data for: <span className="font-mono">{viewingUnitCode}</span></p>
                  </div>
                  <button 
                    onClick={() => setIsChunksModalOpen(false)}
                    className="p-2 hover:bg-oca-blue-tint rounded-full transition-colors border-2 border-transparent hover:border-oca-blue"
                  >
                    <X size={24} />
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto p-6 space-y-4 bg-gray-50">
                  {selectedUnitChunks.length === 0 ? (
                    <div className="text-center py-12 text-gray-500">
                      No chunks found for this unit.
                    </div>
                  ) : (
                    selectedUnitChunks.map((chunk, i) => (
                      <div key={chunk.id} className="bg-white p-5 rounded-3xl border-2 border-oca-blue shadow-sm hover:translate-x-1 transition-transform">
                        <div className="flex items-center justify-between mb-3 pb-3 border-b border-gray-100">
                          <span className="text-[10px] font-black text-oca-verdigris uppercase tracking-widest">Chunk #{i + 1}</span>
                          <div className="flex items-center gap-2">
                            {chunk.url && (
                              <a 
                                href={chunk.url} 
                                target="_blank" 
                                rel="noopener noreferrer"
                                className="text-[10px] text-oca-blue font-black uppercase tracking-widest hover:underline flex items-center gap-1"
                              >
                                <ExternalLink size={10} />
                                View Source
                              </a>
                            )}
                            <span className="text-[10px] text-gray-400 font-mono italic">{chunk.fileName || "Moodle Content"}</span>
                          </div>
                        </div>
                        <p className="text-sm text-gray-700 leading-relaxed whitespace-pre-wrap">{chunk.text}</p>
                        {chunk.indexedAt && (
                          <div className="mt-2 pt-2 border-t border-gray-50 text-[9px] text-gray-400 text-right">
                            Indexed: {new Date(chunk.indexedAt.seconds * 1000).toLocaleString()}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
                <div className="p-4 border-t border-gray-100 bg-white flex justify-end">
                  <button 
                    onClick={() => setIsChunksModalOpen(false)}
                    className="px-6 py-2 bg-gray-100 text-gray-600 rounded-xl font-bold hover:bg-gray-200 transition-colors"
                  >
                    Close
                  </button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Indexing Audit Report Modal */}
        <AnimatePresence>
          {selectedAuditUnit && (
            <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
              <motion.div 
                initial={{ opacity: 0, scale: 0.95, y: 15 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 15 }}
                className="bg-white rounded-[2.5rem] shadow-2xl w-full max-w-5xl h-[85vh] flex flex-col overflow-hidden border-2 border-oca-blue"
              >
                {/* Modal Header */}
                <div className="p-8 border-b-2 border-gray-100 flex items-center justify-between bg-white text-oca-blue">
                  <div className="flex items-start gap-4">
                    <div className="w-12 h-12 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shadow-md">
                      <ClipboardList size={24} />
                    </div>
                    <div>
                      <div className="flex items-center gap-3">
                        <h3 className="text-2xl font-black uppercase tracking-tight">Indexing Audit Report</h3>
                        <StatusBadge status={selectedAuditUnit.status} />
                      </div>
                      <p className="text-oca-verdigris text-xs font-black uppercase tracking-widest mt-1">
                        <span className="font-mono bg-gray-50 px-2 py-0.5 rounded border text-gray-700">{selectedAuditUnit.unitCode}</span>
                        <span className="mx-2 text-gray-300">|</span>
                        <span>{selectedAuditUnit.fullname} (ID: {selectedAuditUnit.courseId})</span>
                      </p>
                    </div>
                  </div>
                  <button 
                    onClick={() => { setSelectedAuditUnit(null); setAuditSearchQuery(""); }}
                    className="p-2.5 hover:bg-oca-blue-tint rounded-xl transition-colors border-2 border-transparent hover:border-oca-blue text-oca-blue"
                  >
                    <X size={22} />
                  </button>
                </div>

                {/* Performance & Content Core Statistics Cards */}
                <div className="px-8 pt-6 pb-2 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-4 bg-gray-50/50 border-b border-gray-100">
                  <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm text-center">
                    <div className="text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">Sections</div>
                    <div className="text-xl font-bold text-gray-700">{selectedAuditUnit.stats?.sectionsCount ?? "N/A"}</div>
                  </div>
                  <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm text-center">
                    <div className="text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">Total Mods</div>
                    <div className="text-xl font-bold text-gray-700">{selectedAuditUnit.stats?.modulesCount ?? "N/A"}</div>
                  </div>
                  <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm text-center">
                    <div className="text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">Assignments</div>
                    <div className="text-xl font-bold text-oca-blue font-mono">{selectedAuditUnit.stats?.assignmentsCount ?? "N/A"}</div>
                  </div>
                  <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm text-center">
                    <div className="text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">Pages</div>
                    <div className="text-xl font-bold text-teal-600 font-mono">{selectedAuditUnit.stats?.pagesCount ?? "N/A"}</div>
                  </div>
                  <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm text-center">
                    <div className="text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">Books</div>
                    <div className="text-xl font-bold text-amber-600 font-mono">{selectedAuditUnit.stats?.booksCount ?? "N/A"}</div>
                  </div>
                  <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm text-center">
                    <div className="text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">SCORMs</div>
                    <div className="text-xl font-bold text-pink-600 font-mono">{selectedAuditUnit.stats?.scormsCount ?? "N/A"}</div>
                  </div>
                  <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm text-center col-span-2 sm:col-span-1">
                    <div className="text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">Labels</div>
                    <div className="text-xl font-bold text-purple-600 font-mono">{selectedAuditUnit.stats?.labelsCount ?? "N/A"}</div>
                  </div>
                </div>

                {/* Tabs & Search controls */}
                <div className="px-8 py-4 border-b border-gray-100 bg-white flex flex-col sm:flex-row items-center justify-between gap-4">
                  <div className="flex bg-gray-100 p-1 rounded-xl w-full sm:w-auto">
                    <button 
                      onClick={() => setActiveAuditTab("checklist")}
                      className={`flex-1 sm:flex-none px-5 py-2 text-xs font-black uppercase tracking-wider rounded-lg transition-all flex items-center justify-center gap-2 ${activeAuditTab === "checklist" ? "bg-white text-indigo-600 shadow-sm border border-gray-200" : "text-gray-500 hover:text-gray-700 hover:bg-gray-50"}`}
                    >
                      <CheckCircle size={14} />
                      Content Checklist
                    </button>
                    <button 
                      onClick={() => setActiveAuditTab("logs")}
                      className={`flex-1 sm:flex-none px-5 py-2 text-xs font-black uppercase tracking-wider rounded-lg transition-all flex items-center justify-center gap-2 ${activeAuditTab === "logs" ? "bg-white text-indigo-600 shadow-sm border border-gray-200" : "text-gray-500 hover:text-gray-700 hover:bg-gray-50"}`}
                    >
                      <Activity size={14} />
                      Trace Logging Console
                    </button>
                  </div>

                  {activeAuditTab === "checklist" && (
                    <div className="relative w-full sm:w-72">
                      <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
                      <input 
                        type="text" 
                        value={auditSearchQuery}
                        onChange={(e) => setAuditSearchQuery(e.target.value)}
                        placeholder="Search modules..."
                        className="w-full pl-10 pr-4 py-2.5 bg-gray-50 hover:bg-gray-100/70 border border-gray-200 focus:border-oca-blue focus:bg-white rounded-xl text-xs font-semibold outline-none transition-all text-gray-700"
                      />
                    </div>
                  )}
                </div>

                {/* Tab Material Window */}
                <div className="flex-1 overflow-y-auto p-8 bg-gray-50/50">
                  {selectedAuditUnit.status === "error" && selectedAuditUnit.errorDetail && (
                    <div className="mb-6 p-4 bg-red-50 border-2 border-red-100 rounded-2xl flex items-start gap-3 text-red-700">
                      <AlertTriangle size={20} className="shrink-0 mt-0.5 text-red-500" />
                      <div>
                        <h4 className="text-sm font-black uppercase tracking-wider">Fatal Indexing Error Encountered</h4>
                        <p className="text-xs mt-1 font-mono leading-relaxed">{selectedAuditUnit.errorDetail}</p>
                      </div>
                    </div>
                  )}

                  {activeAuditTab === "checklist" ? (
                    <div className="space-y-3">
                      {!selectedAuditUnit.modulesLog || selectedAuditUnit.modulesLog.length === 0 ? (
                        <div className="text-center py-16 bg-white rounded-3xl border border-gray-200/60 p-6">
                          <BookOpen size={40} className="mx-auto text-gray-300 mb-2.5" />
                          <h4 className="text-sm font-black uppercase tracking-wide text-gray-400">No Checklist Metadata Available</h4>
                          <p className="text-xs text-gray-400 mt-2 max-w-md mx-auto leading-relaxed">
                            This unit was either catalogued in an older version, or the index process crashed before completing metadata check-ins. Re-run indexing to view individual elements.
                          </p>
                        </div>
                      ) : (
                        (() => {
                          const filtered = selectedAuditUnit.modulesLog.filter(m => 
                            m.name.toLowerCase().includes(auditSearchQuery.toLowerCase()) ||
                            m.type.toLowerCase().includes(auditSearchQuery.toLowerCase()) ||
                            m.details.toLowerCase().includes(auditSearchQuery.toLowerCase())
                          );

                          if (filtered.length === 0) {
                            return (
                              <div className="text-center py-12 text-xs text-gray-400 font-bold">
                                No modules matched your search filter "{auditSearchQuery}".
                              </div>
                            );
                          }

                          return filtered.map((moduleItem, i) => (
                            <div key={i} className="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-start justify-between gap-4 hover:translate-x-1 transition-all">
                              <div className="flex items-start gap-4">
                                <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                                  moduleItem.status === "success" ? "bg-emerald-50 text-emerald-600 border border-emerald-100" :
                                  moduleItem.status === "warning" ? "bg-amber-50 text-amber-600 border border-amber-100" :
                                  "bg-red-50 text-red-600 border border-red-100"
                                }`}>
                                  {moduleItem.status === "success" ? <CheckCircle size={16} /> :
                                   moduleItem.status === "warning" ? <AlertTriangle size={16} /> :
                                   <AlertCircle size={16} />}
                                </div>
                                <div className="text-left">
                                  <div className="flex items-center gap-2.5 flex-wrap">
                                    <h4 className="text-sm font-bold text-gray-800 leading-tight">{moduleItem.name}</h4>
                                    <span className="px-2 py-0.5 bg-gray-100 border border-gray-200 text-[9px] font-black uppercase tracking-widest text-gray-500 rounded-md font-mono shrink-0">
                                      {moduleItem.type}
                                    </span>
                                  </div>
                                  <p className="text-xs text-gray-500 mt-1 leading-relaxed">{moduleItem.details}</p>
                                </div>
                              </div>
                              <div className="text-right shrink-0">
                                <div className="text-xs font-black text-indigo-600 font-mono tracking-tight">
                                  {moduleItem.chunksCount} {moduleItem.chunksCount === 1 ? "chunk" : "chunks"}
                                </div>
                                <div className="text-[10px] text-gray-400 mt-1 font-bold">Generated</div>
                              </div>
                            </div>
                          ));
                        })()
                      )}
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {!selectedAuditUnit.logs || selectedAuditUnit.logs.length === 0 ? (
                        <div className="text-center py-16 bg-white rounded-3xl border border-gray-200/60 p-6">
                          <Activity size={40} className="mx-auto text-gray-300 mb-2.5" />
                          <h4 className="text-sm font-black uppercase tracking-wide text-gray-400">No Trace Logs Available</h4>
                          <p className="text-xs text-gray-400 mt-2 max-w-md mx-auto leading-relaxed">
                            This unit has no system logging traces saved. Re-run indexing to generate detailed diagnostics logs.
                          </p>
                        </div>
                      ) : (
                        <div className="bg-slate-900 text-slate-100 p-6 rounded-2xl border-2 border-slate-800 shadow-inner font-mono text-xs overflow-x-auto select-text">
                          <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-800">
                            <span className="text-[10px] font-black uppercase tracking-widest text-slate-400 flex items-center gap-1.5">
                              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>
                              System Diagnostics Trace Console
                            </span>
                            <button 
                              onClick={() => {
                                const output = selectedAuditUnit.logs?.map(l => `[${l.timestamp}] [${l.level.toUpperCase()}] ${l.message}`).join("\n") || "";
                                navigator.clipboard.writeText(output);
                                showNotification("Trace logs copied to clipboard!", "success");
                              }}
                              className="px-2.5 py-1 bg-slate-800 border border-slate-700 text-slate-300 hover:text-white rounded-md text-[10px] font-black uppercase tracking-wider transition-colors hover:bg-slate-700"
                            >
                              Copy Trace
                            </button>
                          </div>
                          <div className="max-h-[35vh] overflow-y-auto space-y-2 pr-2 text-left">
                            {selectedAuditUnit.logs.map((logItem, logIndex) => (
                              <div key={logIndex} className="flex gap-4 items-start py-0.5 hover:bg-slate-800/40 rounded transition-colors px-1">
                                <span className="text-slate-500 select-none text-[10px] font-mono whitespace-nowrap mt-0.5">
                                  {new Date(logItem.timestamp).toLocaleTimeString()}
                                </span>
                                <span className={`font-black select-none text-[10px] uppercase w-16 text-center rounded text-white shrink-0 py-0.5 ${
                                  logItem.level === "error" ? "bg-red-500/80" :
                                  logItem.level === "warning" ? "bg-amber-500/80 text-slate-950" :
                                  "bg-slate-700/80 text-slate-300"
                                }`}>
                                  {logItem.level}
                                </span>
                                <span className={`leading-relaxed break-all ${
                                  logItem.level === "error" ? "text-red-400 font-bold" :
                                  logItem.level === "warning" ? "text-amber-400" :
                                  "text-slate-300"
                                }`}>
                                  {logItem.message}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Modal Footer */}
                <div className="p-6 border-t border-gray-100 bg-white flex justify-between items-center bg-gray-50/50">
                  <div className="text-[10px] font-bold text-gray-400 flex items-center gap-2 text-left">
                    <CheckCircle size={12} className="text-gray-400" />
                    <span>Double-check that all Assignments, Books, Pages and Labels are processed cleanly.</span>
                  </div>
                  <button 
                    onClick={() => { setSelectedAuditUnit(null); setAuditSearchQuery(""); }}
                    className="px-6 py-2 bg-gray-100 text-gray-600 rounded-xl font-bold hover:bg-gray-200 transition-colors"
                  >
                    Close Report
                  </button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Document AI Layout Parser & Contextual Chunking Configuration */}
        <div className="mt-12 bg-white rounded-[2.5rem] shadow-sm border-2 border-indigo-200 p-8">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8 pb-6 border-b border-gray-100">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shadow-lg border-2 border-white/20">
                <Sparkles size={24} />
              </div>
              <div>
                <div className="flex items-center gap-3">
                  <h2 className="text-2xl font-black uppercase tracking-tight text-gray-900">Document AI Layout Parser</h2>
                  <span className={cn(
                    "px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider border",
                    docAiStatus?.configured && docAiStatus?.enableDocumentAi !== false
                      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                      : "bg-indigo-50 text-indigo-700 border-indigo-200"
                  )}>
                    {docAiStatus?.configured && docAiStatus?.enableDocumentAi !== false
                      ? "Google Cloud Processor Connected"
                      : "Gemini Layout Parser Active"}
                  </span>
                </div>
                <p className="text-sm text-gray-500 font-medium mt-1">
                  High-fidelity document layout parsing, markdown table preservation, and contextual ancestor heading chunking for RAG embeddings.
                </p>
              </div>
            </div>
            <button
              onClick={fetchDocAiStatus}
              className="p-2.5 bg-gray-50 hover:bg-gray-100 text-gray-600 rounded-xl transition-colors border border-gray-200 self-start md:self-auto"
              title="Refresh status"
            >
              <RefreshCw size={16} />
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
            {/* Configuration Settings */}
            <div className="lg:col-span-5 space-y-5 bg-gray-50/70 p-6 rounded-2xl border border-gray-200">
              <div className="flex items-center gap-2 text-xs font-black uppercase tracking-widest text-gray-500">
                <Sliders size={14} className="text-indigo-600" />
                <span>Processor Settings</span>
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5 ml-1">
                  Document AI Processor ID
                </label>
                <input
                  type="text"
                  placeholder="e.g., 7a8b9c1d2e3f4g5h or full processor path"
                  value={docAiProcessorInput}
                  onChange={(e) => setDocAiProcessorInput(e.target.value)}
                  className="w-full px-4 py-3 bg-white border border-gray-200 rounded-xl text-sm font-mono text-gray-800 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all"
                />
                <p className="text-[10px] text-gray-400 mt-1 ml-1">
                  Obtained from Google Cloud Console &gt; Document AI &gt; Processors (Layout Parser).
                </p>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5 ml-1">
                    Location Region
                  </label>
                  <select
                    value={docAiLocationInput}
                    onChange={(e) => setDocAiLocationInput(e.target.value)}
                    className="w-full px-4 py-3 bg-white border border-gray-200 rounded-xl text-sm font-bold text-gray-800 focus:ring-2 focus:ring-indigo-500 outline-none transition-all"
                  >
                    <option value="us">United States (us)</option>
                    <option value="eu">European Union (eu)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5 ml-1">
                    Project ID
                  </label>
                  <input
                    type="text"
                    placeholder="e.g., gen-lang-client-0701859835"
                    value={docAiProjectIdInput}
                    onChange={(e) => setDocAiProjectIdInput(e.target.value)}
                    className="w-full px-4 py-3 bg-white border border-gray-200 rounded-xl text-sm font-mono text-gray-800 focus:ring-2 focus:ring-indigo-500 outline-none transition-all"
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-gray-200">
                <label className="flex items-center justify-between cursor-pointer py-1">
                  <div>
                    <span className="text-xs font-bold text-gray-800 block">Enable Document AI Processor</span>
                    <span className="text-[10px] text-gray-500">
                      When enabled and configured, routes PDFs directly to the Layout Parser API.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={docAiEnabledInput}
                    onChange={(e) => setDocAiEnabledInput(e.target.checked)}
                    className="w-5 h-5 accent-indigo-600 rounded cursor-pointer"
                  />
                </label>
              </div>

              <button
                onClick={handleSaveDocAiConfig}
                disabled={isSavingDocAi}
                className="w-full py-3.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-xl font-black uppercase tracking-wider text-xs shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                {isSavingDocAi ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle size={16} />}
                Save Document AI Configuration
              </button>

              <div className="bg-indigo-50/70 p-3.5 rounded-xl border border-indigo-100 text-[11px] text-indigo-900 leading-relaxed">
                <strong>Seamless Resilience:</strong> If the Cloud Document AI Processor is not configured or encounters a quota event, ingestion automatically falls back to Gemini Layout Parsing with identical semantic markdown structure and breadcrumb preservation.
              </div>
            </div>

            {/* Live Contextual Chunking Sandbox */}
            <div className="lg:col-span-7 space-y-4 flex flex-col">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-xs font-black uppercase tracking-widest text-gray-500">
                  <Layers size={14} className="text-indigo-600" />
                  <span>Layout Parser & Contextual Chunking Sandbox</span>
                </div>
                <button
                  onClick={handleRunDocAiTest}
                  disabled={isTestingDocAi}
                  className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black uppercase tracking-wider transition-all flex items-center gap-2 shadow-sm cursor-pointer disabled:opacity-50"
                >
                  {isTestingDocAi ? <Loader2 size={14} className="animate-spin" /> : <Cpu size={14} />}
                  Run Chunker Test
                </button>
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">
                  Sample Markdown / Document Hierarchy Input
                </label>
                <textarea
                  value={testSampleInput}
                  onChange={(e) => setTestSampleInput(e.target.value)}
                  rows={6}
                  className="w-full p-3.5 bg-slate-950 text-emerald-400 font-mono text-xs rounded-xl border border-slate-800 focus:ring-2 focus:ring-indigo-500 outline-none leading-relaxed"
                  placeholder="Paste document text or markdown structure to test contextual chunking..."
                />
              </div>

              {/* Test Output Results */}
              {docAiTestResult && (
                <div className="bg-slate-50 rounded-2xl p-4 border border-slate-200 space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-200 pb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-black uppercase tracking-wider text-slate-500">Result Engine:</span>
                      <span className="px-2 py-0.5 bg-indigo-100 text-indigo-800 rounded font-mono text-[10px] font-bold">
                        {docAiTestResult.parserUsed}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-black uppercase tracking-wider text-slate-500">Chunks Created:</span>
                      <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded font-mono text-[10px] font-black">
                        {docAiTestResult.chunks?.length || 0}
                      </span>
                    </div>
                  </div>

                  <div className="max-h-[220px] overflow-y-auto space-y-2.5 pr-1">
                    {docAiTestResult.chunks?.map((chunk: any, idx: number) => (
                      <div key={idx} className="p-3 bg-white rounded-xl border border-slate-200 shadow-2xs text-left">
                        <div className="flex items-center justify-between mb-1.5">
                          <span className="text-[10px] font-mono font-black text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded">
                            Chunk #{idx + 1} {chunk.heading ? `• ${chunk.heading}` : ""}
                          </span>
                          <span className="text-[9px] text-gray-400 font-mono">
                            {(chunk.text || chunk).length} chars
                          </span>
                        </div>
                        <pre className="text-[11px] font-mono text-slate-700 whitespace-pre-wrap leading-relaxed bg-slate-50/70 p-2 rounded-lg border border-slate-100">
                          {chunk.text || chunk}
                        </pre>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Global Settings Section */}
        <div className="mt-12 bg-white rounded-[2.5rem] shadow-sm border-2 border-oca-blue p-8">
          <div className="flex items-center gap-4 mb-8">
            <div className="w-12 h-12 rounded-2xl bg-oca-verdigris text-white flex items-center justify-center shadow-lg border-2 border-white/20">
              <AlertCircle size={24} />
            </div>
            <div>
              <h2 className="text-2xl font-black uppercase tracking-tight">Global Usage Control</h2>
              <p className="text-sm text-gray-500 font-medium">Monitor and restrict the total daily message volume for Lumen.</p>
            </div>
          </div>
          
          <div className="grid grid-cols-1 md:grid-cols-2 gap-12 items-center">
            <div className="space-y-6">
              <div className="bg-gray-50 rounded-2xl p-6 border-2 border-gray-100">
                <div className="flex justify-between items-center mb-4">
                  <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Current Daily Usage</span>
                  <span className="text-xs font-black bg-white px-2 py-1 rounded-lg border border-gray-100">
                    {new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}
                  </span>
                </div>
                <div className="flex items-end gap-3">
                  <span className="text-5xl font-black text-oca-blue tracking-tighter">{dailyUsageCount}</span>
                  <span className="text-lg font-bold text-gray-300 mb-1">/ {globalRateLimit} messages</span>
                </div>
                <div className="mt-6 h-3 bg-white rounded-full overflow-hidden border border-gray-100">
                  <motion.div 
                    initial={{ width: 0 }}
                    animate={{ width: `${Math.min(100, (dailyUsageCount / globalRateLimit) * 100)}%` }}
                    className={cn("h-full transition-all rounded-full", 
                      (dailyUsageCount / globalRateLimit) > 0.9 ? "bg-red-500" : 
                      (dailyUsageCount / globalRateLimit) > 0.7 ? "bg-amber-500" : "bg-oca-verdigris")}
                  />
                </div>
                <div className="mt-2 flex justify-between text-[9px] font-black uppercase tracking-widest">
                  <span className="text-gray-400">0</span>
                  <span className={cn((dailyUsageCount / globalRateLimit) > 0.9 ? "text-red-500" : "text-gray-400")}>{globalRateLimit} (Limit)</span>
                </div>
              </div>
            </div>

            <div className="space-y-6">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-3 ml-1">Daily Cap (Messages)</label>
                <div className="flex items-center gap-4">
                  <div className="flex-1 relative">
                    <input 
                      type="number" 
                      value={globalRateLimit}
                      onChange={(e) => setGlobalRateLimit(parseInt(e.target.value) || 0)}
                      className="w-full px-6 py-4 bg-gray-50 border-2 border-gray-100 rounded-2xl focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all font-black text-xl text-oca-blue"
                    />
                    <div className="absolute right-4 top-1/2 -translate-y-1/2 text-[10px] font-black uppercase tracking-widest text-gray-300">msgs/day</div>
                  </div>
                  <div className="flex flex-col gap-1">
                    <button 
                      onClick={() => handleUpdateRateLimit(globalRateLimit + 10)}
                      className="p-2 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors shadow-sm"
                    >
                      <Plus size={14} />
                    </button>
                    <button 
                      onClick={() => handleUpdateRateLimit(Math.max(10, globalRateLimit - 10))}
                      className="p-2 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors shadow-sm"
                    >
                      <X size={14} className="rotate-45" />
                    </button>
                  </div>
                </div>
              </div>
              <button 
                onClick={() => handleUpdateRateLimit(globalRateLimit)}
                disabled={isUpdatingLimit}
                className="w-full py-5 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest hover:bg-oca-verdigris disabled:opacity-50 transition-all shadow-lg active:scale-95 border-2 border-oca-blue-tint flex items-center justify-center gap-3"
              >
                {isUpdatingLimit ? <Loader2 size={24} className="animate-spin" /> : <RefreshCw size={24} />}
                Update Global Limit
              </button>
              <p className="text-[10px] text-gray-400 font-medium text-center">
                This limit applies globally to all users. It resets automatically every day at midnight.
              </p>
            </div>
          </div>
        </div>

        {/* Google Analytics 4 & Tag Manager Section */}
        <div className="mt-12 bg-white rounded-[2.5rem] shadow-sm border-2 border-oca-blue p-8">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8 pb-6 border-b border-gray-100">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-oca-blue text-white flex items-center justify-center shadow-lg border-2 border-white/20">
                <BarChart3 size={24} />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-3">
                  <h2 className="text-2xl font-black uppercase tracking-tight">Google Analytics &amp; Tag Manager</h2>
                  <span
                    className={cn(
                      "px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider border",
                      !analyticsEnabledInput
                        ? "bg-amber-50 text-amber-700 border-amber-200"
                        : gaMeasurementIdInput.trim() || gtmContainerIdInput.trim()
                          ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                          : "bg-gray-100 text-gray-500 border-gray-200"
                    )}
                  >
                    {!analyticsEnabledInput
                      ? "Tracking Paused"
                      : gaMeasurementIdInput.trim() && gtmContainerIdInput.trim()
                        ? "GA4 + GTM Connected"
                        : gtmContainerIdInput.trim()
                          ? "GTM Connected"
                          : gaMeasurementIdInput.trim()
                            ? "GA4 Connected"
                            : "Not Configured"}
                  </span>
                </div>
                <p className="text-sm text-gray-500 font-medium mt-1">
                  Connect your Google Tag Manager container and/or Google Analytics 4 property to measure engagement across Lumen.
                </p>
              </div>
            </div>
            <button
              onClick={fetchAnalyticsConfig}
              className="p-2.5 bg-gray-50 hover:bg-gray-100 text-gray-600 rounded-xl transition-colors border border-gray-200 self-start md:self-auto cursor-pointer"
              title="Refresh analytics settings"
            >
              <RefreshCw size={16} />
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
            <div className="lg:col-span-7 space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5 ml-1">
                    Google Tag Manager Container ID
                  </label>
                  <input
                    type="text"
                    placeholder="GTM-XXXXXXX"
                    value={gtmContainerIdInput}
                    onChange={(e) => setGtmContainerIdInput(e.target.value)}
                    className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl text-sm font-mono text-oca-blue focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all uppercase"
                  />
                  {gtmContainerIdInput.trim() && !isValidGtmId(gtmContainerIdInput) && (
                    <p className="text-[10px] text-red-500 font-bold mt-1 ml-1">
                      Must match GTM-XXXXXXX
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5 ml-1">
                    GA4 Measurement ID (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="G-XXXXXXXXXX"
                    value={gaMeasurementIdInput}
                    onChange={(e) => setGaMeasurementIdInput(e.target.value)}
                    className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl text-sm font-mono text-oca-blue focus:ring-2 focus:ring-oca-blue focus:border-oca-blue outline-none transition-all uppercase"
                  />
                  {gaMeasurementIdInput.trim() && !isValidGaId(gaMeasurementIdInput) && (
                    <p className="text-[10px] text-red-500 font-bold mt-1 ml-1">
                      Must match G-XXXXXXXXXX
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                <label className="flex items-start justify-between gap-3 cursor-pointer p-4 bg-gray-50 rounded-2xl border border-gray-100">
                  <div>
                    <span className="text-xs font-bold text-gray-800 block">Enable Analytics Tracking</span>
                    <span className="text-[10px] text-gray-500">
                      Load GTM/GA4 scripts and record anonymous usage events.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={analyticsEnabledInput}
                    onChange={(e) => setAnalyticsEnabledInput(e.target.checked)}
                    className="w-5 h-5 mt-0.5 accent-oca-blue rounded cursor-pointer"
                  />
                </label>

                <label className="flex items-start justify-between gap-3 cursor-pointer p-4 bg-gray-50 rounded-2xl border border-gray-100">
                  <div>
                    <span className="text-xs font-bold text-gray-800 block">Track Embedded Widgets &amp; LTI</span>
                    <span className="text-[10px] text-gray-500">
                      Include Moodle iframe views (/widget, /activity, /lti).
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={analyticsTrackWidgetsInput}
                    onChange={(e) => setAnalyticsTrackWidgetsInput(e.target.checked)}
                    className="w-5 h-5 mt-0.5 accent-oca-blue rounded cursor-pointer"
                  />
                </label>
              </div>

              <div className="flex flex-wrap gap-3 pt-1">
                <button
                  onClick={handleSaveAnalyticsConfig}
                  disabled={isSavingAnalytics}
                  className="flex-1 min-w-[220px] py-4 px-6 bg-oca-blue text-white rounded-2xl font-black uppercase tracking-widest text-xs hover:bg-oca-verdigris disabled:opacity-50 transition-all shadow-lg active:scale-95 border-2 border-oca-blue-tint flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isSavingAnalytics ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle size={16} />}
                  Save Analytics Configuration
                </button>
                <button
                  onClick={handleSendTestAnalyticsEvent}
                  type="button"
                  className="py-4 px-5 bg-white hover:bg-oca-blue-tint text-oca-blue border-2 border-oca-blue rounded-2xl font-black uppercase tracking-widest text-xs transition-all active:scale-95 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Send size={15} />
                  Send Test Event
                </button>
              </div>
            </div>

            <div className="lg:col-span-5 space-y-4">
              <div className="bg-gray-50 rounded-2xl p-5 border border-gray-200 space-y-3">
                <h4 className="text-[10px] font-black uppercase tracking-widest text-gray-500">
                  Events Sent Automatically (Privacy-Safe, No PII)
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono text-gray-700">
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">page_view / lumen_page_view</div>
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">lumen_widget_open</div>
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">lumen_chat_message_sent</div>
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">lumen_feedback_submitted</div>
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">lumen_audio_tool_open</div>
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">lumen_audio_generated</div>
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">lumen_study_schedule_generated</div>
                  <div className="bg-white px-3 py-1.5 rounded-lg border border-gray-100">lumen_login</div>
                </div>
                <p className="text-[11px] text-gray-500 leading-relaxed pt-1">
                  User emails, IDs, and prompt contents are never forwarded to Google Analytics or Tag Manager.
                </p>
              </div>

              <div className="flex items-start gap-3 p-4 bg-amber-50 rounded-2xl border border-amber-100 text-xs text-amber-900 leading-relaxed">
                <AlertCircle size={18} className="text-amber-600 mt-0.5 flex-shrink-0" />
                <div>
                  <strong>Using GTM with GA4:</strong> If your GA4 Google Tag is already deployed inside your Tag Manager container, enter only your <code>GTM-XXXXXXX</code> ID and leave the standalone GA4 Measurement ID blank to avoid double-counting page views. In GTM, trigger SPA route changes on custom event <code>lumen_page_view</code>.
                  {analyticsSource && analyticsSource !== "unconfigured" && (
                    <span className="block mt-1 text-[10px] uppercase tracking-wider text-amber-700 font-bold">
                      Active source: {analyticsSource.replace("_", " ")}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Embed Section */}
        <div className="mt-12 bg-white rounded-2xl shadow-sm border border-gray-200 p-8">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6 pb-4 border-b border-gray-150">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-indigo-50 flex items-center justify-center text-indigo-600">
                <Code size={20} />
              </div>
              <div>
                <h2 className="text-xl font-bold">Embed Lumen Widgets</h2>
                <p className="text-sm text-gray-500">Copy code to embed Lumen features onto course context pages.</p>
              </div>
            </div>
            
            <div className="flex bg-gray-100 p-1 rounded-xl">
              <button
                onClick={() => setEmbedTab("chat")}
                className={`px-4 py-2 text-xs font-black uppercase tracking-wider rounded-lg transition-all cursor-pointer ${
                  embedTab === "chat"
                    ? "bg-white text-oca-blue shadow-sm"
                    : "text-gray-400 hover:text-gray-600"
                }`}
              >
                Chat Widget
              </button>
              <button
                onClick={() => setEmbedTab("planner")}
                className={`px-4 py-2 text-xs font-black uppercase tracking-wider rounded-lg transition-all cursor-pointer ${
                  embedTab === "planner"
                    ? "bg-white text-oca-blue shadow-sm"
                    : "text-gray-400 hover:text-gray-600"
                }`}
              >
                Study Planner Form
              </button>
            </div>
          </div>

          {/* Feature Toggles for Chat Widget */}
          {embedTab === "chat" && (
            <div className="mb-6 p-5 bg-slate-50 border border-slate-150 rounded-xl flex flex-col sm:flex-row sm:items-center gap-6 justify-start text-left">
              <div className="text-xs space-y-1">
                <h4 className="font-bold text-gray-700 uppercase tracking-wide">Configure Embedded Features</h4>
                <p className="text-gray-500">Enable or disable features inside the generated embed widget code.</p>
              </div>
              
              <div className="flex flex-wrap gap-6">
                <label className="flex items-center gap-3 cursor-pointer select-none group">
                  <div className="relative">
                    <input 
                      type="checkbox" 
                      checked={enableEmbedMediaFeedback} 
                      onChange={(e) => setEnableEmbedMediaFeedback(e.target.checked)}
                      className="sr-only"
                    />
                    <div className={cn(
                      "w-10 h-6 rounded-full transition-colors",
                      enableEmbedMediaFeedback ? "bg-oca-blue" : "bg-gray-200"
                    )} />
                    <div className={cn(
                      "absolute top-1 left-1 bg-white w-4 h-4 rounded-full transition-transform shadow-sm",
                      enableEmbedMediaFeedback && "translate-x-4"
                    )} />
                  </div>
                  <span className="text-xs font-bold text-gray-650 group-hover:text-gray-900 transition-colors">Media Feedback</span>
                </label>

                <label className="flex items-center gap-3 cursor-pointer select-none group">
                  <div className="relative">
                    <input 
                      type="checkbox" 
                      checked={enableEmbedPersona} 
                      onChange={(e) => setEnableEmbedPersona(e.target.checked)}
                      className="sr-only"
                    />
                    <div className={cn(
                      "w-10 h-6 rounded-full transition-colors",
                      enableEmbedPersona ? "bg-oca-blue" : "bg-gray-200"
                    )} />
                    <div className={cn(
                      "absolute top-1 left-1 bg-white w-4 h-4 rounded-full transition-transform shadow-sm",
                      enableEmbedPersona && "translate-x-4"
                    )} />
                  </div>
                  <span className="text-xs font-bold text-gray-650 group-hover:text-gray-900 transition-colors">Persona Feature</span>
                </label>
              </div>
            </div>
          )}
          
          <div className="relative group">
            {embedTab === "chat" ? (
              <>
                <pre className="bg-gray-900 text-gray-300 p-6 rounded-xl text-xs overflow-x-auto font-mono leading-relaxed">
{`<!-- Lumen Chat Widget Embed -->
<script>
  (function() {
    const APP_URL = "${window.location.origin}";
    const iframe = document.createElement('iframe');
    iframe.src = \`\${APP_URL}/widget${embedQuery}\`;
    
    // Anti-stretching styles: No transition initially to prevent "stretching up" animation
    const initialStyles = "display:block !important;position:fixed !important;bottom:20px !important;right:20px !important;left:auto !important;width:60px !important;height:60px !important;min-width:60px !important;max-width:60px !important;min-height:60px !important;max-height:60px !important;border:none !important;z-index:2147483647 !important;border-radius:50% !important;box-shadow:0 4px 12px rgba(0,0,0,0.15) !important;overflow:hidden !important;background:transparent !important;margin:0 !important;padding:0 !important;transition:none !important;";
    iframe.style.cssText = initialStyles;
    iframe.allow = "camera; microphone";
    
    document.documentElement.appendChild(iframe);

    window.addEventListener('message', function(event) {
      if (event.data && event.data.type === 'LUMEN_WIDGET_STATE') {
        // Enable transition only after initial load to avoid stretching animation
        iframe.style.setProperty('transition', 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
        
        if (event.data.isOpen) {
          iframe.style.setProperty('width', '400px', 'important');
          iframe.style.setProperty('height', '520px', 'important');
          iframe.style.setProperty('min-width', '360px', 'important');
          iframe.style.setProperty('max-width', '400px', 'important');
          iframe.style.setProperty('min-height', '400px', 'important');
          iframe.style.setProperty('max-height', 'calc(100vh - 40px)', 'important');
          iframe.style.setProperty('border-radius', '20px', 'important');
        } else {
          iframe.style.setProperty('width', '60px', 'important');
          iframe.style.setProperty('height', '60px', 'important');
          iframe.style.setProperty('min-width', '60px', 'important');
          iframe.style.setProperty('max-width', '60px', 'important');
          iframe.style.setProperty('min-height', '60px', 'important');
          iframe.style.setProperty('max-height', '60px', 'important');
          iframe.style.setProperty('border-radius', '50%', 'important');
        }
      }
    });
  })();
</script>`}
                </pre>
                <button 
                  onClick={() => {
                    const code = `<!-- Lumen Chat Widget Embed -->
<script>
  (function() {
    const APP_URL = "${window.location.origin}";
    const iframe = document.createElement('iframe');
    iframe.src = \`\${APP_URL}/widget${embedQuery}\`;
    
    const initialStyles = "display:block !important;position:fixed !important;bottom:20px !important;right:20px !important;left:auto !important;width:60px !important;height:60px !important;min-width:60px !important;max-width:60px !important;min-height:60px !important;max-height:60px !important;border:none !important;z-index:2147483647 !important;border-radius:50% !important;box-shadow:0 4px 12px rgba(0,0,0,0.15) !important;transition:none !important;overflow:hidden !important;background:transparent !important;margin:0 !important;padding:0 !important;";
    iframe.style.cssText = initialStyles;
    iframe.allow = "camera; microphone";
    
    document.documentElement.appendChild(iframe);

    window.addEventListener('message', function(event) {
      if (event.data && event.data.type === 'LUMEN_WIDGET_STATE') {
        iframe.style.setProperty('transition', 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)', 'important');
        
        if (event.data.isOpen) {
          iframe.style.setProperty('width', '400px', 'important');
          iframe.style.setProperty('height', '520px', 'important');
          iframe.style.setProperty('min-width', '360px', 'important');
          iframe.style.setProperty('max-width', '400px', 'important');
          iframe.style.setProperty('min-height', '400px', 'important');
          iframe.style.setProperty('max-height', 'calc(100vh - 40px)', 'important');
          iframe.style.setProperty('border-radius', '20px', 'important');
        } else {
          iframe.style.setProperty('width', '60px', 'important');
          iframe.style.setProperty('height', '60px', 'important');
          iframe.style.setProperty('min-width', '60px', 'important');
          iframe.style.setProperty('max-width', '60px', 'important');
          iframe.style.setProperty('min-height', '60px', 'important');
          iframe.style.setProperty('max-height', '60px', 'important');
          iframe.style.setProperty('border-radius', '50%', 'important');
        }
      }
    });
  })();
</script>`;
                    navigator.clipboard.writeText(code);
                    showNotification("Chat widget embed code copied to clipboard!", "success");
                  }}
                  className="absolute top-4 right-4 p-2 bg-white/10 hover:bg-white/20 text-white rounded-lg transition-colors cursor-pointer"
                >
                  <Copy size={16} />
                </button>
              </>
            ) : (
              <>
                <pre className="bg-gray-900 text-gray-300 p-6 rounded-xl text-xs overflow-x-auto font-mono leading-relaxed">
{`<!-- Lumen Course Study Planner Form Embed -->
<iframe 
  src="${window.location.origin}/widget/planner" 
  width="100%" 
  height="750" 
  style="border:none; border-radius: 20px; box-shadow: 0 4px 20px rgba(6,6,69,0.15); width: 100%; overflow: hidden; background: #ffffff;" 
  allow="camera; microphone"
></iframe>`}
                </pre>
                <button 
                  onClick={() => {
                    const code = `<!-- Lumen Course Study Planner Form Embed -->
<iframe 
  src="${window.location.origin}/widget/planner" 
  width="100%" 
  height="750" 
  style="border:none; border-radius: 20px; box-shadow: 0 4px 20px rgba(6,6,69,0.15); width: 100%; overflow: hidden; background: #ffffff;" 
  allow="camera; microphone"
></iframe>`;
                    navigator.clipboard.writeText(code);
                    showNotification("Study Planner form embed code copied to clipboard!", "success");
                  }}
                  className="absolute top-4 right-4 p-2 bg-white/10 hover:bg-white/20 text-white rounded-lg transition-colors cursor-pointer"
                >
                  <Copy size={16} />
                </button>
              </>
            )}
          </div>
          
          <div className="mt-6 flex items-start gap-3 p-4 bg-amber-50 rounded-xl border border-amber-100">
            <AlertCircle size={18} className="text-amber-600 mt-0.5" />
            <div className="text-xs text-amber-800 leading-relaxed space-y-1">
              <p>
                <strong>Tip:</strong> You can pass a unit context to either widget by appending <code>?unit=YOUR_UNIT</code> to its URL.
              </p>
              {embedTab === "chat" ? (
                <p>
                  Example Chat context: <code>iframe.src = {'`${'}APP_URL{`}/widget${embedQuery}${embedQuery ? '&' : '?'}unit=GD101\``};</code>
                </p>
              ) : (
                <p>
                  Example Planner context: <code>iframe.src = "${window.location.origin}/widget/planner?unit=GD101"</code>
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function TablePagination({
  currentPage,
  totalItems,
  pageSize = 15,
  onPageChange,
  itemLabel = "items",
}: {
  currentPage: number;
  totalItems: number;
  pageSize?: number;
  onPageChange: (page: number) => void;
  itemLabel?: string;
}) {
  if (totalItems === 0) return null;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const start = (safePage - 1) * pageSize + 1;
  const end = Math.min(totalItems, safePage * pageSize);

  return (
    <div className="px-6 py-4 bg-gray-50/70 border-t border-gray-200 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-gray-500">
      <span className="font-medium">
        Showing <strong className="text-oca-blue">{start}&ndash;{end}</strong> of{" "}
        <strong className="text-oca-blue">{totalItems}</strong> {itemLabel}
      </span>
      {totalPages > 1 && (
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => onPageChange(Math.max(1, safePage - 1))}
            disabled={safePage <= 1}
            className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-gray-200 rounded-lg font-bold text-gray-700 hover:bg-oca-blue-tint hover:text-oca-blue hover:border-oca-blue disabled:opacity-40 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            <ChevronLeft size={14} />
            Prev
          </button>
          {Array.from({ length: totalPages }, (_, idx) => idx + 1)
            .filter(p => p === 1 || p === totalPages || Math.abs(p - safePage) <= 1)
            .reduce<(number | "ellipsis")[]>((acc, p, idx, arr) => {
              if (idx > 0 && p - arr[idx - 1] > 1) acc.push("ellipsis");
              acc.push(p);
              return acc;
            }, [])
            .map((entry, idx) =>
              entry === "ellipsis" ? (
                <span key={`ell-${idx}`} className="px-1.5 text-gray-400">
                  &hellip;
                </span>
              ) : (
                <button
                  key={entry}
                  onClick={() => onPageChange(entry)}
                  className={cn(
                    "w-8 h-8 rounded-lg font-bold transition-colors cursor-pointer",
                    entry === safePage
                      ? "bg-oca-blue text-white shadow-xs"
                      : "bg-white border border-gray-200 text-gray-600 hover:bg-oca-blue-tint hover:text-oca-blue"
                  )}
                >
                  {entry}
                </button>
              )
            )}
          <button
            onClick={() => onPageChange(Math.min(totalPages, safePage + 1))}
            disabled={safePage >= totalPages}
            className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-gray-200 rounded-lg font-bold text-gray-700 hover:bg-oca-blue-tint hover:text-oca-blue hover:border-oca-blue disabled:opacity-40 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            Next
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

function DiagnosticItem({ label, status }: { label: string, status: boolean | null }) {
  return (
    <div className="flex items-center justify-between text-sm">
      <span className="text-gray-600">{label}</span>
      {status === null ? (
        <div className="w-4 h-4 rounded-full border-2 border-gray-200 border-t-oca-blue animate-spin" />
      ) : status ? (
        <CheckCircle size={16} className="text-green-500" />
      ) : (
        <AlertCircle size={16} className="text-red-500" />
      )}
    </div>
  );
}

function StatusBadge({ status }: { status: Folder["status"] | MoodleUnit["status"] }) {
  const styles = {
    pending: "bg-gray-100 text-gray-400",
    indexing: "bg-oca-blue-tint text-oca-blue animate-pulse",
    cataloguing: "bg-oca-blue-tint text-oca-blue animate-pulse",
    completed: "bg-oca-verdigris-tint text-oca-verdigris",
    error: "bg-red-50 text-red-600",
  };
  return (
    <span className={cn("px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest border border-current", (styles as any)[status])}>
      {status}
    </span>
  );
}

function cn(...inputs: any[]) {
  return inputs.filter(Boolean).join(" ");
}
