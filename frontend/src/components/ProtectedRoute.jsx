import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { savePostLoginRedirect } from "../utils/redirect";

export default function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="auth-page">
        <p className="status loading">Cargando...</p>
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
