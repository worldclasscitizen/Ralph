import { useLayoutEffect, useRef } from "react";
import type { SessionDeletion } from "../../src/dashboard/session-deletion-result";
import { useText } from "./locale";
import { Icon } from "./presentation";

const providerNames: Record<string, [string, string]> = {
  "codex-builtin": ["Codex 로컬 작업 기록", "Local Codex work history"],
  "claude-code-builtin": ["Claude 작업 기록", "Claude work history"],
  "antigravity-builtin": ["Gemini 구독제", "Gemini subscription"],
  "gemini-cli-builtin": ["Gemini CLI", "Gemini CLI"],
  "openai-api": ["OpenAI API", "OpenAI API"],
  "anthropic-api": ["Claude API", "Claude API"],
  "gemini-api": ["Gemini API", "Gemini API"],
  "deepseek-api": ["DeepSeek API", "DeepSeek API"],
  "zai-general-api": ["GLM API", "GLM API"],
  "zai-coding-plan": ["GLM API", "GLM API"],
};

export function DeleteSessionDialog({ goal, busy, error, close, confirm }: {
  goal: string;
  busy: boolean;
  error: string;
  close: () => void;
  confirm: () => void;
}) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog className="session-delete-dialog" ref={dialog} aria-labelledby="delete-session-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
      <h2 id="delete-session-title">{t("세션을 삭제할까요?", "Delete this session?")}</h2>
      <p className="delete-session-goal">{goal}</p>
      <div className="delete-session-scope">
        <section>
          <h3>{t("이 Mac의 Ralph 기록", "Ralph records on this device")}</h3>
          <p>{t("실행 로그와 노드 기록, 임시 작업 파일이 삭제됩니다.", "Run logs, task records, and temporary work files will be deleted.")}</p>
        </section>
        <section>
          <h3>{t("연결된 AI 기록", "Connected AI history")}</h3>
          <p>{t("삭제할 수 있는 기록은 함께 지웁니다.", "History Ralph can delete will be removed too.")}</p>
          <p>{t("공급자 확인이 필요한 기록은 삭제 결과에 표시합니다.", "The receipt shows which records need provider confirmation.")}</p>
        </section>
      </div>
      <div className="delete-session-warning">
        <Icon name="session-warning" />
        {t("삭제한 세션은 복구할 수 없어요.", "Deleted sessions can’t be recovered.")}
      </div>
      {error && <p className="delete-session-error" role="alert">{error}</p>}
      <div className="delete-session-actions">
        <button autoFocus onClick={close} disabled={busy}>{t("취소", "Cancel")}</button>
        <button className="delete-session-confirm" onClick={confirm} disabled={busy}>
          <Icon name="session-trash" />
          {busy ? t("삭제 중…", "Deleting…") : t("세션 삭제", "Delete session")}
        </button>
      </div>
    </dialog>
  );
}

export function SessionDeletionReceipt({ receipt, close }: { receipt: SessionDeletion; close: () => void }) {
  const t = useText();
  const statuses = {
    deleted: t("삭제됨", "Deleted"),
    transient: t("저장된 세션 없음", "No saved session"),
    unverified: t("삭제를 확인할 수 없음", "Couldn’t confirm deletion"),
    provider_required: t("공급자 확인 필요", "Check with provider"),
  };
  return (
    <section className="session-deletion-receipt" aria-labelledby="deletion-receipt-title">
      <div role="status">
        <h2 id="deletion-receipt-title"><span className="lamp" data-tone="done" />
          {t("Ralph 세션을 삭제했어요", "Ralph session deleted")}
        </h2>
        <p>{t("AI 기록은 연결별로 확인할 수 있어요.", "See the AI history result for each connection.")}</p>
      </div>
      <dl>
        <div><dt>{t("이 Mac의 Ralph 기록", "Ralph records on this device")}</dt>
          <dd data-tone="done">{statuses.deleted}</dd></div>
        {receipt.providers.map(({ connectionId, adapter, status }) => {
          const names = adapter && providerNames[adapter];
          const name = names ? t(...names) : connectionId === "legacy"
            ? t("이전 버전의 AI 기록", "Legacy AI history") : connectionId;
          return <div key={connectionId}>
            <dt title={connectionId}>{name}</dt>
            <dd data-tone={status === "deleted" || status === "transient" ? "done" : "paused"}>
              {statuses[status]}
            </dd>
          </div>;
        })}
      </dl>
      <div className="delete-session-actions">
        <button onClick={close}>{t("확인", "Done")}</button>
      </div>
    </section>
  );
}
