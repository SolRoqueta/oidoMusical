import { useState, useEffect, useCallback, useRef } from "react";
import { Link } from "react-router-dom";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

const limitText = (limit) => (limit ? limit : "sin límite");

// Today's ACRCloud usage (Argentine day) against the app's limits, and who used it the most.
export default function AdminRecognitionUsage({ token }) {
  const [usage, setUsage] = useState(null);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const headingRef = useRef(null);

  const load = useCallback(async (announce = false) => {
    setRefreshing(true);
    if (announce) setStatusMsg("Actualizando…");
    try {
      const res = await fetch(`${API_URL}/admin/recognition-usage`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Error al cargar el uso del reconocedor");
      setUsage(data);
      setError(null);
      if (announce) setStatusMsg("Actualizado");
    } catch (e) {
      setError(e.message === "Failed to fetch" ? "No se pudo cargar el uso del reconocedor. Revisá tu conexión." : e.message);
      setStatusMsg("");
    } finally {
      setRefreshing(false);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  const retry = () => {
    headingRef.current?.focus();
    load(true);
  };

  return (
    <section className="admin-usage">
      <div className="admin-header">
        <h2 ref={headingRef} tabIndex={-1}>Reconocimientos de hoy</h2>
        <button type="button" className="admin-btn admin-btn-edit" onClick={() => load(true)} aria-busy={refreshing} title="Actualizar" aria-label="Actualizar reconocimientos de hoy">
          <span aria-hidden="true">↻</span>
        </button>
      </div>
      <p className="sr-only" role="status">{statusMsg}</p>
      <div role="alert">{error && <p className="auth-error">{error}</p>}</div>
      {error && (
        <button type="button" className="admin-btn admin-btn-edit admin-report-btn" onClick={retry} disabled={refreshing}>
          Reintentar
        </button>
      )}
      {usage === null && !error && <p className="status loading">Cargando uso…</p>}
      {usage && (
        <>
          <p className="admin-usage-total">
            <strong>{usage.total}</strong> de {limitText(usage.dailyLimit)}
          </p>
          <p className="admin-usage-limits">
            Por usuario: {limitText(usage.userHourlyLimit)} por hora, {limitText(usage.userDailyLimit)} por día
          </p>
          {usage.topUsers.length > 0 && (
            <ol className="admin-usage-users">
              {usage.topUsers.map((u) => (
                <li key={u.id}>
                  {u.username ? <Link to={`/admin/user/${u.id}`}>{u.username}</Link> : <span>Usuario eliminado</span>}
                  <span className="admin-usage-count">{u.count}</span>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}
