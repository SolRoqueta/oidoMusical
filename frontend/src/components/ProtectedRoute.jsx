import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { savePostLoginRedirect } from "../utils/redirect";

export default function ProtectedRoute({ children }) {
  const { user, loading, authUnreachable, retryAuth, logout } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="auth-page">
        <p className="status loading" role="status">Cargando...</p>
      </div>
    );
  }

  // Signed in, but the server can't be reached right now: don't drop the session.
  if (!user && authUnreachable) {
    return (
      <div className="auth-page">
        <div className="auth-card" role="alert">
          <h2 className="auth-title">No pudimos conectarnos</h2>
          <p className="auth-subtitle">
            El servidor puede estar arrancando o te quedaste sin conexión. Tu sesión sigue guardada.
          </p>
          <div className="publish-actions">
            <button className="btn btn-record" onClick={retryAuth}>Reintentar</button>
            <button className="btn-publish-cancel" onClick={logout}>Cerrar sesión</button>
          </div>
        </div>
      </div>
    );
  }

  if (!user) {
    // An invite link opened while logged out: come back to it after logging in.
    if (location.pathname.startsWith("/invite/")) {
      savePostLoginRedirect(location.pathname);
    }
    return <Navigate to="/login" replace />;
  }

  return children;
}
