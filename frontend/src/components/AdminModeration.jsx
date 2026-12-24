import { useState, useEffect, useCallback } from "react";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

const FIELD_LABELS = { username: "Nombre de usuario", bio: "Bio", comment: "Comentario" };

const CATEGORY_LABELS = {
  insults: "insultos",
  sexual: "sexual",
  violence: "violencia",
  hate: "discriminación",
  drugs: "drogas",
  politics: "política",
  unsafe: "contenido no apto",
};

function decisionLabel(item) {
  if (item.decision === "blocked") return `Bloqueado: ${CATEGORY_LABELS[item.category] || item.category}`;
  if (item.decision === "unchecked") return "Sin revisar (Claude no respondió)";
  if (item.decision === "rejected") return "Rechazado (Claude no respondió)";
  return "Aprobado";
}

// Latest decisions of the Claude moderation, to spot false positives and texts it couldn't check.
export default function AdminModeration({ token }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [showApproved, setShowApproved] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/admin/moderation-log${showApproved ? "?include_ok=true" : ""}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Error del servidor");
      setItems(data);
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [token, showApproved]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section className="admin-reports">
      <div className="admin-header">
        <h2>Moderación con Claude</h2>
        <button className="admin-btn admin-btn-edit" onClick={load} title="Actualizar">↻</button>
      </div>
      <label className="admin-moderation-toggle">
        <input type="checkbox" checked={showApproved} onChange={(e) => setShowApproved(e.target.checked)} />
        Mostrar también los aprobados
      </label>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {items === null && !error && <p className="status loading">Cargando decisiones...</p>}
      {items?.length === 0 && <p className="status">No hay decisiones para revisar.</p>}
      {items?.length > 0 && (
        <ul className="admin-report-list">
          {items.map((item) => (
            <li key={item.id} className="admin-report-item">
              <div className="admin-report-head">
                <span className="admin-report-type">{FIELD_LABELS[item.field] || item.field}</span>
                <span className={item.decision === "ok" ? "admin-report-reasons" : "admin-report-hidden"}>
                  {decisionLabel(item)}
                </span>
                <span className="admin-report-count">
                  {new Date(item.timestamp).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" })}
                </span>
              </div>
              {item.text ? (
                <p className="admin-report-text">“{item.text}”</p>
              ) : (
                <p className="admin-report-text admin-report-empty">(no se guarda el texto de los aprobados)</p>
              )}
              <p className="admin-report-reasons">{item.latencyMs} ms</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
