import { useState, useEffect, useRef } from "react";
import { getHistory, clearHistory } from "../utils/history";
import ConfirmDialog from "./ConfirmDialog";

export default function SearchHistory({ refreshKey, onClear }) {
  const [history, setHistory] = useState([]);
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [clearError, setClearError] = useState(null);
  const clearedRef = useRef(null);
  const [loadError, setLoadError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const headingRef = useRef(null);
  // Set when a retry succeeds: the Reintentar button unmounts, so the heading takes the focus.
  const focusHeadingRef = useRef(false);
  // After a successful retry an empty history still renders, so the focus has somewhere to land.
  const [emptyAfterRetry, setEmptyAfterRetry] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getHistory({ throwOnError: true })
      .then((items) => {
        if (cancelled) return;
        setHistory(items);
        setLoadError(false);
        if (retryingRef.current) {
          focusHeadingRef.current = true;
          setEmptyAfterRetry(items.length === 0);
        }
        retryingRef.current = false;
        setRetrying(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(true);
        retryingRef.current = false;
        setRetrying(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey, retryKey]);

  useEffect(() => {
    if (!focusHeadingRef.current || loadError) return;
    focusHeadingRef.current = false;
    headingRef.current?.focus();
  }, [history, loadError]);

  // The button stays mounted (and the error visible) until the retry succeeds.
  const retry = () => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    setRetryKey((k) => k + 1);
  };

  if (loadError && history.length === 0) {
    return (
      <div className="history" role="alert">
        <p className="auth-error">No pudimos cargar tu historial.</p>
        <button type="button" className="btn-save" onClick={retry} aria-disabled={retrying || undefined}>
          {retrying ? "Reintentando…" : "Reintentar"}
        </button>
      </div>
    );
  }

  if (history.length === 0 && !cleared && !emptyAfterRetry) return null;

  const handleClear = async () => {
    setClearing(true);
    setClearError(null);
    try {
      await clearHistory();
      setHistory([]);
      setCleared(true);
      onClear?.();
    } catch {
      setClearError("No se pudo borrar el historial. Intentá de nuevo.");
    } finally {
      setClearing(false);
      setConfirming(false);
    }
  };

  const formatDate = (timestamp) => {
    const date = new Date(timestamp);
    const day = date.toLocaleDateString("es-ES", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    const time = date.toLocaleTimeString("es-ES", {
      hour: "2-digit",
      minute: "2-digit",
    });
    return `${day} a las ${time}`;
  };

  return (
    <div className="history">
      <div className="history-header">
        <h2 ref={headingRef} tabIndex={-1}>Historial</h2>
        {history.length > 0 && (
          <button className="btn-clear" onClick={() => setConfirming(true)}>
            Limpiar historial
          </button>
        )}
      </div>
      {clearError && <p className="status error" role="alert">{clearError}</p>}
      {history.length === 0 && !cleared && <p className="status">Todavía no reconociste ninguna canción.</p>}
      {history.length === 0 && cleared && (
        <p ref={clearedRef} className="status" role="status" tabIndex={-1}>
          Borraste tu historial.
        </p>
      )}
      <ConfirmDialog
        open={confirming}
        title="¿Borrar el historial?"
        message="Se van a borrar todas las canciones que reconociste. No se puede deshacer."
        confirmLabel="Borrar historial"
        destructive
        busy={clearing}
        onConfirm={handleClear}
        onCancel={() => setConfirming(false)}
        returnFocusRef={clearedRef}
      />
      <ul className="song-list">
        {history.map((entry) => (
          <li key={entry.id} className="song-item">
            <span className="song-title">{entry.title}</span>
            <span className="song-artist">{entry.artist}</span>
            {entry.album && <span className="song-album">{entry.album}</span>}
            <div className="song-links">
              <a
                href={entry.spotifyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="song-link spotify-link"
                title="Abrir en Spotify"
                aria-label={`Abrir ${entry.title} en Spotify`}
              >
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
                  <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/>
                </svg>
              </a>
              <a
                href={entry.youtubeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="song-link youtube-link"
                title="Abrir en YouTube"
                aria-label={`Abrir ${entry.title} en YouTube`}
              >
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
                  <path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/>
                </svg>
              </a>
            </div>
            <span className="song-date">{formatDate(entry.timestamp)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
