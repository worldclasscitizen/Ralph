import { useRef, useState } from "react";
import type { Decision } from "../../src/dashboard/decision-result";
import { useText } from "./locale";
import { ArenaSummary } from "./run-review";

export type DecisionAction =
  | { kind: "question"; questionId: string; answers: Record<string, string> }
  | { kind: "plan" | "final"; token: string };

export function DecisionPanel({ decision, hidden, dismiss, submit, readChanges }: {
  decision: Decision;
  hidden: boolean;
  dismiss: () => void;
  submit: (action: DecisionAction) => Promise<void>;
  readChanges: () => Promise<string>;
}) {
  const t = useText();
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [custom, setCustom] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [changes, setChanges] = useState<string>();
  const [loadingChanges, setLoadingChanges] = useState(false);
  const submitting = useRef(false);
  const title = decision.kind === "plan" ? t("계획을 검토해 주세요", "Review the plan")
    : decision.kind === "final" ? t("최종 결과를 반영할까요?", "Apply the final result?")
    : decision.question.questions[0]?.prompt;
  const questions = decision.kind === "question" ? decision.question.questions : [];
  const answers = Object.fromEntries(questions.flatMap((question) => {
    const answer = (!question.options?.length || custom[question.id] ? drafts[question.id] : choices[question.id])?.trim();
    return answer ? [[question.id, answer]] : [];
  }));
  const missing = questions.some((question) => question.required && !answers[question.id]);
  async function confirm() {
    if (submitting.current || missing) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await submit(decision.kind === "question"
        ? { kind: "question", questionId: decision.question.id, answers }
        : { kind: decision.kind, token: decision.token });
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  async function showChanges() {
    if (changes !== undefined) {
      setChanges(undefined);
      return;
    }
    setLoadingChanges(true);
    setError("");
    try {
      setChanges(await readChanges());
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      setLoadingChanges(false);
    }
  }
  return <aside className="decision-panel" hidden={hidden} aria-label={t("확인 요청", "Confirmation request")}>
    <form onSubmit={(event) => { event.preventDefault(); void confirm(); }}>
      <div className="decision-scroll">
        <div className="decision-kind">{decision.kind === "plan" ? t("실행 승인", "Plan approval")
          : decision.kind === "final" ? t("최종 승인", "Final approval") : t("추가 질문", "Question")}</div>
        <h2>{title}</h2>
        <p className="decision-intro">{decision.kind === "plan" ? t("승인하면 이 계획으로 작업을 시작해요.", "Approve to start work on this plan.")
          : decision.kind === "final" ? t("검증을 마쳤어요. 변경 내용을 확인해 주세요.", "Verification is complete. Review the changes.")
          : t("답변을 반영해 계획을 이어서 만들어요.", "Ralph will use your answer to continue planning.")}</p>
        <div className="decision-content">
          {decision.kind === "plan" && <>
            <h3>{t("실행 계획", "Execution plan")}</h3>
            <dl className="decision-summary">
              <dt>{t("작업 범위", "Scope")}</dt>
              <dd>{decision.scope.length ? decision.scope.join(" · ") : t("읽기 전용", "Read only")}</dd>
              {decision.workers > 0 && <>
                <dt>{t("실행 순서", "Sequence")}</dt>
                <dd>{t(`작업 ${decision.workers}개를 마친 뒤 통합하고 검증해요.`, `Integrate and verify after ${decision.workers} tasks.`)}</dd>
              </>}
              <dt>{t("검증 항목", "Checks")}</dt>
              <dd>{decision.checks.length ? <details className="decision-checks">
                <summary>{t(`검증 명령 ${decision.checks.length}개`, `${decision.checks.length} check commands`)}</summary>
                {decision.checks.map((check) => <code key={check}>{check}</code>)}
              </details> : t("별도 명령 없음", "No commands")}</dd>
              {decision.models.length > 0 && <>
                <dt>{t("모델 후보", "Model candidates")}</dt><dd>{decision.models.join(" · ")}</dd>
              </>}
            </dl>
            {decision.arena && <ArenaSummary arena={decision.arena} />}
            <p className="decision-hint">{t("그래프의 노드를 누르면 작업 내용과 완료 기준을 볼 수 있어요.", "Select a node to see what it will do and how it will be checked.")}</p>
          </>}
          {decision.kind === "final" && <>
            <div className="decision-verified">{t(`검증 ${decision.checks}개 통과`, `${decision.checks} checks passed`)}</div>
            <h3>{t(`변경된 파일 ${decision.files.length}개`, `${decision.files.length} changed files`)}</h3>
            <ul className="decision-files">
              {decision.files.map((file) => <li key={file.path}>
                <span>{file.status === "A" ? t("추가", "Added") : file.status === "D" ? t("삭제", "Deleted") : t("수정", "Modified")}</span>
                <code>{file.path}</code>
              </li>)}
            </ul>
            <button type="button" className="decision-secondary" onClick={() => void showChanges()} disabled={loadingChanges} aria-expanded={changes !== undefined}>
              {loadingChanges ? t("불러오는 중…", "Loading…") : changes === undefined ? t("변경 내용 보기", "View changes") : t("변경 내용 닫기", "Hide changes")}
            </button>
            {changes !== undefined && <pre className="decision-diff" tabIndex={0}>{changes || t("표시할 변경 내용이 없어요.", "No changes to display.")}</pre>}
            <p className="decision-hint">{t("승인하면 검증한 변경을 작업 브랜치에 반영해요.", "Approval applies the verified changes to the working branch.")}</p>
          </>}
          {questions.map((question, index) => {
            const showChoices = Boolean(question.options?.length) && !custom[question.id];
            return <fieldset key={question.id} className="decision-question" disabled={busy}>
              {index > 0 && <legend>{question.prompt}</legend>}
              {showChoices ? <div className="decision-options">
                {question.options!.map((option, i) => <label key={i} className="decision-option" data-selected={choices[question.id] === option}>
                  <input type="radio" name={question.id} checked={choices[question.id] === option}
                    onChange={() => setChoices((current) => ({ ...current, [question.id]: option }))} />
                  <span className="decision-number" aria-hidden="true">{i + 1}</span>
                  <span>{option}</span>
                  {choices[question.id] === option && <small aria-hidden="true">{t("선택", "Selected")}</small>}
                </label>)}
              </div> : <label className="decision-input">
                <span>{t("답변", "Answer")}</span>
                <textarea value={drafts[question.id] ?? ""} maxLength={4000} required={question.required}
                  onChange={(event) => setDrafts((current) => ({ ...current, [question.id]: event.target.value }))} />
              </label>}
              {Boolean(question.options?.length) && <button type="button" className="decision-secondary"
                onClick={() => setCustom((current) => ({ ...current, [question.id]: !current[question.id] }))}>
                {showChoices ? t("직접 답변 입력", "Write an answer") : t("선택지 보기", "Show choices")}
              </button>}
            </fieldset>;
          })}
          {decision.kind === "question" && <p className="decision-hint">{t("실행은 다음 계획을 승인한 뒤 시작해요.", "Work starts after you approve the next plan.")}</p>}
          {error && <p role="alert" className="decision-error">{error}</p>}
        </div>
      </div>
      <div className="decision-actions">
        <button type="button" className="decision-secondary" onClick={dismiss} disabled={busy}>{t("나중에", "Later")}</button>
        <button type="submit" className="decision-primary" disabled={busy || missing}>
          {busy ? t("처리 중…", "Working…") : decision.kind === "plan" ? t("승인하고 시작", "Approve and start")
            : decision.kind === "final" ? t("승인하고 반영", "Approve and apply") : t("답변 보내기", "Send answer")}
        </button>
      </div>
    </form>
  </aside>;
}
