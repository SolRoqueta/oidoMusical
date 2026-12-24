import { useState } from "react";
import { REPORT_REASONS } from "../utils/posts";

// "Reportar" link that opens a reason picker; `onReport(reason)` sends it.
export default function ReportButton({ onReport, what = "publicación" }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(REPORT_REASONS[0].value);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(null);
  const [error, setError] = useState(null);

  const handleSend = async () => {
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

  // Always the first child, so the live region stays mounted across the three views.
  const status = (
    <span role="status" className={done ? "report-done" : "sr-only"}>{done || ""}</span>
  );

  if (done) return <>{status}</>;

  if (!open) {
    return (
      <>
        {status}
        <button
          className="report-toggle"
          onClick={() => setOpen(true)}
          title={`Reportar ${what}`}
          aria-label={`Reportar ${what}`}
        >
          Reportar
        </button>
      </>
    );
  }

  return (
    <>
      {status}
      <span className="report-form">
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
        <button className="report-toggle report-send" onClick={handleSend} disabled={sending}>
          {sending ? "Enviando..." : "Enviar"}
        </button>
        <button className="report-toggle" onClick={() => setOpen(false)} disabled={sending}>
          Cancelar
        </button>
        <span role="alert" className={error ? "status error report-error" : "sr-only"}>{error || ""}</span>
      </span>
    </>
  );
}
