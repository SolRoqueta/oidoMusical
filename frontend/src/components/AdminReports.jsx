import { useState, useEffect, useCallback, useRef } from "react";
import { Link } from "react-router-dom";
import { REPORT_REASONS } from "../utils/posts";
import ConfirmDialog from "./ConfirmDialog";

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
  const [loadError, setLoadError] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const headingRef = useRef(null);
  const itemRefs = useRef(new Map());
  // Index of the report to focus after one is removed from the list.
  const pendingFocus = useRef(null);
  const [itemToDelete, setItemToDelete] = useState(null);
  const requestIdRef = useRef(0);

  // Resolves true when the list loaded; a newer request makes the older one a no-op.
  const load = useCallback(async (announce = false) => {
    const requestId = ++requestIdRef.current;
    setRefreshing(true);
    setStatusMsg(announce ? "Actualizando…" : "");
    // A manual refresh/retry starts over: an old Borrar/Descartar error no longer applies.
    if (announce) setError(null);
    try {
      const data = await adminFetch(token, "/admin/reports");
      if (requestId !== requestIdRef.current) return false;
      setReports(data);
      setLoadError(null);
      if (announce) setStatusMsg("Actualizado");
      return true;
    } catch (e) {
      if (requestId !== requestIdRef.current) return false;
      setLoadError(e.message === "Failed to fetch" ? "No se pudieron cargar los reportes. Revisá tu conexión." : e.message);
      setStatusMsg("");
      return false;
    } finally {
      if (requestId === requestIdRef.current) setRefreshing(false);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (pendingFocus.current === null || !reports) return;
    const index = Math.min(pendingFocus.current, reports.length - 1);
    pendingFocus.current = null;
    const next = index >= 0 ? itemRefs.current.get(`${reports[index].targetType}-${reports[index].targetId}`) : null;
    (next || headingRef.current)?.focus();
  }, [reports]);

  // The button stays mounted (and the error visible) until the retry succeeds;
  // then it unmounts, so the focus goes to the heading first.
  const retry = async () => {
    if (refreshing) return;
    if (await load(true)) headingRef.current?.focus();
  };

  // Clear first so repeating the same message is announced again.
  const announce = (msg) => {
    setStatusMsg("");
    setTimeout(() => setStatusMsg(msg), 50);
  };

  const act = async (item, action) => {
    const key = `${item.targetType}-${item.targetId}`;
    setBusyKey(key);
    setError(null);
    try {
      const path = `/admin/reports/${item.targetType}/${item.targetId}`;
      if (action === "delete") await adminFetch(token, `${path}/content`, { method: "DELETE" });
      else await adminFetch(token, `${path}/dismiss`, { method: "POST" });
      announce(action === "delete" ? "Contenido eliminado" : "Reporte descartado");
      setReports((prev) => {
        pendingFocus.current = prev.findIndex((r) => `${r.targetType}-${r.targetId}` === key);
        return prev.filter((r) => `${r.targetType}-${r.targetId}` !== key);
      });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyKey(null);
      // Same render as the list update, so the focus effect above (next report) wins over the dialog's.
      if (action === "delete") setItemToDelete(null);
    }
  };

  return (
    <section className="admin-reports">
      <div className="admin-header">
        <h2 ref={headingRef} tabIndex={-1}>Reportes</h2>
        <button
          type="button"
          className="admin-btn admin-btn-edit"
          onClick={() => !refreshing && load(true)}
          title="Actualizar"
          aria-label="Actualizar reportes"
          aria-busy={refreshing}
          aria-disabled={refreshing || undefined}
        >
          <span aria-hidden="true">↻</span>
        </button>
      </div>
      <p className="sr-only" role="status">{statusMsg}</p>
      <div role="alert">
        {error && <p className="auth-error">{error}</p>}
        {loadError && <p className="auth-error">{loadError}</p>}
      </div>
      {loadError && (
        <button type="button" className="admin-btn admin-btn-edit admin-report-btn" onClick={retry} aria-disabled={refreshing || undefined}>
          {refreshing ? "Reintentando…" : "Reintentar"}
        </button>
      )}
      {reports === null && !loadError && <p className="status loading">Cargando reportes...</p>}
      {reports?.length === 0 && <p className="status">No hay reportes pendientes.</p>}
      {reports?.length > 0 && (
        <ul className="admin-report-list">
          {reports.map((item) => {
            const key = `${item.targetType}-${item.targetId}`;
            return (
              <li
                key={key}
                className="admin-report-item"
                tabIndex={-1}
                ref={(el) => {
                  if (el) itemRefs.current.set(key, el);
                  else itemRefs.current.delete(key);
                }}
              >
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
                    onClick={() => setItemToDelete(item)}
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
      <ConfirmDialog
        open={!!itemToDelete}
        title={itemToDelete?.targetType === "post" ? "¿Borrar la publicación?" : "¿Borrar el comentario?"}
        message="No se puede deshacer."
        confirmLabel="Borrar"
        destructive
        busy={!!itemToDelete && busyKey === `${itemToDelete.targetType}-${itemToDelete.targetId}`}
        onConfirm={() => act(itemToDelete, "delete")}
        onCancel={() => setItemToDelete(null)}
        returnFocusRef={headingRef}
      />
    </section>
  );
}
