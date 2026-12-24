import { useState, useEffect, useCallback } from "react";
import { Link } from "react-router-dom";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

const limitText = (limit) => (limit ? limit : "sin límite");

// Today's ACRCloud usage (Argentine day) against the app's limits, and who used it the most.
export default function AdminRecognitionUsage({ token }) {
  const [usage, setUsage] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/admin/recognition-usage`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Error al cargar el uso del reconocedor");
      setUsage(data);
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section className="admin-usage">
      <div className="admin-header">
        <h2>Reconocimientos de hoy</h2>
        <button className="admin-btn admin-btn-edit" onClick={load} title="Actualizar">↻</button>
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {usage === null && !error && <p className="status loading">Cargando uso...</p>}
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
