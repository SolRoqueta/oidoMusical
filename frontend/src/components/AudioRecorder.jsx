import { useState, useRef, useCallback, useEffect } from "react";
import { addToHistory } from "../utils/history";
import WaveformPlayer from "./WaveformPlayer";
import PublishSongPrompt from "./PublishSongPrompt";
import { announceAchievements } from "../utils/achievements";
import { pickMimeType, extensionFor, micErrorText, startLevelMeter, MIN_RECORDING_MS, TOO_SHORT_TEXT, SILENT_TEXT } from "../utils/recording";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

export default function AudioRecorder({ onHistoryUpdate, onPublished, onRecognized }) {
  const [recording, setRecording] = useState(false);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);
  const [audioUrl, setAudioUrl] = useState(null);
  const [saved, setSaved] = useState({});
  // index -> "ask" (prompt open) | "published" | "dismissed"
  const [publishState, setPublishState] = useState({});
  const [starting, setStarting] = useState(false);
  const mediaRecorder = useRef(null);
  const chunks = useRef([]);
  const streamRef = useRef(null);
  const meterRef = useRef(null);
  const startingRef = useRef(false);
  const startedAtRef = useRef(0);
  const unmounted = useRef(false);
  // Current blob URL, revoked when replaced and on unmount.
  const audioUrlRef = useRef(null);

  const replaceAudioUrl = (url) => {
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
    audioUrlRef.current = url;
    setAudioUrl(url);
  };

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      const r = mediaRecorder.current;
      if (r) {
        r.onstop = null;
        if (r.state !== "inactive") r.stop();
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      meterRef.current?.stop();
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
    };
  }, []);

  const startRecording = async () => {
    if (startingRef.current || mediaRecorder.current?.state === "recording") return;
    setResults(null);
    setError(null);
    setSaved({});
    setPublishState({});
    if (audioUrlRef.current) replaceAudioUrl(null);
    if (typeof window.MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("Tu navegador no soporta la grabación de audio.");
      return;
    }
    let stream = null;
    startingRef.current = true;
    setStarting(true);
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      startingRef.current = false;
      setStarting(false);
      setError(micErrorText(err));
      return;
    }
    startingRef.current = false;
    if (unmounted.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    setStarting(false);
    streamRef.current = stream;
    try {
      const mimeType = pickMimeType();
      mediaRecorder.current = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunks.current = [];

      mediaRecorder.current.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.current.push(e.data);
      };

      const meter = startLevelMeter(stream);
      meterRef.current = meter;
      mediaRecorder.current.onstop = () => {
        meter?.stop();
        meterRef.current = null;
        stream.getTracks().forEach((t) => t.stop());
        if (Date.now() - startedAtRef.current < MIN_RECORDING_MS) {
          setError(TOO_SHORT_TEXT);
          return;
        }
        if (meter?.isSilent()) {
          setError(SILENT_TEXT);
          return;
        }
        sendAudio();
      };

      mediaRecorder.current.start();
      startedAtRef.current = Date.now();
      setRecording(true);
    } catch {
      meterRef.current?.stop();
      meterRef.current = null;
      stream?.getTracks().forEach((t) => t.stop());
      mediaRecorder.current = null;
      setError("Tu navegador no soporta la grabación de audio.");
    }
  };

  const stopRecording = () => {
    if (mediaRecorder.current && mediaRecorder.current.state !== "inactive") {
      mediaRecorder.current.stop();
      setRecording(false);
    }
  };

  const sendAudio = async () => {
    setLoading(true);
    const mimeType =
      mediaRecorder.current?.mimeType || chunks.current[0]?.type || "audio/webm";
    const blob = new Blob(chunks.current, { type: mimeType });
    replaceAudioUrl(URL.createObjectURL(blob));
    const formData = new FormData();
    formData.append("audio", blob, `recording.${extensionFor(mimeType)}`);

    try {
      const token = localStorage.getItem("oidoMusical_token");
      const res = await fetch(`${API_URL}/recognize`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setError(typeof errData.detail === "string" ? errData.detail : "Error del servidor. Intentá de nuevo.");
        return;
      }
      const data = await res.json();
      setResults(data);
      announceAchievements(data.achievements);
      // /recognize already logged the match, so the top of the day may have changed.
      if (data.found) onRecognized?.();
    } catch {
      setError("Error al enviar el audio. Verificá que el backend esté corriendo.");
    } finally {
      setLoading(false);
    }
  };

  const handleSave = useCallback(async (song, index) => {
    if (saved[index]) return;
    setError(null);
    setSaved((prev) => ({ ...prev, [index]: true }));
    setPublishState((prev) => (prev[index] ? prev : { ...prev, [index]: "ask" }));
    const ok = await addToHistory(song);
    if (!ok) {
      setSaved((prev) => ({ ...prev, [index]: false }));
      setPublishState((prev) => (prev[index] === "ask" ? { ...prev, [index]: undefined } : prev));
      setError("No se pudo guardar la canción en tu historial. Intentá de nuevo.");
      return;
    }
    onHistoryUpdate?.();
  }, [onHistoryUpdate, saved]);

  // Announced through one always-mounted live region; recording/loading are also shown.
  let statusText = "";
  let statusClass = "sr-only";
  if (starting) {
    statusText = "Esperando permiso del micrófono…";
    statusClass = "status loading";
  } else if (recording) {
    statusText = "Escuchando... tarareá la canción";
    statusClass = "status recording";
  } else if (loading) {
    statusText = "Analizando audio...";
    statusClass = "status loading";
  } else if (results) {
    const n = results.found ? results.songs?.length || 0 : 0;
    statusText = n
      ? `${n} ${n === 1 ? "coincidencia encontrada" : "coincidencias encontradas"}`
      : "No se encontraron coincidencias";
  }

  return (
    <div className="recorder">
      <div className="recorder-controls">
        {!recording ? (
          <button className="btn btn-record" onClick={startRecording} disabled={loading || starting}>
            Tararear
          </button>
        ) : (
          <button className="btn btn-stop" onClick={stopRecording}>
            Detener
          </button>
        )}
      </div>

      {audioUrl && (
        <div className="playback">
          <p className="playback-label">Tu grabación:</p>
          <WaveformPlayer src={audioUrl} />
        </div>
      )}

      <p role="status" className={statusText ? statusClass : "sr-only"}>{statusText}</p>
      <p role="alert" className={error ? "status error" : "sr-only"}>{error}</p>

      {results && (
        <div className="results">
          {results.found ? (
            <>
              <h2>Resultados</h2>
              <ul className="song-list">
                {results.songs.map((song, i) => (
                  <li key={i} className="song-item">
                    <span className="song-title">{song.title}</span>
                    <span className="song-artist">{song.artist}</span>
                    {song.album && <span className="song-album">{song.album}</span>}
                    <div className="song-actions">
                      <div className="song-links">
                        <a
                          href={song.spotifyUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="song-link spotify-link"
                          title="Abrir en Spotify"
                          aria-label={`Abrir ${song.title} en Spotify`}
                          onClick={() => handleSave(song, i)}
                        >
                          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
                            <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/>
                          </svg>
                        </a>
                        <a
                          href={song.youtubeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="song-link youtube-link"
                          title="Abrir en YouTube"
                          aria-label={`Abrir ${song.title} en YouTube`}
                          onClick={() => handleSave(song, i)}
                        >
                          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
                            <path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/>
                          </svg>
                        </a>
                      </div>
                      <button
                        className={`btn-save ${saved[i] ? "btn-saved" : ""}`}
                        onClick={() => handleSave(song, i)}
                        disabled={saved[i]}
                        title={saved[i] ? "Guardada" : "Guardar en historial"}
                      >
                        {saved[i] ? (
                          <>
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                            </svg>
                            Guardada
                          </>
                        ) : (
                          <>
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                              <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/>
                            </svg>
                            Guardar
                          </>
                        )}
                      </button>
                    </div>
                    {publishState[i] === "ask" && (
                      <PublishSongPrompt
                        song={song}
                        onDone={(published) => {
                          setPublishState((prev) => ({ ...prev, [i]: published ? "published" : "dismissed" }));
                          if (published) onPublished?.();
                        }}
                      />
                    )}
                    {publishState[i] === "published" && (
                      <p className="publish-done">Publicada para tus amigos</p>
                    )}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="status">No se encontraron coincidencias. Intentá de nuevo.</p>
          )}
        </div>
      )}
    </div>
  );
}
