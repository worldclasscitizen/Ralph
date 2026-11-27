import { useEffect, useRef } from "react";
import { useText } from "./locale";
import { Icon } from "./presentation";

export type SessionCost = {
  calls: number;
  pricedCalls: number;
  inFlight: number;
  usd: number | null;
  rows: Array<{
    connectionId: string; modelId: string; calls: number; pricedCalls: number;
    usd: number | null; source?: string;
  }>;
};

const providerNames: Record<string, [string, string]> = {
  "openai:codex-login": ["Codex 구독제", "Codex subscription"],
  "openai:api": ["OpenAI API", "OpenAI API"],
  "anthropic:claude-login": ["Claude 구독제", "Claude subscription"],
  "anthropic:api": ["Claude API", "Claude API"],
  "google:antigravity-login": ["Gemini 구독제", "Gemini subscription"],
  "google:gemini-cli-login": ["Gemini CLI", "Gemini CLI"],
  "google:api": ["Gemini API", "Gemini API"],
  "zai:general": ["GLM API", "GLM API"],
  "zai:coding-plan": ["GLM 코딩 플랜", "GLM Coding Plan"],
  "deepseek:api": ["DeepSeek API", "DeepSeek API"],
};

function dollars(value: number) {
  return value > 0 && value < .0001 ? "<$0.0001" : `$${value.toFixed(4)}`;
}

export function SessionCostButton({ cost, open, toggle }: {
  cost?: SessionCost; open: boolean; toggle: () => void;
}) {
  const t = useText();
  const partial = cost && cost.pricedCalls > 0 && cost.pricedCalls < cost.calls;
  return (
    <button type="button" className="session-cost-button" id="session-cost-button"
      aria-expanded={open} aria-controls="session-cost-popover" onClick={toggle}>
      <span>{t("API 환산 비용", "API cost estimate")}</span>
      <b>{cost?.usd != null ? dollars(cost.usd) : t("미확인", "Unavailable")}</b>
      {partial && <small>{t("일부", "Partial")}</small>}
      <Icon name="cost-chevron" />
    </button>
  );
}

export function SessionCostPopover({ cost, close }: { cost?: SessionCost; close: () => void }) {
  const t = useText();
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { button.current?.focus(); }, []);
  return (
    <section className="popover session-cost-popover" id="session-cost-popover"
      aria-labelledby="session-cost-heading">
      <div className="session-cost-heading">
        <h2 id="session-cost-heading">{t("API 환산 비용", "API cost estimate")}</h2>
        <button ref={button} type="button" className="icon-button session-cost-close"
          aria-label={t("비용 내역 닫기", "Close cost breakdown")}
          onClick={() => { close(); document.getElementById("session-cost-button")?.focus(); }}>
          <Icon name="cost-close" />
        </button>
      </div>
      <div className="session-cost-total">
        <strong>{cost?.usd != null ? dollars(cost.usd) : t("미확인", "Unavailable")}</strong>
        {cost && cost.calls > 0 && (
          <small data-partial={cost.pricedCalls < cost.calls}>
            {t(`${cost.pricedCalls} / ${cost.calls}건 반영`, `${cost.pricedCalls} / ${cost.calls} calls included`)}
          </small>
        )}
      </div>
      {cost?.rows.length ? (
        <ul aria-label={t("모델별 내역", "Estimate by model")}>
          {cost.rows.map((row) => {
            const [ko, en] = providerNames[row.connectionId] ?? [row.connectionId, row.connectionId];
            return (
              <li key={JSON.stringify([row.connectionId, row.modelId])}>
                <span className="session-cost-dot" data-provider={row.connectionId.split(":")[0]} />
                <span className="session-cost-name"><b>{t(ko, en)}</b><small>{row.modelId}</small></span>
                <span className="session-cost-row-total">
                  <b>{row.usd != null ? dollars(row.usd) : t("미확인", "Unavailable")}</b>
                  <small>{t(`${row.pricedCalls} / ${row.calls}건`, `${row.pricedCalls} / ${row.calls} calls`)}</small>
                </span>
              </li>
            );
          })}
        </ul>
      ) : <p>{t("아직 기록된 모델 호출이 없어요.", "No model calls have been recorded.")}</p>}
      <footer>
        <p>{t("기록된 토큰과 표준 API 단가 기준 · 실제 청구액은 별도", "Recorded tokens at reference API rates. Actual charges may differ.")}</p>
        {cost && cost.pricedCalls + cost.inFlight < cost.calls && (
          <p>{t(`${cost.calls - cost.pricedCalls - cost.inFlight}건은 단가 또는 사용량 미확인으로 제외`,
            `${cost.calls - cost.pricedCalls - cost.inFlight} calls excluded because usage or pricing is unknown.`)}</p>
        )}
        {cost && cost.inFlight > 0 && <p>{t(`${cost.inFlight}건은 사용량 집계 대기 중`, `${cost.inFlight} calls awaiting usage data.`)}</p>}
      </footer>
    </section>
  );
}
