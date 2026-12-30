import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { GoogleLogin } from "@react-oauth/google";
import { useAuth } from "../context/useAuth";
import { consumePostLoginRedirect, peekPostLoginRedirect } from "../utils/redirect";

export default function Login() {
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const { user, loginWithGoogle, backendReady } = useAuth();
  const navigate = useNavigate();
  const [pendingRedirect] = useState(() => peekPostLoginRedirect() ?? "");
  const titleRef = useRef(null);

  // Once logged in (just now, or already), go back to the page that sent us here, if any.
  useEffect(() => {
    if (user) navigate(consumePostLoginRedirect(), { replace: true });
  }, [user, navigate]);

  // Google's button unmounts while signing in (and its popup takes the focus), so after an error
  // the focus would be left on <body>: put it on the title, right before the message and the button.
  useEffect(() => {
    if (!error || submitting) return;
    const active = document.activeElement;
    // <main> is focusable (tabIndex=-1), so a click on an empty area leaves the focus there instead of on <body>.
    if (!active || active === document.body || active.id === "contenido") titleRef.current?.focus();
  }, [error, submitting]);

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
    setError("Error al iniciar sesión con Google. Intentá de nuevo.");
  };

  const statusMessage = submitting
    ? "Iniciando sesión..."
    : !backendReady
      ? "Conectando con el servidor..."
      : "";

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-logo">
          <svg viewBox="0 0 24 24" width="40" height="40" fill="currentColor" aria-hidden="true">
            <path d="M12 3v10.55A4 4 0 1014 17V7h4V3h-6z" />
          </svg>
        </div>
        <h1 ref={titleRef} tabIndex={-1} className="auth-title">Oído Musical</h1>
        <p className="auth-subtitle">Tarareá una canción y descubrí su nombre</p>

        {pendingRedirect.startsWith("/invite/") && (
          <p className="auth-invite-hint">Iniciá sesión para ver la invitación de tu amigo.</p>
        )}
        {pendingRedirect.startsWith("/room-invite/") && (
          <p className="auth-invite-hint">Iniciá sesión para entrar a la sala a la que te invitaron.</p>
        )}

        {/* Live regions stay mounted so screen readers announce changes to their text. */}
        <p className="sr-only" role="status">{statusMessage}</p>

        {!backendReady && (
          <p className="auth-loading" aria-hidden="true">Conectando con el servidor...</p>
        )}

        <div role="alert">
          {error && <p className="auth-error">{error}</p>}
        </div>

        <div className="google-login-wrapper">
          {submitting ? (
            <p className="auth-loading" aria-hidden="true">Iniciando sesión...</p>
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
      </div>
    </div>
  );
}
