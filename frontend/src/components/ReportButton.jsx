import { useState, useEffect, useId, useRef } from "react";
import { REPORT_REASONS } from "../utils/posts";

// "Reportar" link that opens a reason picker; `onReport(reason)` sends it.
export default function ReportButton({ onReport, what = "publicación" }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(REPORT_REASONS[0].value);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(null);
  const [error, setError] = useState(null);
  const formId = useId();
  const toggleRef = useRef(null);
  const doneRef = useRef(null);

  // The toggle and the form are gone once the report is sent: focus the confirmation.
  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  const close = () => {
    setOpen(false);
    setError(null);
    toggleRef.current?.focus();
  };

  const handleSend = async () => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      const data = await onReport(reason);
      setDone(data.message || "Reporte enviado");
      setOpen(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  if (done) {
    return (
      <span ref={doneRef} tabIndex={-1} className="report-done">{done}</span>
    );
  }

  return (
    <>
      <button
        ref={toggleRef}
        type="button"
        className="report-toggle"
        onClick={() => {
          if (sending) return;
          if (open) close();
          else setOpen(true);
        }}
        title={`Reportar ${what}`}
        aria-label={`Reportar ${what}`}
        aria-expanded={open}
        aria-controls={open ? formId : undefined}
        aria-disabled={sending ? "true" : undefined}
      >
        Reportar
      </button>
      {open && (
        <span className="report-form" id={formId}>
          <select
            className="report-select"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={sending}
            aria-label="Motivo del reporte"
          >
            {REPORT_REASONS.map((r) => (
              <option key={r.value} value={r.value}>{r.label}</option>
            ))}
          </select>
          {/* aria-disabled (not disabled) keeps focus on Enviar while the report is sent. */}
          <button
            type="button"
            className="report-toggle report-send"
            onClick={handleSend}
            aria-disabled={sending ? "true" : undefined}
          >
            {sending ? "Enviando..." : "Enviar"}
          </button>
          <button type="button" className="report-toggle" onClick={close} disabled={sending}>
            Cancelar
          </button>
        </span>
      )}
      <span role="alert" className={error ? "status error report-error" : "sr-only"}>{error || ""}</span>
    </>
  );
}
