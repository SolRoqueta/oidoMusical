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

  if (done) return <span className="report-done">{done}</span>;

  if (!open) {
    return (
      <button className="report-toggle" onClick={() => setOpen(true)} title={`Reportar ${what}`}>
        Reportar
      </button>
    );
  }

  return (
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
      {error && <span className="status error report-error">{error}</span>}
    </span>
  );
}
