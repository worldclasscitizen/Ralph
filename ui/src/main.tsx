import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import { RunGraph } from "./graph";
import { Inspector, type InspectorTab } from "./inspector";
import { Metrics, type ProviderRow } from "./metrics";
import { Capacity, useCapacity } from "./capacity";
import { LanguageContext, type Language, useText } from "./locale";
import { Settings, type Theme } from "./settings";
import {
  api,
  apiPath,
  formatTime,
  Icon,
  nodeTitle,
  StatusBadge,
  statusLabel,
  statusTone,
  visibleNodeStatus,
  type Row,
} from "./presentation";
import { projectEvent } from "./projection";
import { useExplanations } from "./explanations";
import { SessionCostButton, SessionCostPopover } from "./session-cost";
import {
  GraphWaitNotice, ReportCenter, ReviewElapsed, ReviewNavigation, ReviewPage,
  shortRequest, useRunReview, type ReviewReport as Report, type ReviewView,
} from "./run-review";
import { DeleteSessionDialog, SessionDeletionReceipt } from "./session-deletion";
import { NoticeDetails, RunNotice } from "./notice";
import { DecisionPanel, type DecisionAction } from "./decision-panel";
import type { Decision } from "../../src/dashboard/decision-result";
import type { SessionDeletion } from "../../src/dashboard/session-deletion-result";

type View = "runs" | "metrics";
type Panel = "capacity" | "commands" | "cost";
type SessionRow = Row & { runId: string; projectRoot?: string; status: string };

function sessionKey(run: { runId: string; projectRoot?: string }) {
  return JSON.stringify([run.projectRoot ?? "", run.runId]);
}

const sessionGroups = [
  { label: "실행 중", english: "Running", statuses: ["planning", "running", "stopping"] },
  { label: "대기 중", english: "Waiting", statuses: [] },
  { label: "종료됨", english: "Finished", statuses: ["completed", "failed", "cancelled"] },
];

function sessionStatus(entry: Row) {
  if (entry.legacy) {
    if (entry.status === "pass") return "completed";
    if (entry.status === "interrupted_partial") return "interrupted";
    if (entry.status === "needs_operator") return "awaiting_input";
    if (entry.status === "retry") return "retry_wait";
  }
  return entry.status;
}

function sessionGroup(status: string) {
  const group = sessionGroups.findIndex(({ statuses }) => statuses.includes(status));
  return group < 0 ? 1 : group;
}

const reportPriority = { input: 0, incident: 1, result: 2 };
function reportsFor(runs: SessionRow[]): Report[] {
  return runs
    .flatMap((run) => {
      const reports: Report[] = Object.entries<Row>(run.nodes ?? {}).flatMap(
        ([id, node]) => {
          const text = node.error || node.result?.summary;
          const timestamp = node.endedAt;
          if (!text || !timestamp) return [];
          return [
            {
              id: `${run.runId}/${id}/${node.generation}/${timestamp}`,
              runId: run.runId,
              projectRoot: run.projectRoot,
              nodeId: id,
              goal: run.goal || run.runId,
              text,
              timestamp,
              urgent: statusTone(node.status) === "error",
              priority: statusTone(node.status) === "error" ? "incident" : "result",
            },
          ];
        },
      );
      if (run.updatedAt && !run.legacy && ["ready", "awaiting_input", "failed", "completed"].includes(run.status)) {
        const fallback = run.status === "completed" ? Object.values<Row>(run.nodes ?? {}).find((node) => node.result?.outputHead)?.result?.summary : undefined;
        reports.push({
          id: `${run.runId}/status/${run.status}/${String(run.message ?? fallback ?? "").slice(0, 200)}`,
          runId: run.runId,
          projectRoot: run.projectRoot,
          goal: run.goal || run.runId,
          text: run.message ?? fallback ?? "",
          timestamp: run.updatedAt,
          urgent: run.status === "awaiting_input" || run.status === "failed",
          priority: run.status === "failed" ? "incident" : run.status === "completed" ? "result" : "input",
        });
      }
      if (run.latestRecovery?.diagnosis && run.updatedAt) {
        const recovery = run.latestRecovery;
        reports.push({
          id: `${run.runId}/recovery/${recovery.nodeId}/${recovery.generation}/${recovery.action}`,
          runId: run.runId, projectRoot: run.projectRoot, nodeId: recovery.nodeId, goal: run.goal || run.runId,
          text: recovery.diagnosis, timestamp: run.updatedAt, urgent: false, priority: "incident",
        });
      }
      return reports;
    })
    .sort((a, b) => reportPriority[a.priority] - reportPriority[b.priority] || b.timestamp.localeCompare(a.timestamp));
}

function savedReports(): string[] {
  try {
    const stored = JSON.parse(
      localStorage.getItem("ralph.dashboard.readReports") ?? "[]",
    );
    return Array.isArray(stored)
      ? stored.filter((id) => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

function Dashboard() {
  const [language, setLanguage] = useState<Language>(() =>
    localStorage.getItem("ralph.dashboard.language") === "en" ? "en" : "ko",
  );
  useEffect(() => {
    document.documentElement.lang = language;
    localStorage.setItem("ralph.dashboard.language", language);
  }, [language]);
  return (
    <LanguageContext.Provider value={language}>
      <App language={language} setLanguage={setLanguage} />
    </LanguageContext.Provider>
  );
}

function App({ language, setLanguage }: {
  language: Language;
  setLanguage: (language: Language) => void;
}) {
  const t = useText();
  const capacity = useCapacity();
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const [runs, setRuns] = useState<SessionRow[]>([]);
  const [project, setProject] = useState("");
  const [dashboardRoot, setDashboardRoot] = useState("");
  const [selection, setSelection] = useState("");
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const selectedRun = runs.find((entry) => sessionKey(entry) === selection);
  const selected = selectedRun?.runId ?? "";
  const selectedProject = selectedRun?.projectRoot !== dashboardRoot
    ? selectedRun?.projectRoot ?? ""
    : "";
  const projectName = selectedRun?.projectName ?? project;
  const [view, setView] = useState<View>("runs");
  const [reviewView, setReviewView] = useState<ReviewView>("graph");
  const [reviewNode, setReviewNode] = useState("");
  const [reviewRefresh, setReviewRefresh] = useState(0);
  const [panel, setPanel] = useState<Panel>();
  const [run, setRun] = useState<Row>();
  const [graph, setGraph] = useState<Row>();
  const [review, setReview] = useState<{ session: string; decision: Decision | null }>();
  const [dismissedReview, setDismissedReview] = useState("");
  const [node, setNode] = useState("");
  const [detail, setDetail] = useState<Row>();
  const [tab, setTab] = useState<InspectorTab>("work");
  const [metrics, setMetrics] = useState<Row[]>();
  const [providers, setProviders] = useState<ProviderRow[]>();
  const [metricsFailed, setMetricsFailed] = useState(false);
  const [error, setError] = useState("");
  const [sessionMenu, setSessionMenu] = useState<{ key: string; top: number; left: number }>();
  const sessionMenuButton = useRef<HTMLButtonElement>(null);
  const sessionMenuTrigger = useRef<HTMLButtonElement>(null);
  const [deleteTarget, setDeleteTarget] = useState<SessionRow>();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [deletion, setDeletion] = useState<SessionDeletion>();
  const [runControl, setRunControl] = useState<{ session: string; type: "pause" | "resume"; id?: string }>();
  const [search, setSearch] = useState("");
  const [revision, setRevision] = useState("latest");
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  const themeTransitionTimer = useRef<number>(undefined);
  function toggleTheme() {
    const root = document.documentElement;
    root.dataset.themeTransition = "";
    window.clearTimeout(themeTransitionTimer.current);
    themeTransitionTimer.current = window.setTimeout(() => {
      delete root.dataset.themeTransition;
    }, 300);
    setTheme((current) => current === "light" ? "dark" : "light");
  }
  const [notify, setNotify] = useState(
    () => localStorage.getItem("ralph.dashboard.notify") !== "off",
  );
  const [readReports, setReadReports] = useState(savedReports);
  const [easyKorean, setEasyKorean] = useState(
    () => localStorage.getItem("ralph.dashboard.easyKorean") !== "off",
  );
  const [toast, setToast] = useState<Report>();
  const [noticeDetails, setNoticeDetails] = useState<{ message: string; report?: Report }>();
  const [directionRequest, setDirectionRequest] = useState<{
    session: string;
    commandId: string;
  }>();
  const [sendingDirection, setSendingDirection] = useState(false);
  const [discardRequest, setDiscardRequest] = useState<{
    session: string;
    commandId: string;
  }>();
  const [sendingDiscard, setSendingDiscard] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const knownReports = useRef<Set<string>>(null);
  const listRequest = useRef(0);
  const listApplied = useRef(0);
  const loadRuns = useCallback(
    () => {
      const request = ++listRequest.current;
      return api("runs?view=sidebar")
        .then(({ runs, projectName, projectRoot }) => {
          if (request < listApplied.current) return;
          listApplied.current = request;
          setRuns(runs);
          setProject(projectName ?? "");
          setDashboardRoot(projectRoot ?? "");
        })
        .catch((error) => {
          if (request > listApplied.current) setError(error.message);
        });
    },
    [],
  );

  useEffect(() => {
    void loadRuns();
    const timer = setInterval(loadRuns, 3000);
    return () => clearInterval(timer);
  }, [loadRuns]);
  useEffect(() => {
    if (selected) return;
    const first =
      runs.find((run) => !run.legacy && sessionGroup(sessionStatus(run)) === 0) ??
      runs.find((run) => !run.legacy);
    setSelection(first ? sessionKey(first) : "");
  }, [runs, selected]);
  useEffect(() => {
    if (sessionMenu) sessionMenuButton.current?.focus();
  }, [sessionMenu]);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("ralph.dashboard.theme", theme);
  }, [theme]);
  useEffect(() => () => {
    window.clearTimeout(themeTransitionTimer.current);
    delete document.documentElement.dataset.themeTransition;
  }, []);
  useEffect(() => {
    localStorage.setItem("ralph.dashboard.notify", notify ? "on" : "off");
  }, [notify]);
  useEffect(() => {
    localStorage.setItem("ralph.dashboard.easyKorean", easyKorean ? "on" : "off");
  }, [easyKorean]);
  useEffect(() => {
    localStorage.setItem(
      "ralph.dashboard.readReports",
      JSON.stringify(readReports),
    );
  }, [readReports]);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k")
        return;
      event.preventDefault();
      searchInput.current?.focus();
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);
  useEffect(() => {
    if (view !== "metrics") return;
    let current = true;
    setMetricsFailed(false);
    Promise.all([api("metrics"), api("providers")])
      .then(([metrics, providers]) => {
        if (!current) return;
        setMetrics(metrics);
        setProviders(providers);
      })
      .catch(() => {
        if (current) setMetricsFailed(true);
      });
    return () => {
      current = false;
    };
  }, [view]);

  useEffect(() => {
    if (!selected) return;
    let stream: EventSource | undefined;
    let cancelled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let cursor = 0;
    const query = revision === "latest" ? "" : `?revision=${revision}`;
    const refresh = async () => {
      const [snapshot, topology] = await Promise.all([
        api(`runs/${selected}${query}`, selectedProject),
        api(`runs/${selected}/graph${query}`, selectedProject),
      ]);
      if (cancelled || snapshot.seq < cursor) return;
      if (snapshot.seq !== cursor) setReviewRefresh(snapshot.seq);
      cursor = snapshot.seq;
      setRun({ ...snapshot, sessionKey: selection });
      setGraph((current) =>
        current?.sessionKey === selection &&
        current?.revision === topology.revision
          ? current
          : { ...topology, sessionKey: selection },
      );
    };
    const recover = () => {
      if (!cancelled && !refreshTimer)
        refreshTimer = setTimeout(() => {
          refreshTimer = undefined;
          refresh().catch((error) => {
            if (!cancelled) setError(error.message);
          });
        }, 100);
    };
    refresh()
      .then(() => {
        if (cancelled || revision !== "latest") return;
        stream = new EventSource(
          apiPath(`runs/${selected}/events?after=${cursor}`, selectedProject),
        );
        stream.addEventListener("ralph", (message) => {
          const event = JSON.parse((message as MessageEvent).data);
          if (cancelled || event.seq <= cursor) return;
          if (event.seq > cursor + 1) {
            recover();
            return;
          }
          cursor = event.seq;
          if (event.type !== "runtime.elapsed") setReviewRefresh(event.seq);
          setRun((current) =>
            current?.sessionKey === selection
              ? projectEvent(current, event)
              : current,
          );
          if (event.type === "graph.revised")
            setGraph({ ...event.payload.graph, sessionKey: selection });
          if (event.type === "question.created")
            setReview({ session: selection, decision: { kind: "question", question: event.payload.question } });
          if (event.type === "invocation.started" || event.type === "invocation.finished")
            recover();
        });
        stream.onerror = recover;
      })
      .catch((error) => {
        if (!cancelled) setError(error.message);
      });
    return () => {
      cancelled = true;
      stream?.close();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [selected, selectedProject, selection, revision]);

  const currentRun = useMemo(() => {
    if (run?.sessionKey !== selection) return undefined;
    // The list can detect a process exit that left no final journal record.
    if (revision === "latest" && selectedRun && selectedRun.seq === run.seq && selectedRun.status === "failed")
      return { ...run, status: selectedRun.status, message: selectedRun.message, pauseSource: undefined };
    return run;
  }, [run, selection, selectedRun, revision]);
  const decision = review?.session === selection ? review?.decision : undefined;
  const decisionKey = decision ? JSON.stringify([selection, decision.kind, decision.kind === "question" ? decision.question.id : decision.token]) : "";
  const reviewStatus = currentRun?.status;
  const reviewRevision = currentRun?.revision;
  const reviewMessage = currentRun?.message;
  useEffect(() => {
    if (!selected || revision !== "latest" || !["awaiting_input", "ready"].includes(reviewStatus)) {
      setReview(undefined);
      return;
    }
    let active = true;
    api(`runs/${selected}/decision`, selectedProject)
      .then((decision: Decision | null) => { if (active) setReview({ session: selection, decision }); })
      .catch(() => { if (active) setReview(undefined); });
    return () => { active = false; };
  }, [selected, selectedProject, selection, revision, reviewStatus, reviewRevision, reviewMessage]);
  const currentGraph =
    graph?.sessionKey === selection &&
    (revision === "latest" || graph?.revision === Number(revision))
      ? graph
      : undefined;
  const specs: Row[] = currentGraph?.nodes ?? [];
  const reviewNodeId = specs.some((entry) => entry.nodeId === reviewNode) ? reviewNode : specs[0]?.nodeId ?? "";
  const runReview = useRunReview(selected, selectedProject, revision, reviewView === "node" ? reviewNodeId : "", reviewRefresh);
  const reviewData = runReview?.data;
  const explain = useExplanations(selected, selectedProject, easyKorean && language === "ko" && view === "runs", [
    ...specs.map((spec) => ({ kind: "title" as const, text: nodeTitle(spec) })),
    ...specs.flatMap((spec) => [
      { kind: "description" as const, text: spec.title ? spec.goal : spec.direction },
      ...(spec.title && spec.direction ? [{ kind: "description" as const, text: spec.direction }] : []),
      ...(spec.acceptanceCriteria ?? []).map((text: string) => ({ kind: "criterion" as const, text })),
    ]),
    ...Object.values<Row>(currentRun?.nodes ?? {}).map((entry) => ({
      kind: "report" as const,
      text: entry.error || entry.result?.summary,
    })),
    { kind: "report", text: currentRun?.latestRecovery?.diagnosis },
    { kind: "report", text: currentRun?.message },
  ]);
  const inspected = currentGraph?.nodes.find(
    (entry: Row) => entry.nodeId === node,
  );
  useEffect(() => {
    if (!node || !selected) return;
    let current = true;
    const query = revision === "latest" ? "" : `?revision=${revision}`;
    api(`runs/${selected}/nodes/${node}${query}`, selectedProject)
      .then((data) => {
        if (current) setDetail(data);
      })
      .catch((error) => {
        if (current) setError(error.message);
      });
    return () => {
      current = false;
    };
  }, [node, selected, selectedProject, revision, currentRun?.seq]);

  const allReports = useMemo(() => {
    const sessions = runs.map((entry) =>
      sessionKey(entry) === currentRun?.sessionKey &&
        revision === "latest" && currentRun && currentRun.seq >= entry.seq
        ? { ...entry, ...currentRun }
        : entry,
    );
    return reportsFor(sessions);
  }, [runs, currentRun, revision]);
  const read = useMemo(() => new Set(readReports), [readReports]);
  const unread = allReports.filter((report) => !read.has(report.id));
  const unreadBySession = new Map<string, number>();
  for (const report of unread) {
    const key = sessionKey(report);
    unreadBySession.set(key, (unreadBySession.get(key) ?? 0) + 1);
  }
  useEffect(() => {
    if (!runs.length) return;
    if (knownReports.current && notify) {
      const incoming = allReports.find(
        (report) => report.urgent && !knownReports.current?.has(report.id),
      );
      if (incoming) setToast(incoming);
      else setToast((current) =>
        current && allReports.some((report) => report.id === current.id && report.urgent)
          ? current
          : undefined,
      );
    }
    knownReports.current = new Set(allReports.map((report) => report.id));
  }, [allReports, runs.length, notify]);

  const closeNode = useCallback(() => {
    setNode("");
    setDetail(undefined);
  }, []);
  const inspect = useCallback((id: string) => {
    setDetail(undefined);
    setReviewNode(id);
    if (window.matchMedia("(max-width: 510px)").matches) {
      setNode("");
      setReviewView("node");
      return;
    }
    setTab("work");
    setNode((previous) => (previous === id ? "" : id));
  }, []);
  function selectReviewView(next: ReviewView) {
    closeNode();
    setPanel(undefined);
    setReviewView(next);
  }
  function inspectReviewNode(id: string) {
    setReviewNode(id);
    selectReviewView("node");
  }
  function openNodeControls(id: string) {
    setReviewView("graph");
    setTab("work");
    setDetail(undefined);
    setNode(id);
  }
  function changeView(next: View) {
    setSessionMenu(undefined);
    setPanel(undefined);
    setView(next);
  }
  async function removeSession(entry: SessionRow) {
    if (deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      const { controlToken } = await api("session");
      const project = entry.projectRoot !== dashboardRoot ? entry.projectRoot : undefined;
      const response = await fetch(apiPath(`runs/${encodeURIComponent(entry.runId)}`, project), {
        method: "DELETE",
        headers: { "X-Ralph-Token": controlToken },
      });
      if (!response.ok) {
        const message = await response.json();
        throw new Error(response.status === 409
          ? t("세션이 아직 정리 중이에요. 잠시 뒤 다시 시도해 주세요.", "The session hasn’t stopped yet. Try again shortly.")
          : message.error);
      }
      const receipt = await response.json() as SessionDeletion;
      const key = sessionKey(entry);
      listApplied.current = ++listRequest.current;
      setRuns((current) => current.filter((row) => sessionKey(row) !== key));
      setToast((current) => current && sessionKey(current) !== key ? current : undefined);
      setReadReports((current) => current.filter((id) => !id.startsWith(`${entry.runId}/`)));
      if (selection === key) {
        setSelection("");
        setRun(undefined);
        setGraph(undefined);
        setRevision("latest");
        closeNode();
      }
      setDeleteTarget(undefined);
      setError("");
      setDeletion(receipt);
      changeView("runs");
      void loadRuns();
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  }
  function closeDeleteDialog() {
    setDeleteTarget(undefined);
    sessionMenuTrigger.current?.focus();
  }
  function choose(entry: SessionRow) {
    if (entry.legacy) {
      setError(
        t("이전 버전 실행 기록은 ralph history 또는 마이그레이션에서 확인할 수 있습니다.", "Use ralph history or migrate this run to view its record."),
      );
      return;
    }
    setSelection(sessionKey(entry));
    setRevision("latest");
    setReviewView("graph");
    setReviewNode("");
    closeNode();
    changeView("runs");
  }
  function openReport(report: Report) {
    setReadReports((previous) =>
      [...new Set([...previous, report.id])].slice(-1000),
    );
    setToast(undefined);
    if (
      selection !== sessionKey(report) ||
      node !== report.nodeId ||
      revision !== "latest"
    )
      setDetail(undefined);
    setSelection(sessionKey(report));
    setRevision("latest");
    setNode(report.nodeId ?? "");
    setReviewNode(report.nodeId ?? "");
    setTab("report");
    setDismissedReview("");
    setReviewView(report.priority === "result" && !report.nodeId ? "result"
      : report.priority === "incident" && !report.nodeId && !noticeDetails?.report ? "timeline" : "graph");
    changeView("runs");
  }
  const discardId =
    discardRequest?.session === selection ? discardRequest.commandId : undefined;
  const discardResult = discardId
    ? currentRun?.commands?.[discardId]
    : undefined;
  const pendingDirection =
    directionRequest?.session === selection ? directionRequest : undefined;
  const directionResult =
    pendingDirection && currentRun?.commands?.[pendingDirection.commandId];
  async function command(
    type: string,
    fields?: { nodeId: string; instruction: string },
  ) {
    try {
      const { controlToken } = await api("session");
      const response = await fetch(apiPath(`runs/${selected}/commands`, selectedProject), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Ralph-Token": controlToken,
        },
        body: JSON.stringify({
          commandId: crypto.randomUUID(),
          expectedRevision: currentRun?.revision,
          type,
          ...fields,
          ...(type === "pause" ? { source: "dashboard" } : {}),
        }),
      });
      if (!response.ok) throw new Error((await response.json()).error);
      const submitted = await response.json();
      if (fields)
        setDirectionRequest({
          session: selection,
          commandId: submitted.commandId,
        });
      if (type === "discard")
        setDiscardRequest({ session: selection, commandId: submitted.commandId });
      if (type === "pause" || type === "resume")
        setRunControl((current) => current?.session === selection && current.type === type
          ? { ...current, id: submitted.commandId }
          : current);
      void loadRuns();
      return true;
    } catch (error) {
      setError(String(error));
      return false;
    }
  }
  async function submitDecision(action: DecisionAction) {
    const endpoint = `runs/${selected}/decision`;
    const { controlToken } = await api("session");
    const response = await fetch(apiPath(endpoint, selectedProject), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ralph-Token": controlToken },
      body: JSON.stringify(action),
    });
    const body = await response.json();
    if (!response.ok) {
      if (response.status === 409) {
        const latestDecision = await api(endpoint, selectedProject).catch(() => null);
        if (selectionRef.current === selection) setReview({ session: selection, decision: latestDecision });
      }
      throw new Error(body.error);
    }
    if (selectionRef.current === selection)
      setReview({ session: selection, decision: action.kind === "question" ? body : null });
    void loadRuns();
  }
  const togglePanel = (next: Panel) =>
    setPanel((current) => (current === next ? undefined : next));
  const state = currentRun?.status ?? selectedRun?.status;
  const control = runControl?.session === selection ? runControl : undefined;
  const controlResult = control?.id ? currentRun?.commands?.[control.id] : undefined;
  useEffect(() => {
    if (controlResult?.error) setError(controlResult.error);
    if (control && (controlResult?.error ||
      (control.type === "pause" && state !== "running" && state !== "stopping") ||
      (control.type === "resume" && state !== "paused"))) setRunControl(undefined);
  }, [control, controlResult, state]);
  async function controlRun(type: "pause" | "resume") {
    setRunControl({ session: selection, type });
    if (!await command(type)) setRunControl(undefined);
  }
  const latest = revision === "latest";
  const nodeRows: Row[] = currentGraph?.nodes ?? [];
  const nodeStatuses = nodeRows.map((task) => visibleNodeStatus(currentRun?.nodes?.[task.nodeId]?.status, state));
  const progress = nodeStatuses.map(statusTone);
  const done = progress.filter((tone) => tone === "done").length;
  const lastNode = nodeRows
    .map((spec) => ({ spec, info: currentRun?.nodes?.[spec.nodeId] }))
    .filter(({ info }) => info?.endedAt)
    .sort((a, b) => b.info.endedAt.localeCompare(a.info.endedAt))[0];
  const lastTime = lastNode?.info.endedAt ?? currentRun?.updatedAt;
  const candidates = runs.filter((entry) =>
    `${entry.goal ?? ""} ${entry.runId} ${entry.projectName ?? project}`
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  const sessionRows = candidates.map((entry) => {
    const key = sessionKey(entry);
    const status = key === selection && latest && currentRun && currentRun.seq >= entry.seq
      ? currentRun.status
      : sessionStatus(entry);
    return { entry, key, status };
  });
  const showDirection =
    latest &&
    currentRun?.status === "running" &&
    inspected?.kind === "worker" &&
    !nodeRows.some((entry) => entry.nodeId === "repair");
  const nodeDetail = detail ?? currentRun?.nodes?.[node];
  const terminalMessage = currentRun?.message === "The runner exited before the session could finish." ||
    currentRun?.message === "Execution ended before the session could finish." ||
    currentRun?.message === "Error: Execution stopped; partial work is retained"
    ? t("작업이 끝나기 전에 실행이 종료됐어요. 완료한 작업은 기록에 남아 있어요.", "Execution ended early. Completed work is still in the record.")
    : explain("report", currentRun?.message) || currentRun?.message;
  const showNotice = (message: string) => setNoticeDetails({ message });
  const recovery = latest ? currentRun?.latestRecovery : undefined;
  const recoveryLabel = recovery && t(`${recovery.nodeId} 복구`, `Recovered ${recovery.nodeId}`);
  const recoverySuffix = recovery?.reused.length > 0
    ? t(` · 완료 노드 ${recovery.reused.length}개 재사용`, ` · Reused ${recovery.reused.length} completed nodes`)
    : "";

  return (
    <div
      className="shell"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (sessionMenu) {
          setSessionMenu(undefined);
          sessionMenuTrigger.current?.focus();
        }
        else if (panel) setPanel(undefined);
        else closeNode();
      }}
    >
      <aside className="sidebar" aria-label={t("세션", "Sessions")}>
        <div className="brand">Ralph Dashboard</div>
        <label className="session-search">
          <Icon name="search" />
          <input
            ref={searchInput}
            type="search"
            aria-label={t("세션 찾기", "Find a session")}
            placeholder={t("세션 찾기", "Find a session")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {!search && <kbd>⌘ K</kbd>}
        </label>
        <div className="sidebar-title">
          <strong>{t("세션", "Sessions")}</strong>
          <span>{String(candidates.length).padStart(2, "0")}</span>
        </div>
        <nav className="run-list" aria-label={t("실행 세션", "Run sessions")} onScroll={() => setSessionMenu(undefined)}>
          {sessionGroups.map((group, index) => {
            const rows = sessionRows.filter(({ status }) => sessionGroup(status) === index);
            if (!rows.length) return null;
            return (
              <section key={group.english} className="run-group" aria-label={t(group.label, group.english)}>
                <h2>{t(group.label, group.english)}</h2>
                {rows.map(({ entry, key, status }) => {
                  const count = unreadBySession.get(key) ?? 0;
                  const active = selection === key && view === "runs";
                  return (
                    <div key={key} className="run-row" data-selected={active} data-menu={sessionMenu?.key === key}>
                    <button className="run-item" aria-current={active ? "true" : undefined} onClick={() => choose(entry)}>
                      <span className="lamp" data-tone={statusTone(status)} data-confirmation={status === "awaiting_input" || status === "ready"} />
                      <span className="run-name">
                        <strong>{entry.goal ?? entry.runId}</strong>
                        <small>
                          <span className="run-project">{entry.legacy ? t("이전 버전", "Legacy") : entry.projectName ?? project}</span>
                          <span className="run-row-status" data-tone={statusTone(status)}> · {statusLabel(status, language)}</span>
                        </small>
                      </span>
                      {!entry.legacy && (status === "awaiting_input" || status === "ready") ? (
                        <span className="decision-sidebar-tag">{t("확인", "Review")}</span>
                      ) : count > 0 && (
                        <span
                          className="count"
                          aria-label={t(`읽지 않은 보고 ${count}개`, `${count} unread reports`)}
                        >
                          {count}
                        </span>
                      )}
                    </button>
                    <button type="button" className="session-more"
                      aria-label={t(`${entry.goal ?? entry.runId} 더보기`, `More options for ${entry.goal ?? entry.runId}`)}
                      aria-expanded={sessionMenu?.key === key}
                      onClick={(event) => {
                        sessionMenuTrigger.current = event.currentTarget;
                        const rect = event.currentTarget.getBoundingClientRect();
                        setSessionMenu(sessionMenu?.key === key ? undefined : {
                          key, top: Math.min(rect.bottom + 4, window.innerHeight - 56), left: Math.max(6, rect.right - 151),
                        });
                      }}>
                      <Icon name="session-more" />
                    </button>
                    {sessionMenu?.key === key && (
                      <>
                        <div className="session-menu-dismiss" aria-hidden="true" onClick={() => setSessionMenu(undefined)} />
                        <div className="session-delete-menu" style={{ top: sessionMenu.top, left: sessionMenu.left }}>
                          <button ref={sessionMenuButton} disabled={["planning", "running", "stopping", "retry"].includes(status)}
                            title={["planning", "running", "stopping", "retry"].includes(status) ?
                              t("작업을 멈춘 뒤 삭제할 수 있어요.", "Stop the work before deleting it.") : undefined}
                            onClick={() => { setSessionMenu(undefined); setDeleteError(""); setDeleteTarget(entry); }}>
                            <Icon name="session-trash" />{t("세션 삭제", "Delete session")}
                          </button>
                        </div>
                      </>
                    )}
                    </div>
                  );
                })}
              </section>
            );
          })}
          {search && !candidates.length && (
            <p className="no-sessions">{t("일치하는 세션이 없습니다.", "No matching sessions.")}</p>
          )}
        </nav>
        <footer className="sidebar-footer">
          <button
            className="settings-button"
            aria-haspopup="dialog"
            onClick={() => settingsDialog.current?.showModal()}
          >
            <Icon name="settings" />
            {t("설정", "Settings")}
          </button>
          <button
            type="button"
            className="theme-switch"
            role="switch"
            aria-label={t("다크 모드", "Dark mode")}
            aria-checked={theme === "dark"}
            title={theme === "dark" ? t("라이트 테마로 전환", "Switch to light theme") : t("다크 테마로 전환", "Switch to dark theme")}
            onClick={toggleTheme}
          >
            <span className="theme-option" data-active={theme === "light"}>
              <Icon name="sun" />
            </span>
            <span className="theme-divider" aria-hidden="true" />
            <span className="theme-option" data-active={theme === "dark"}>
              <Icon name="moon" />
            </span>
          </button>
        </footer>
      </aside>
      <main data-review-view={view === "runs" && selected ? reviewView : undefined}>
        <header className="session-header">
          <div className="eyebrow">
            {view === "runs"
              ? `${projectName ? projectName + "  /  " : ""}${t("작업 공간", "Workspace")}`
              : `Ralph Dashboard  /  ${t("사용량·한도", "Usage & limits")}`}
          </div>
          <h1 title={selectedRun?.goal}>
            {view === "metrics"
              ? t("사용 내역", "Usage")
              : (shortRequest(selectedRun?.goal) ?? t("실행 세션", "Run sessions"))}
          </h1>
          <div className="session-actions">
            {view === "runs" ? (
              <>
                {decision && latest && <button
                  className="decision-secondary decision-open"
                  type="button"
                  aria-expanded={!inspected && dismissedReview !== decisionKey}
                  onClick={() => { selectReviewView("graph"); setDismissedReview(""); }}
                >{t("확인 요청 보기", "Show confirmation")}</button>}
                <button
                  className="reports-button"
                  data-unread={unread.length > 0}
                  aria-pressed={reviewView === "reports"}
                  onClick={() => selectReviewView(reviewView === "reports" ? "graph" : "reports")}
                >
                  <Icon name="inbox" />
                  {t("보고", "Reports")}
                  {unread.length > 0 && (
                    <span className="count">{unread.length}</span>
                  )}
                </button>
                <button
                  className="capacity-button"
                  aria-expanded={panel === "capacity"}
                  onClick={() => togglePanel("capacity")}
                >
                  <Icon name="wallet" />
                  {t("사용량·한도", "Usage & limits")}
                </button>
              </>
            ) : (
              <button
                className="back-button"
                onClick={() => changeView("runs")}
              >
                {t("작업 화면으로", "Back to work")}
              </button>
            )}
          </div>
          {view === "runs" && (
            <div className="session-progress">
              {state && (
                <span className="live-state" data-tone={statusTone(state)} data-confirmation={Boolean(decision)}>
                  {!decision && <span className="lamp" data-tone={statusTone(state)} />}
                  {latest && state === "running"
                    ? t("실시간", "Live")
                    : statusLabel(state, language)}
                </span>
              )}
              {decision ? <span className="completed-count">{decision.kind === "plan"
                ? t("계획 준비 · 실행 전", "Plan ready · Not started")
                : decision.kind === "final" ? t("검증 완료 · 변경 반영 대기", "Verified · Waiting to apply")
                  : t("응답 대기", "Waiting for an answer")}</span> : progress.length > 0 && (
                <>
                  <span className="completed-count">
                    {t(`${progress.length}개 중 ${done}개 완료`, `${done} of ${progress.length} complete`)}
                  </span>
                  <div
                    className="progress-lamps"
                    data-dense={progress.length > 12}
                    aria-label={t("작업 상태 표시등", "Task status indicators")}
                  >
                    {progress.map((tone, index) => (
                      <span
                        key={nodeRows[index].nodeId}
                        className="lamp"
                        data-tone={tone}
                        title={`${explain("title", nodeTitle(nodeRows[index])) || nodeTitle(nodeRows[index])} · ${statusLabel(nodeStatuses[index], language)}`}
                      />
                    ))}
                  </div>
                </>
              )}
              {currentRun && <span className="review-header-stat" title={t("실행 시작부터 종료까지", "From run start to finish")}>
                {t("전체 시간", "Elapsed")} <b><ReviewElapsed start={reviewData?.startedAt ?? currentRun.startedAt}
                  end={reviewData?.endedAt ?? (["completed", "failed", "cancelled"].includes(currentRun.status) ? currentRun.updatedAt : undefined)} /></b>
              </span>}
              {currentRun && <span className="review-header-stat">
                {t("모델 호출", "Model calls")} <b>{reviewData?.cost.calls ?? currentRun.sessionCost?.calls ?? currentRun.attempts}</b>
              </span>}
            </div>
          )}
          {view === "runs" && latest && currentRun && ["running", "stopping", "paused"].includes(state) && (
            <button className="run-pause-button" data-paused={state === "paused"}
              disabled={state === "stopping" || Boolean(control)}
              onClick={() => controlRun(state === "paused" ? "resume" : "pause")}>
              <Icon name={state === "paused" ? "session-resume" : "session-pause"} />
              {state === "paused"
                ? (control ? t("이어가는 중…", "Resuming…") : t("이어서 실행", "Resume work"))
                : (state === "stopping" || control ? t("정지 요청 중", "Pausing…") : t("일시 정지", "Pause work"))}
            </button>
          )}
          {view === "runs" && selectedRun && !selectedRun.legacy && (
            <SessionCostButton cost={currentRun?.sessionCost} open={panel === "cost"} toggle={() => togglePanel("cost")} />
          )}
        </header>
        {view === "runs" && (selected || reviewView === "reports") && <ReviewNavigation
          key={selection} view={reviewView} select={selectReviewView} canInspect={Boolean(specs.length)}
          request={reviewData?.request ?? selectedRun?.goal} />}
        {error && (
          <div className="alert" role="alert">
            <span>{error}</span>
            <button
              className="icon-button"
              aria-label={t("오류 닫기", "Dismiss error")}
              onClick={() => setError("")}
            >
              <Icon name="close" />
            </button>
          </div>
        )}
        {view === "metrics" && (
          <Metrics
            providers={providers}
            metrics={metrics}
            failed={metricsFailed}
            capacity={capacity}
          />
        )}
        <div className="run-body" hidden={view !== "runs"}>
          <div className="graph-column">
            <div className="review-graph-wrap" hidden={reviewView !== "graph"}>
            <RunGraph
              key={`${selection}/${revision}`}
              graph={currentGraph}
              run={currentRun}
              explain={explain}
              inspected={node}
              onInspect={inspect}
              onClose={closeNode}
              statusNotice={currentRun && ["stopping", "paused", "failed"].includes(state) && (
                <div role="status" className="run-status-notice" data-tone={statusTone(state)}>
                  <Icon name={state === "failed" ? "session-warning" : "session-pause"} />
                  <div>
                    <strong>{state === "failed" ? t("작업이 실패했어요", "The run failed") : state === "paused"
                      ? t("작업을 일시 정지했어요", "Work paused") : t("작업을 멈추는 중이에요", "Pausing work")}</strong>
                    <p>{state === "failed"
                      ? (terminalMessage || t("실패한 노드에서 이유를 확인할 수 있어요.", "Open a failed task to see what went wrong."))
                      : state === "paused"
                        ? t("완료한 작업은 그대로 두고, 이어서 실행하면 남은 작업부터 시작해요.", "Completed tasks are kept. Resume to continue with the remaining work.")
                        : t("새 작업은 시작하지 않아요. 진행 중인 작업을 안전하게 멈추고 있어요.", "No new tasks will start. The active tasks are stopping safely.")}</p>
                  </div>
                  {currentRun.pauseSource && <small>{currentRun.pauseSource === "chat" ? t("AI 채팅에서 요청", "Requested from AI chat")
                    : currentRun.pauseSource === "dashboard" ? t("대시보드에서 요청", "Requested from the dashboard") : t("터미널에서 요청", "Requested from the terminal")}</small>}
                </div>
              )}
            />
            {!decision && currentRun?.message && !["failed", "paused", "stopping"].includes(state) && (
              <RunNotice onOpen={showNotice} message={explain("report", currentRun.message) || currentRun.message}
                fullMessage={currentRun.message} />
            )}
            {latest && discardId && !discardResult && (
              <RunNotice role="status" onOpen={showNotice} message={state === "running"
                  ? t("작업 취소와 변경 되돌리기를 요청했습니다.", "Requested cancellation and rollback.")
                  : t("요청을 처리하기 전에 실행이 끝났거나 일시 정지됐습니다.", "The run finished or paused before the request was processed.")} />
            )}
            {latest && discardResult?.error && (
              <RunNotice role="alert" onOpen={showNotice} message={discardResult.error} />
            )}
            {latest && pendingDirection && !directionResult && (
              <RunNotice role="status" onOpen={showNotice} message={state === "running"
                  ? t("방향 변경을 요청했습니다. 관련 작업이 안전하게 멈출 수 있는 지점까지 기다리는 중입니다.", "Direction change requested. Waiting for the affected work to reach a safe stopping point.")
                  : t("방향을 바꾸기 전에 실행이 끝났거나 일시 정지됐습니다.", "The run finished or paused before the direction could change.")} />
            )}
            {latest && directionResult?.error && (
              <RunNotice role="alert" onOpen={showNotice} message={directionResult.error} />
            )}
            {recovery && (
              <RunNotice onOpen={showNotice}
                message={`${recoveryLabel} · ${explain("report", recovery.diagnosis) || recovery.diagnosis}${recoverySuffix}`}
                fullMessage={`${recoveryLabel} · ${recovery.diagnosis}${recoverySuffix}`} />
            )}
            {latest && currentRun?.latestDirection && (
              <RunNotice role="status" onOpen={showNotice} message={t(
                  `${currentRun.latestDirection.nodeId}의 방향을 바꿨어요. 변경된 작업 ${currentRun.latestDirection.rerun.join(", ")}.`,
                  `Updated the direction for ${currentRun.latestDirection.nodeId}. Affected tasks: ${currentRun.latestDirection.rerun.join(", ")}.`,
                ) + (currentRun.latestDirection.reused.length > 0
                  ? t(` 다시 사용한 작업 ${currentRun.latestDirection.reused.join(", ")}.`, ` Reused tasks: ${currentRun.latestDirection.reused.join(", ")}.`)
                  : "")} />
            )}
            {currentGraph?.nodes.length > 0 && <>
              <GraphWaitNotice graph={currentGraph} run={currentRun} inspect={inspectReviewNode} />
              {state === "completed" && <div className="review-graph-result">
                <span><Icon name="check" /><strong>{t("실행 완료", "Run complete")}</strong></span>
                <button type="button" onClick={() => selectReviewView("result")}>{t("완료 결과 보기", "View result")} <Icon name="chevron" /></button>
              </div>}
            </>}
            </div>
            {reviewView !== "graph" && <ReviewPage key={`${selection}/${revision}/${reviewView}`}
              view={reviewView} review={reviewData} error={runReview?.error} run={currentRun} graph={currentGraph}
              node={reviewNodeId} select={selectReviewView} inspect={inspectReviewNode} controls={openNodeControls}
              reports={<ReportCenter reports={allReports} read={read} open={openReport}
                markAll={() => setReadReports((previous) =>
                  [...new Set([...previous, ...unread.map((item) => item.id)])].slice(-1000))} />} />}
            {notify && toast && view === "runs" && (
              <div className="report-toast">
                <button type="button" className="report-toast-open" aria-haspopup="dialog"
                  onClick={() => setNoticeDetails({ message: toast.text, report: toast })}>
                  <Icon name="inbox" />
                  <span className="report-toast-copy">
                    <span>{t("확인이 필요한 보고", "Report needs attention")}</span>
                    <strong className="notice-ellipsis">{toast.goal}</strong>
                    <span className="notice-ellipsis">{explain("report", toast.text) || toast.text}</span>
                  </span>
                </button>
                <button
                  className="icon-button"
                  aria-label={t("알림 닫기", "Dismiss notification")}
                  onClick={() => setToast(undefined)}
                >
                  <Icon name="close" />
                </button>
              </div>
            )}
            <footer className="run-footer">
              <div className="last-event">
                {decision
                  ? <span className="lamp" data-confirmation="true" />
                  : <StatusBadge status={lastNode?.info.status ?? state} footer />}
                <span>
                  <strong>
                    {decision ? decision.kind === "plan" ? t("계획 승인을 기다리고 있어요.", "Waiting for plan approval.")
                      : decision.kind === "final" ? t("결과 반영 승인을 기다리고 있어요.", "Waiting for final approval.")
                        : t("답변을 기다리고 있어요.", "Waiting for an answer.")
                    : lastNode
                      ? `${explain("title", nodeTitle(lastNode.spec)) || nodeTitle(lastNode.spec)} · ${statusLabel(lastNode.info.status, language)}`
                      : state
                        ? statusLabel(state, language)
                        : t("아직 실행 기록이 없습니다", "No runs yet")}
                  </strong>
                  {!decision && lastTime && (
                    <small>
                      {formatTime(lastTime, language)}
                      {currentRun?.resultHead && t(" · 결과 저장됨", " · Result saved")}
                    </small>
                  )}
                </span>
              </div>
              {selected && (
                <button
                  className="run-menu"
                  title={t("실행 메뉴", "Run menu")}
                  aria-expanded={panel === "commands"}
                  aria-label={t("실행 메뉴", "Run menu")}
                  onClick={() => togglePanel("commands")}
                >
                  <Icon name="branch" />
                  <span>{selected.slice(0, 12)}</span>
                </button>
              )}
            </footer>
          </div>
          {reviewView === "graph" && decision && latest && <DecisionPanel
            key={decisionKey} decision={decision} hidden={Boolean(inspected) || dismissedReview === decisionKey}
            dismiss={() => setDismissedReview(decisionKey)}
            submit={submitDecision} readChanges={async () => {
              const result = await api(`runs/${selected}/decision?changes=1`, selectedProject) as Decision | null;
              if (result?.kind !== "final" || decision.kind !== "final" || result.token !== decision.token)
                throw new Error(t("확인 요청이 바뀌었어요. 화면을 다시 확인해 주세요.", "The confirmation changed. Review the latest request."));
              return result.diff ?? "";
            }} />}
          {reviewView === "graph" && inspected && (
            <Inspector
              explain={explain}
              easyKorean={easyKorean && language === "ko" && view === "runs"}
              key={`${selection}/${node}/${revision}`}
              spec={inspected}
              detail={nodeDetail && { ...nodeDetail, status: visibleNodeStatus(nodeDetail.status, state) }}
              runId={selected}
              project={selectedProject}
              tab={tab}
              setTab={setTab}
              onClose={closeNode}
              openReview={() => inspectReviewNode(inspected.nodeId)}
              sending={
                sendingDirection ||
                Boolean(pendingDirection && !directionResult)
              }
              send={
                showDirection
                  ? async (instruction) => {
                      setSendingDirection(true);
                      try {
                        return await command("steer", {
                          nodeId: node,
                          instruction,
                        });
                      } finally {
                        setSendingDirection(false);
                      }
                    }
                  : undefined
              }
            />
          )}
        </div>
        {panel && (
          <div className="panel-dismiss" onClick={() => setPanel(undefined)} />
        )}
        {panel === "capacity" && (
          <Capacity
            capacity={capacity}
            onClose={() => setPanel(undefined)}
            onMetrics={() => changeView("metrics")}
          />
        )}
        {panel === "cost" && (
          <SessionCostPopover cost={currentRun?.sessionCost} close={() => setPanel(undefined)} />
        )}
        {panel === "commands" && (
          <section className="popover commands" aria-label={t("실행 메뉴", "Run menu")}>
            <h2>{t("실행 메뉴", "Run menu")}</h2>
            <label>
              {t("이전 그래프 보기", "View earlier graphs")}
              <select
                aria-label={t("그래프 이력", "Graph history")}
                value={revision}
                onChange={(event) => {
                  setRevision(event.target.value);
                  closeNode();
                }}
              >
                <option value="latest">{t("최신 그래프", "Latest graph")}</option>
                {Array.from(
                  {
                    length: currentRun?.revision ?? selectedRun?.revision ?? 1,
                  },
                  (_, index) => (
                    <option key={index + 1} value={String(index + 1)}>
                      {t(`변경 이력 ${index + 1}`, `Revision ${index + 1}`)}
                    </option>
                  ),
                )}
              </select>
            </label>
            <button
              onClick={() => command("stop")}
              disabled={!latest || state !== "running"}
            >
              {t("안전하게 중지", "Stop safely")}
            </button>
            <button
              onClick={() => command("resume")}
              disabled={
                Boolean(decision) || !latest ||
                !["paused", "awaiting_input", "failed"].includes(state)
              }
            >
              {t("다시 실행", "Run again")}
            </button>
            <button
              onClick={async () => {
                setSendingDiscard(true);
                try {
                  await command("discard");
                } finally {
                  setSendingDiscard(false);
                }
              }}
              disabled={
                !latest ||
                state !== "running" ||
                sendingDiscard ||
                Boolean(discardId && !discardResult?.error) ||
                !nodeRows.some((entry) => entry.kind === "worker")
              }
            >
              {t("취소하고 변경 되돌리기", "Cancel and roll back")}
            </button>
            <small>
              {t(
                `모델 호출 ${currentRun?.attempts ?? 0}회 · 실행 ${Math.round((currentRun?.activeMs ?? 0) / 1000)}초`,
                `${currentRun?.attempts ?? 0} model calls · ${Math.round((currentRun?.activeMs ?? 0) / 1000)}s active`,
              )}
            </small>
          </section>
        )}
        {deletion && view === "runs" && <SessionDeletionReceipt receipt={deletion} close={() => setDeletion(undefined)} />}
      </main>
      {noticeDetails && (
        <NoticeDetails message={noticeDetails.message} goal={noticeDetails.report?.goal}
          onClose={() => setNoticeDetails(undefined)}
          openRelated={noticeDetails.report && (() => openReport(noticeDetails.report!))} />
      )}
      {deleteTarget && <DeleteSessionDialog
        goal={deleteTarget.goal ?? deleteTarget.runId}
        busy={deleting}
        error={deleteError}
        close={closeDeleteDialog}
        confirm={() => void removeSession(deleteTarget)}
      />}
      <Settings
        dialog={settingsDialog}
        language={language}
        setLanguage={setLanguage}
        theme={theme}
        toggleTheme={toggleTheme}
        easyKorean={easyKorean}
        setEasyKorean={setEasyKorean}
        notify={notify}
        setNotify={setNotify}
      />
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Dashboard />);
