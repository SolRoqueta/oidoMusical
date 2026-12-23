import { useState, useEffect, useCallback } from "react";
import { Link } from "react-router-dom";
import { REPORT_REASONS } from "../utils/posts";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

async function adminFetch(token, path, options = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Error del servidor");
  return data;
}

// Admin queue of reported posts and comments: delete the content or dismiss the reports.
export default function AdminReports({ token }) {
  const [reports, setReports] = useState(null);
  const [error, setError] = useState(null);
  const [busyKey, setBusyKey] = useState(null);

  const load = useCallback(async () => {
    try {
      setReports(await adminFetch(token, "/admin/reports"));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (item, action) => {
    const what = item.targetType === "post" ? "la publicación" : "el comentario";
    if (action === "delete" && !confirm(`¿Borrar ${what}? No se puede deshacer.`)) return;
    const key = `${item.targetType}-${item.targetId}`;
    setBusyKey(key);
    setError(null);
    try {
      const path = `/admin/reports/${item.targetType}/${item.targetId}`;
      if (action === "delete") await adminFetch(token, `${path}/content`, { method: "DELETE" });
      else await adminFetch(token, `${path}/dismiss`, { method: "POST" });
      setReports((prev) => prev.filter((r) => `${r.targetType}-${r.targetId}` !== key));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="admin-reports">
      <div className="admin-header">
        <h2>Reportes</h2>
        <button className="admin-btn admin-btn-edit" onClick={load} title="Actualizar">↻</button>
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {reports === null && !error && <p className="status loading">Cargando reportes...</p>}
      {reports?.length === 0 && <p className="status">No hay reportes pendientes.</p>}
      {reports?.length > 0 && (
        <ul className="admin-report-list">
          {reports.map((item) => {
            const key = `${item.targetType}-${item.targetId}`;
            return (
              <li key={key} className="admin-report-item">
                <div className="admin-report-head">
                  <span className="admin-report-type">
                    {item.targetType === "post" ? "Publicación" : "Comentario"}
                  </span>
                  <span>
                    de <Link to={`/admin/user/${item.content.author.id}`}>{item.content.author.username}</Link>
                  </span>
                  <span className="admin-report-count">
                    {item.count} {item.count === 1 ? "reporte" : "reportes"}
                  </span>
                  {item.hidden && <span className="admin-report-hidden">Oculto</span>}
                </div>
                {item.targetType === "post" && <p className="admin-report-summary">{item.content.summary}</p>}
                {item.content.text ? (
                  <p className="admin-report-text">“{item.content.text}”</p>
                ) : (
                  <p className="admin-report-text admin-report-empty">(sin comentario)</p>
                )}
                <p className="admin-report-reasons">
                  {REPORT_REASONS.filter((r) => item.reasons[r.value] > 0)
                    .map((r) => `${r.label}: ${item.reasons[r.value]}`)
                    .join(" · ")}
                </p>
                <div className="admin-report-actions">
                  <button
                    className="admin-btn admin-btn-delete admin-report-btn"
                    onClick={() => act(item, "delete")}
                    disabled={busyKey === key}
                  >
                    Borrar contenido
                  </button>
                  <button
                    className="admin-btn admin-btn-cancel admin-report-btn"
                    onClick={() => act(item, "dismiss")}
                    disabled={busyKey === key}
                  >
                    Descartar reportes
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
