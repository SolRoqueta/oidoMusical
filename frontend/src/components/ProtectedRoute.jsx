import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { savePostLoginRedirect } from "../utils/redirect";

export default function ProtectedRoute({ children }) {
  const { user, loading, authError, retryAuth } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="auth-page">
        <p className="status loading" role="status">Cargando...</p>
      </div>
    );
  }

  // The session could not be checked (network/server down): keep it and offer a retry
  // instead of sending the user to the login.
  if (!user && authError) {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <p className="auth-error" role="alert">
            No pudimos conectar con el servidor. Revisá tu conexión o esperá unos segundos.
          </p>
          <button type="button" className="auth-retry" onClick={retryAuth}>
            Reintentar
          </button>
        </div>
      </div>
    );
  }

  if (!user) {
    // An invite link opened while logged out: come back to it after logging in.
    if (location.pathname.startsWith("/invite/") || location.pathname.startsWith("/room-invite/")) {
      savePostLoginRedirect(location.pathname);
    }
    return <Navigate to="/login" replace />;
  }

  return children;
}
