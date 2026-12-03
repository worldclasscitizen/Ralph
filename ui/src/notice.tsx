import { type ReactNode, useLayoutEffect, useRef } from "react";
import { useText } from "./locale";

export function RunNotice({ message, fullMessage = message, role, onOpen, children }: {
  message: string;
  fullMessage?: string;
  role?: "status" | "alert";
  onOpen: (message: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className="notice" role={role}>
      <button type="button" className="notice-preview" aria-haspopup="dialog" onClick={() => onOpen(fullMessage)}>
        <span className="notice-ellipsis">{message}</span>
      </button>
      {children}
    </div>
  );
}

export function NoticeDetails({ message, goal, onClose, openRelated }: {
  message: string;
  goal?: string;
  onClose: () => void;
  openRelated?: () => void;
}) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog ref={dialog} className="notice-dialog" aria-labelledby="notice-details-title"
      onClose={onClose} onKeyDown={(event) => event.stopPropagation()}>
      <h2 id="notice-details-title">{t("알림 내용", "Notification details")}</h2>
      {goal && <p className="notice-details-goal">{goal}</p>}
      <div className="notice-full-message" tabIndex={0} autoFocus
        role="region" aria-label={t("전체 메시지", "Full message")}>{message}</div>
      <footer>
        {openRelated && (
          <button type="button" onClick={() => { dialog.current?.close(); openRelated(); }}>
            {t("관련 작업 보기", "Open related work")}
          </button>
        )}
        <button type="button" onClick={() => dialog.current?.close()}>{t("닫기", "Close")}</button>
      </footer>
    </dialog>
  );
}
