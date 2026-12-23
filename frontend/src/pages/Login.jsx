import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { GoogleLogin } from "@react-oauth/google";
import { useAuth } from "../context/AuthContext";
import { consumePostLoginRedirect, peekPostLoginRedirect } from "../utils/redirect";

export default function Login() {
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const { user, loginWithGoogle, backendReady } = useAuth();
  const navigate = useNavigate();
  const [pendingInvite] = useState(() => peekPostLoginRedirect()?.startsWith("/invite/") ?? false);

  // Once logged in (just now, or already), go back to the page that sent us here, if any.
  useEffect(() => {
    if (user) navigate(consumePostLoginRedirect(), { replace: true });
  }, [user, navigate]);

  const handleGoogleSuccess = async (credentialResponse) => {
    setError(null);
    setSubmitting(true);
    try {
      await loginWithGoogle(credentialResponse.credential);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleError = () => {
    setError("No pudimos iniciar sesión con Google. Probá de nuevo.");
  };

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-logo">
          <svg viewBox="0 0 24 24" width="40" height="40" fill="currentColor">
            <path d="M12 3v10.55A4 4 0 1014 17V7h4V3h-6z" />
          </svg>
        </div>
        <h2 className="auth-title">OidoMusical</h2>
        <p className="auth-subtitle">
          Tarareá una canción y descubrí cuál es. Después, jugá a adivinar canciones con tus amigos.
        </p>

        {pendingInvite && (
          <p className="auth-invite-hint">Iniciá sesión para ver la invitación de tu amigo.</p>
        )}

        {!backendReady && (
          <p className="auth-loading">Conectando con el servidor...</p>
        )}

        {error && <p className="auth-error">{error}</p>}

        <div className="google-login-wrapper">
          {submitting ? (
            <p className="auth-loading">Iniciando sesión...</p>
          ) : (
            <GoogleLogin
              onSuccess={handleGoogleSuccess}
              onError={handleGoogleError}
              theme="outline"
              size="large"
              text="signin_with"
              shape="rectangular"
              width="300"
            />
          )}
        </div>
        <p className="auth-footnote">Entrás con tu cuenta de Google, sin crear otra contraseña.</p>
      </div>
    </div>
  );
}
