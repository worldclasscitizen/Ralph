import { useEffect, useState, type ReactNode } from "react";
import type { ActivityKind, ArenaReview, ReviewActivity, ReviewEvidence, RunReview } from "../../src/dashboard/review-result";
import { useLanguage, useText } from "./locale";
import { api, apiPath, Icon, nodeTitle, statusLabel, statusTone, visibleNodeStatus, type Row } from "./presentation";

export type ReviewView = "graph" | "timeline" | "node" | "result" | "cost" | "reports";
export type ReviewReport = {
  id: string; runId: string; projectRoot?: string; nodeId?: string; goal: string;
  text: string; timestamp: string; urgent: boolean; priority: "input" | "incident" | "result";
};

export function useRunReview(runId: string, project: string, revision: string, node: string, refresh: number) {
  const scope = JSON.stringify([runId, project, revision]);
  const [record, setRecord] = useState<{ scope: string; node: string; data?: RunReview; error?: boolean }>();
  useEffect(() => {
    if (!runId) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const { controlToken } = await api("session");
        if (controller.signal.aborted) return;
        const params = new URLSearchParams();
        if (revision !== "latest") params.set("revision", revision);
        if (node) params.set("node", node);
        const response = await fetch(apiPath(`runs/${runId}/review?${params}`, project), {
          signal: controller.signal, headers: { "X-Ralph-Token": controlToken },
        });
        if (!response.ok) throw new Error("Review unavailable");
        const data: RunReview = await response.json();
        if (!controller.signal.aborted) setRecord({ scope, node, data });
      } catch {
        if (!controller.signal.aborted) setRecord((latest) => latest?.scope === scope && latest.node === node && latest.data ? latest : { scope, node, error: true });
      }
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [scope, runId, project, revision, node, refresh]);
  // Keep the session-level summary while switching nodes in the same revision.
  return record?.scope === scope ? record : undefined;
}

const USD = (value: number | null | undefined) => value == null ? "—" : `$${value.toFixed(4)}`;
export function duration(ms: number | undefined, language: "ko" | "en") {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms > 0 && ms < 1000) return language === "en" ? "<1s" : "1초 미만";
  const seconds = Math.round(ms / 1000);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return parts.flatMap((value, index) =>
    value || index === 2 ? [`${value}${(language === "en" ? ["h", "m", "s"] : ["시간", "분", "초"])[index]}`] : []).join(" ");
}

function elapsed(at: string, start?: string) {
  if (!start) return "—";
  const seconds = Math.max(0, Math.floor((Date.parse(at) - Date.parse(start)) / 1000));
  if (!Number.isFinite(seconds)) return "—";
  const mm = Math.floor(seconds / 60).toString().padStart(2, "0");
  return `+${mm}:${String(seconds % 60).padStart(2, "0")}`;
}

export function ReviewElapsed({ start, end }: { start?: string; end?: string }) {
  const language = useLanguage();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!start || end) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [start, end]);
  return <>{duration(end ? runDuration(start, end) : start ? Math.max(0, now - Date.parse(start)) : undefined, language)}</>;
}

export function runDuration(start?: string, end?: string) {
  return start && end ? Date.parse(end) - Date.parse(start) : undefined;
}

export function shortRequest(value?: string) {
  return value?.trim().split(/[\r\n]+/u)[0]?.match(/^.{1,64}/u)?.[0]?.trim();
}

const tabs: [ReviewView, string, string][] = [
  ["graph", "그래프", "Graph"], ["timeline", "타임라인", "Timeline"], ["node", "노드 상세", "Node details"],
  ["result", "완료 결과", "Result"], ["cost", "비용", "Cost"],
];

export function ReviewNavigation({ view, select, request, canInspect }: {
  view: ReviewView; select: (value: ReviewView) => void; request?: string; canInspect: boolean;
}) {
  const t = useText();
  return <div className="review-navigation">
    {view === "graph" && request && <details className="review-request">
      <summary>
        <strong>{t("원래 요청", "Original request")}</strong>
        <span className="review-request-preview">{shortRequest(request)}{request.length > (shortRequest(request)?.length ?? 0) && "…"}</span>
        <span className="review-request-toggle"><Icon name="chevron" /><span className="review-expand">{t("요청 펼치기", "Expand request")}</span><span className="review-collapse">{t("요청 접기", "Collapse request")}</span></span>
      </summary>
      <p>{request}</p>
    </details>}
    <nav className="review-tabs" aria-label={t("세션 화면", "Session views")}>
      {tabs.map(([id, ko, en]) => <button type="button" key={id}
        aria-current={view === id ? "page" : undefined} disabled={id === "node" && !canInspect}
        onClick={() => select(id)}>{t(ko, en)}</button>)}
      {view === "reports" && <button type="button" aria-current="page" onClick={() => select("reports")}>{t("보고 센터", "Report center")}</button>}
    </nav>
  </div>;
}

export function ReviewCard({ title, children, className = "" }: { title: string; children: ReactNode; className?: string }) {
  return <section className={`review-card ${className}`}><h3>{title}</h3>{children}</section>;
}
function Tag({ children, tone = "wait" }: { children: ReactNode; tone?: string }) {
  return <span className="review-tag" data-tone={tone}>{children}</span>;
}
function Metric({ name, value, hint }: { name: string; value: ReactNode; hint?: string }) {
  return <div className="review-metric"><small>{name}</small><strong>{value}</strong>{hint && <small>{hint}</small>}</div>;
}
const categoryNames: Record<ActivityKind, [string, string]> = {
  plan: ["계획", "Planning"], implementation: ["구현", "Implementation"], review: ["검토", "Review"],
  verification: ["검증", "Verification"], fallback: ["폴백", "Fallback"], recovery: ["복구", "Recovery"],
  direction: ["방향 변경", "Direction change"], approval: ["승인·입력", "Approval & input"],
  evidence: ["증거", "Evidence"], status: ["세션 상태", "Run status"],
};
const timelineActions: Record<string, [string, string]> = {
  "call.started": ["호출 시작", "Call started"], "call.finished": ["호출 종료", "Call finished"],
  "plan.checked": ["계획 검증", "Plan checked"], "plan.approved": ["계획 승인", "Plan approved"],
  "result.approved": ["최종 결과 승인", "Result approved"], "graph.revised": ["그래프 리비전 기록", "Graph revision recorded"],
  "question.created": ["추가 질문", "Question issued"], "direction.applied": ["방향 변경 반영", "Direction applied"],
  "route.changed": ["실패 뒤 대체 경로 호출", "Alternative route called after failure"],
  retry: ["재시도", "Retry"], repair: ["복구 작업 추가", "Repair task added"], dependency: ["선행 작업 복구", "Dependency recovery"],
  "evidence.saved": ["검증 증거 저장", "Evidence saved"],
};

function RowValue({ label, children }: { label: ReactNode; children: ReactNode }) {
  return <div className="review-value"><dt>{label}</dt><dd>{children}</dd></div>;
}

function Timeline({ review, titles, inspect }: { review: RunReview; titles: Map<string, string>; inspect: (node: string) => void }) {
  const t = useText();
  const language = useLanguage();
  const [current, setCurrent] = useState("");
  const [filter, setFilter] = useState("");
  const events = filter ? review.activity.filter((event) => event.kind === filter) : review.activity;
  const selected = events.find((event) => event.id === current) ?? events.at(-1);
  const nodeLabel = (event: ReviewActivity) => event.nodeId ? titles.get(event.nodeId) ?? event.nodeId : undefined;
  const label = (event: ReviewActivity) => event.action === "run.status" || event.action === "node.status"
    ? statusLabel(event.status, language) : t(...(timelineActions[event.action] ?? categoryNames[event.kind]));
  return <div className="review-columns">
    <section className="review-list">
      <div className="review-section-heading"><h2>{t("실행 타임라인", "Run timeline")}</h2>
        <label>{t("이벤트 유형", "Event type")} <select value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="">{t("전체", "All")}</option>
          {Object.entries(categoryNames).filter(([kind]) => review.activity.some((event) => event.kind === kind)).map(([kind, name]) =>
            <option key={kind} value={kind}>{t(...name)}</option>)}
        </select></label>
      </div>
      <p className="review-muted">{t("실행 시작 기준 · 시간순", "Elapsed from run start · Chronological")}</p>
      {events.length ? events.map((event) => <button type="button" className="review-activity" key={event.id}
        aria-pressed={selected?.id === event.id} onClick={() => setCurrent(event.id)}>
        <time dateTime={event.at}>{elapsed(event.at, review.startedAt)}</time>
        <span className="lamp" data-tone={statusTone(event.status ?? "running")} />
        <span className="review-activity-content">
          <strong>{label(event)}{nodeLabel(event) ? ` · ${nodeLabel(event)}` : ""}</strong>
          <small>{[event.modelId, event.durationMs === undefined ? undefined : duration(event.durationMs, language), event.detail].filter(Boolean).join(" · ")}</small>
        </span>
        <Tag tone={statusTone(event.status ?? "pending")}>{t(...categoryNames[event.kind])}</Tag>
      </button>) : <p>{t("아직 기록된 이벤트가 없어요.", "No events have been recorded.")}</p>}
    </section>
    {selected && <ReviewCard title={t("선택한 이벤트", "Selected event")} className="review-event-detail">
      <Tag tone={statusTone(selected.status)}>{t(...categoryNames[selected.kind])}</Tag>
      <p><strong>{label(selected)}{nodeLabel(selected) ? ` · ${nodeLabel(selected)}` : ""}</strong></p>
      <dl>
        <RowValue label={t("경과 시각", "Elapsed time")}>{elapsed(selected.at, review.startedAt)}</RowValue>
        {selected.modelId && <RowValue label={t("모델", "Model")}>{selected.modelId}</RowValue>}
        {selected.durationMs !== undefined && <RowValue label={t("호출 시간", "Call duration")}>{duration(selected.durationMs, language)}</RowValue>}
        {selected.evidenceId && <RowValue label={t("증거 ID", "Evidence ID")}><code>{selected.evidenceId.slice(0, 12)}</code></RowValue>}
      </dl>
      {selected.detail && <p className="review-original">{selected.detail}</p>}
      {selected.nodeId && titles.has(selected.nodeId) && <button type="button" onClick={() => inspect(selected.nodeId!)}>{t("노드 상세 보기", "View node details")} <Icon name="chevron" /></button>}
    </ReviewCard>}
  </div>;
}

function EvidenceList({ records }: { records: ReviewEvidence[] }) {
  const t = useText();
  if (!records.length) return <p className="review-muted">{t("저장된 검증 증거가 없어요.", "No verification evidence was recorded.")}</p>;
  return <div className="review-list">{records.map((record) => <div className="review-proof" key={record.id}>
    <dl>
      {record.checks.map((check, index) => <RowValue key={index} label={<code>{check.command}</code>}>
        <Tag tone={check.exitCode == null ? "wait" : check.exitCode === 0 ? "done" : "error"}>{check.exitCode == null ? "—" : `exit ${check.exitCode}`}</Tag>
      </RowValue>)}
      {(record.score !== undefined || record.reviewer) && <RowValue label={t("독립 검토", "Independent review")}>
        {[record.score === undefined ? undefined : t(`${record.score}점`, `${record.score} points`), record.verdict, record.reviewer].filter(Boolean).join(" · ")}
      </RowValue>}
    </dl>
    {record.summary && <p className="review-original">{record.summary}</p>}
    {record.gates.length > 0 && <details><summary>{t("검증 게이트", "Verification gates")}</summary><dl>{record.gates.map((gate) =>
      <RowValue key={gate.id} label={gate.id}>{gate.status}</RowValue>)}</dl></details>}
    <small className="review-muted" title={record.id}>{t("검증 아티팩트", "Evidence artifact")} · <code>{record.id.slice(0, 12)}</code></small>
  </div>)}</div>;
}

export function graphWaits(graph: Row | undefined, run: Row | undefined) {
  const byId = new Map<string, Row>((graph?.nodes ?? []).map((node: Row) => [node.nodeId, node]));
  const waits: { task: string; blockers: { id: string; title: string; kind: string; status: string }[] }[] = [];
  for (const [id] of byId) {
    const status = run?.nodes?.[id]?.status;
    if (!["pending", "queued", "blocked"].includes(status)) continue;
    const blockers = ((graph?.edges ?? []) as Row[]).filter((edge) => edge.to === id && run?.nodes?.[edge.from]?.status !== "completed")
      .map((edge) => ({ id: edge.from, title: nodeTitle(byId.get(edge.from) ?? { nodeId: edge.from }), kind: edge.kind, status: run?.nodes?.[edge.from]?.status }));
    if (blockers.length > 0) waits.push({ task: id, blockers });
  }
  return waits;
}

export function GraphWaitNotice({ graph, run, inspect }: { graph?: Row; run?: Row; inspect: (id: string) => void }) {
  const t = useText();
  const language = useLanguage();
  const waits = graphWaits(graph, run);
  if (!waits.length && run?.status !== "awaiting_input") return null;
  const titles = new Map<string, string>((graph?.nodes ?? []).map((entry: Row) => [entry.nodeId, nodeTitle(entry)]));
  return <details className="review-waits">
    <summary>{run?.status === "awaiting_input" ? t("사용자 입력 대기", "Waiting for user input") : t(`대기하거나 차단된 노드 ${waits.length}개`, `${waits.length} waiting or blocked nodes`)}</summary>
    {run?.status === "awaiting_input" && run?.message && <p>{run.message}</p>}
    {waits.length > 0 && <ul>{waits.map(({ task, blockers }) => <li key={task}>
      <button type="button" onClick={() => inspect(task)}>{titles.get(task) ?? task}</button>
      {blockers.map((blocker) => <small key={`${blocker.id}/${blocker.kind}`}>{blocker.title} · {blocker.kind === "artifact" ? t("산출물", "Artifact") : t("실행 순서", "Execution order")} · {statusLabel(blocker.status, language)}</small>)}
    </li>)}</ul>}
  </details>;
}

function NodeReview({ review, graph, run, node, inspect, controls }: {
  review: RunReview; graph?: Row; run?: Row; node: string; inspect: (id: string) => void; controls: (id: string) => void;
}) {
  const t = useText();
  const language = useLanguage();
  const specs: Row[] = graph?.nodes ?? [];
  const spec = specs.find((entry) => entry.nodeId === node);
  if (!spec) return <p>{t("선택한 노드가 없어요.", "No node is selected.")}</p>;
  const state = run?.nodes?.[node];
  const record = review.node?.id === node && review.node?.generation === state?.generation ? review.node : undefined;
  const status = visibleNodeStatus(state?.status, run?.status);
  const calls = review.calls.filter((call) => call.nodeId === node && (call.generation === undefined || call.generation === state?.generation));
  const evidence = record?.evidence ?? [];
  const knownModels = [...new Set(calls.map((call) => call.modelId).filter(Boolean))];
  const knownTools = [...new Set(evidence.flatMap((entry) => entry.checks.map((check) => check.command)))];
  const related = ((graph?.edges ?? []) as Row[]).filter((edge) => edge.from === node || edge.to === node);
  const waits = graphWaits(graph, run).find((entry) => entry.task === node);
  return <>
    <div className="review-section-heading review-node-select">
      <label>{t("노드 선택", "Select a node")} <select value={node} onChange={(event) => inspect(event.target.value)}>{specs.map((entry) =>
        <option key={entry.nodeId} value={entry.nodeId}>{nodeTitle(entry)}</option>)}</select></label>
      <button type="button" onClick={() => controls(node)}><Icon name="activity" />{t("상세 로그·작업 제어", "Logs & task controls")}</button>
    </div>
    <div className="review-node-grid">
      <div className="review-node-lead review-card">
        <div className="review-section-heading"><small>{spec.nodeId}</small><Tag tone={statusTone(status)}>{statusLabel(status, language)}</Tag></div>
        <h2>{nodeTitle(spec)}</h2>
        {record?.summary && <p className="review-original">{record.summary}</p>}
      </div>
      <ReviewCard title={t("실제 수행 단계", "Recorded steps")} className="review-node-steps">
        {calls.length ? <dl>{calls.map((call) => <RowValue key={call.id} label={t(...categoryNames[call.kind])}>
          {[call.modelId, duration(call.durationMs, language), statusLabel(call.state, language)].filter(Boolean).join(" · ")}
        </RowValue>)}</dl> : <p>{spec.kind === "integrate" && state?.startedAt ? t("로컬 Git 통합", "Local Git integration") : t("기록된 모델 호출이 없어요.", "No model calls were recorded.")}</p>}
        {evidence.length > 0 && <small>{t("검증 증거 저장됨", "Verification evidence saved")}</small>}
      </ReviewCard>
      <ReviewCard title={t("계획의 완료 기준", "Planned completion criteria")} className="review-node-criteria">
        {spec.acceptanceCriteria?.length ? <ul>{spec.acceptanceCriteria.map((criterion: string, index: number) => <li key={index}>{criterion}</li>)}</ul>
          : <p>{t("기록된 기준이 없어요.", "No criteria were recorded.")}</p>}
      </ReviewCard>
      <ReviewCard title={t("검증 증거", "Verification evidence")} className="review-node-evidence"><EvidenceList records={evidence} /></ReviewCard>
      <ReviewCard title={t("모델 · 도구 · 출처", "Models, tools & sources")} className="review-node-observation">
        <dl>
          <RowValue label={t("모델", "Models")}><Tag tone={knownModels.length ? "done" : "wait"}>{knownModels.length ? t("관측", "Recorded") : t("미관측", "Unobserved")}</Tag> {knownModels.join(" · ")}</RowValue>
          <RowValue label={t("도구", "Tools")}><Tag tone={knownTools.length ? "active" : "wait"}>{knownTools.length ? t("부분 관측", "Partially recorded") : t("미관측", "Unobserved")}</Tag> {knownTools.join(" · ")}</RowValue>
          <RowValue label={t("외부 출처", "External sources")}><Tag>{t("미관측", "Unobserved")}</Tag></RowValue>
        </dl>
        <small className="review-muted">{t("모델 내부 도구와 참조 사이트·문서 기록 미수집", "Internal model tools and external references are not collected.")}</small>
      </ReviewCard>
      <ReviewCard title={t("산출물과 연결 관계", "Outputs & dependencies")} className="review-node-context">
        {record?.files.length ? <FileList files={record.files} /> : <p>{t("기록된 산출물 경로가 없어요.", "No output paths were recorded.")}</p>}
        {related.length > 0 && <ul className="review-links">{related.map((edge) => {
          const other = edge.to === node ? edge.from : edge.to;
          const link = specs.find((entry) => entry.nodeId === other);
          return <li key={`${edge.from}/${edge.to}/${edge.kind}`}>
            <button type="button" onClick={() => inspect(other)}><Icon name="chevron" />{link ? nodeTitle(link) : other}</button>
            <small>{edge.to === node ? t("선행", "Predecessor") : t("후속", "Successor")} · {edge.kind === "artifact" ? t("산출물 전달", "Artifact transfer") : t("실행 순서", "Execution order")}</small>
          </li>;
        })}</ul>}
        {waits && <p>{t("선행에서 대기 중", "Waiting for predecessors")} · {waits.blockers.map(({ title }) => title).join(" · ")}</p>}
      </ReviewCard>
    </div>
  </>;
}

function FileList({ files }: { files: string[] }) {
  return <ul className="review-files">{files.map((file) => <li key={file}><Icon name="file" /><code>{file}</code></li>)}</ul>;
}

function Result({ review, graph, select }: { review: RunReview; graph?: Row; select: (view: ReviewView) => void }) {
  const t = useText();
  const language = useLanguage();
  const { result, cost } = review;
  return <>
    <h2>{t("완료 결과", "Run result")}</h2>
    <div className="review-metrics">
      <Metric name={t("최종 상태", "Final status")} value={<Tag tone={statusTone(result.status)}>{statusLabel(result.status, language)}</Tag>} />
      <Metric name={t("노드", "Nodes")} value={graph?.nodes?.length ?? "—"} />
      <Metric name={t("전체 시간", "Elapsed time")} value={<ReviewElapsed start={review.startedAt} end={review.endedAt} />} />
      <Metric name={t("추정 비용", "Estimated cost")} value={USD(cost.usd)} hint={t(`모델 호출 ${cost.calls}회`, `${cost.calls} model calls`)} />
    </div>
    {result.summary && <ReviewCard title={t("실행 결과", "Result summary")}><p className="review-original">{result.summary}</p></ReviewCard>}
    <div className="review-columns">
      <ReviewCard title={t("검증 증거", "Verification evidence")}><EvidenceList records={result.evidence} /></ReviewCard>
      <ReviewCard title={t("완료 산출물", "Delivered outputs")}>
        {result.outputHead && <p>{t("결과 커밋", "Result commit")} <code>{result.outputHead.slice(0, 12)}</code></p>}
        {result.fileBasis === "git" && <small className="review-muted">{t("승인 기준 커밋 대비 실제 변경 경로", "Actual changed paths from the approved base")}</small>}
        {result.files.length ? <FileList files={result.files} /> : <p>{result.fileBasis === "git"
          ? t("변경된 파일이 없어요.", "No files were changed.")
          : t("기록된 산출물 경로가 없어요.", "No output paths were recorded.")}</p>}
        <button type="button" onClick={() => select("cost")}><Icon name="wallet" />{t("비용 상세 보기", "View cost details")}</button>
      </ReviewCard>
    </div>
  </>;
}

function Cost({ review, titles }: { review: RunReview; titles: Map<string, string> }) {
  const t = useText();
  const language = useLanguage();
  const { calls, cost } = review;
  const tokens = calls.filter((call) => call.tokens !== undefined);
  const total = tokens.reduce((sum, call) => sum + (call.tokens ?? 0), 0);
  const priced = cost.pricedCalls;
  const waiting = calls.filter((call) => call.state === "running").length;
  const amount = calls.reduce((sum, call) => call.usd == null ? sum : sum + Math.round(Number(call.usd.toFixed(4)) * 10_000), 0) / 10_000;
  const mismatch = cost.usd != null && USD(amount) !== USD(cost.usd);
  return <>
    <h2>{t("세션 비용", "Session cost")}</h2>
    <div className="review-metrics">
      <Metric name={t("추정 비용", "Estimated cost")} value={USD(cost.usd)} hint={t("표준 API 단가 환산", "Reference API rates")} />
      <Metric name={t("가격 집계 대상", "Priced calls")} value={`${priced} / ${cost.calls}`} />
      <Metric name={t("기록된 총 토큰", "Recorded tokens")} value={tokens.length ? total.toLocaleString(language) : "—"}
        hint={tokens.length < calls.length ? t(`${tokens.length} / ${calls.length}건 기록`, `${tokens.length} / ${calls.length} recorded`) : undefined} />
    </div>
    <ReviewCard title={t("호출 기록", "Model calls")}>
      {calls.length ? <div className="review-table-scroll" tabIndex={0}><table aria-label={t("호출별 비용", "Cost per call")}>
        <thead><tr>{[t("단계", "Phase"), t("작업", "Task"), t("모델", "Model"), t("호출 시간", "Duration"), t("토큰", "Tokens"), t("API 환산 비용 (USD)", "API cost estimate (USD)")].map((title) =>
          <th key={title} scope="col">{title}</th>)}</tr></thead>
        <tbody>{calls.map((call) => <tr key={call.id}>
          <td>{t(...categoryNames[call.kind])}</td><th scope="row">{titles.get(call.nodeId) ?? call.nodeId}{call.state !== "completed" && <small>{statusLabel(call.state, language)}</small>}</th>
          <td>{call.modelId || "—"}</td><td>{duration(call.durationMs, language)}</td><td>{call.tokens?.toLocaleString(language) ?? "—"}</td><td>{USD(call.usd)}</td>
        </tr>)}</tbody>
      </table></div> : <p>{t("기록된 모델 호출이 없어요.", "No model calls have been recorded.")}</p>}
      <p className="review-muted">{t("기록된 토큰을 표준 API 단가로 환산한 추정치예요. 실제 청구액은 제공자에서 확인할 수 있어요.", "Estimates use recorded tokens and reference API rates. Check the provider for actual charges.")}</p>
      {mismatch && <p>{t(`개별 반올림으로 표시값 합계 ${USD(amount)}와 세션 추정 비용 ${USD(cost.usd)}에 차이가 있어요.`,
        `Per-call rounding gives ${USD(amount)} in the table and ${USD(cost.usd)} for the session.`)}</p>}
      {cost.calls > priced + waiting && <p>{t(`사용량 또는 단가를 확인할 수 없는 호출 ${cost.calls - priced - waiting}건을 집계에서 제외했어요.`,
        `Excluded ${cost.calls - priced - waiting} calls with unavailable usage or rates.`)}</p>}
      {waiting > 0 && <p>{t(`사용량 집계 대기 ${waiting}건`, `${waiting} calls awaiting usage data`)}</p>}
    </ReviewCard>
  </>;
}

const priorities = { input: ["확인 필요", "Needs input"], incident: ["실패·복구", "Failure & recovery"], result: ["완료 보고", "Completed report"] } as const;
export function ReportCenter({ reports, read, open, markAll }: {
  reports: ReviewReport[]; read: Set<string>; open: (report: ReviewReport) => void; markAll: () => void;
}) {
  const t = useText();
  const priorityName = (priority: ReviewReport["priority"]) => t(priorities[priority][0], priorities[priority][1]);
  const [filter, setFilter] = useState<"all" | ReviewReport["priority"]>("all");
  const [selectedId, setSelectedId] = useState("");
  const visible = filter === "all" ? reports : reports.filter((report) => report.priority === filter);
  const selected = visible.find((report) => report.id === selectedId) ?? visible[0];
  return <div className="review-columns">
    <section className="review-list">
      <div className="review-section-heading"><h2>{t("보고 센터", "Report center")}</h2><button type="button" onClick={markAll}>{t("모두 읽음", "Mark all read")}</button></div>
      <nav aria-label={t("보고 필터", "Report filters")} className="review-tabs">
        {(["all", "input", "incident", "result"] as const).map((key) => <button type="button" key={key} aria-pressed={filter === key}
          onClick={() => setFilter(key)}>{key === "all" ? t("전체", "All") : priorityName(key)}</button>)}
      </nav>
      {visible.length ? visible.map((report) => <button type="button" className="review-report" key={report.id} aria-pressed={report.id === selected?.id}
        data-priority={report.priority} onClick={() => setSelectedId(report.id)}>
        <strong><Icon name={report.priority === "result" ? "check" : "inbox"} />{shortRequest(report.goal)}</strong>
        <Tag tone={report.priority === "result" ? "done" : report.priority === "input" ? "paused" : "error"}>{priorityName(report.priority)}</Tag>
        {report.text && <small>{report.text}</small>}
        {!read.has(report.id) && <span className="review-muted">{t("읽지 않음", "Unread")}</span>}
      </button>) : <p>{t("표시할 보고가 없어요.", "No reports to display.")}</p>}
    </section>
    {selected && <ReviewCard title={t("보고 상세", "Report details")} className="review-event-detail">
      <Tag tone={selected.priority === "result" ? "done" : "error"}>{priorityName(selected.priority)}</Tag>
      <p><strong>{selected.goal}</strong></p>
      {selected.text && <p className="review-original">{selected.text}</p>}
      <button type="button" onClick={() => open(selected)}><Icon name="chevron" />{selected.priority === "input"
        ? t("확인 요청 보기", "View input request") : selected.priority === "incident" ? t("작업 기록 보기", "View activity") : t("완료 결과 보기", "View result")}</button>
    </ReviewCard>}
  </div>;
}

export function ArenaSummary({ arena }: { arena: ArenaReview }) {
  const t = useText();
  return <section className="review-arena">
    <h3>{t("설계안 비교", "Design comparison")}</h3>
    <p><strong>{t("선택된 안", "Selected proposal")} {arena.selected.toUpperCase()}</strong>{arena.judge ? ` · ${arena.judge}` : ""}</p>
    {arena.reason && <p className="review-original">{arena.reason}</p>}
    {arena.design && <p className="review-original">{arena.design}</p>}
    {arena.candidates.map((candidate) => <details key={candidate.id}>
      <summary>{candidate.id.toUpperCase()} · {candidate.valid ? t("유효", "Valid") : t("검증 실패", "Invalid")}</summary>
      {candidate.design && <p className="review-original">{candidate.design}</p>}
      {candidate.error && <p className="review-original">{candidate.error}</p>}
      {candidate.evidenceId && <small>{t("근거 ID", "Evidence ID")} · {candidate.evidenceId.slice(0, 12)}</small>}
    </details>)}
  </section>;
}

export function ReviewPage({ view, review, error, run, graph, node, select, inspect, controls, reports }: {
  view: ReviewView; review?: RunReview; error?: boolean; run?: Row; graph?: Row; node: string;
  select: (value: ReviewView) => void; inspect: (id: string) => void; controls: (id: string) => void;
  reports: ReactNode;
}) {
  const t = useText();
  const titles = new Map<string, string>((graph?.nodes ?? []).map((entry: Row) => [entry.nodeId, nodeTitle(entry)]));
  return <div className="review-page">
    {view === "reports" ? reports : !review ? <p role="status">{error ? t("실행 기록을 불러올 수 없어요.", "Run review is unavailable.")
      : t("실행 기록을 불러오는 중이에요.", "Loading run review.")}</p>
      : view === "timeline" ? <><Timeline review={review} titles={titles} inspect={inspect} />{review.arena && <ReviewCard title={t("계획 비교 근거", "Plan comparison evidence")}><ArenaSummary arena={review.arena} /></ReviewCard>}</>
      : view === "node" ? <NodeReview review={review} graph={graph} run={run} node={node} inspect={inspect} controls={controls} />
      : view === "result" ? <Result review={review} graph={graph} select={select} />
      : <Cost review={review} titles={titles} />}
  </div>;
}
