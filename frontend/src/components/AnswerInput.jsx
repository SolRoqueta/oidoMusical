import { useState, useRef, useEffect } from "react";
import { pickMimeType, extensionFor, micErrorText, MIN_RECORDING_MS, TOO_SHORT_TEXT } from "../utils/recording";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";
const SEARCH_DEBOUNCE_MS = 300;
const MIN_QUERY = 2;
const HUM_MAX_MS = 15000;

// Answer box for the player who pressed PARAR: type the song name and pick
// one of the suggestions (Deezer search, tolerates typos), or hum it. The
// server decides whether the answer is right.
//
// onPick(track): track is { id, title, artist, cover }, or { id, name, picture }
// with kind="artist" (the "¿Quién canta?" variant)
// onHum(blob, filename): the recording, when the player finishes humming
// humOnly: no search box, only the recorder ("Tarareala vos": the hummer)
// onRecordingChange(recording): when the recorder starts and stops
export default function AnswerInput({
  onPick, onHum, humEnabled, busy, busyText, kind = "track", humOnly = false, onRecordingChange,
}) {
  const isArtist = kind === "artist";
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [recording, setRecording] = useState(false);
  const [humError, setHumError] = useState(null);
  const [starting, setStarting] = useState(false);

  const inputRef = useRef(null);
  const searchTimerRef = useRef(null);
  const searchIdRef = useRef(0);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const autoStopRef = useRef(null);
  const unmountedRef = useRef(false);
  const startingRef = useRef(false);
  const startedAtRef = useRef(0);

  useEffect(() => {
    unmountedRef.current = false;
    inputRef.current?.focus();
    return () => {
      // The round moved on (answered, timed out, ...): drop everything
      unmountedRef.current = true;
      clearTimeout(searchTimerRef.current);
      clearTimeout(autoStopRef.current);
      const rec = recorderRef.current;
      if (rec) {
        rec.onstop = null;
        if (rec.state !== "inactive") rec.stop();
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // ── Typed answer ──

  const runSearch = async (q, id) => {
    try {
      const token = localStorage.getItem("oidoMusical_token");
      const kindParam = isArtist ? "&kind=artist" : "";
      const res = await fetch(`${API_URL}/game/search?q=${encodeURIComponent(q)}${kindParam}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (id !== searchIdRef.current || unmountedRef.current) return;
      setResults(data.results || []);
      setSearchError(null);
    } catch {
      if (id === searchIdRef.current && !unmountedRef.current) {
        setSearchError("No se pudo buscar. Probá de nuevo.");
      }
    } finally {
      if (id === searchIdRef.current && !unmountedRef.current) setSearching(false);
    }
  };

  const handleChange = (e) => {
    const value = e.target.value;
    setQuery(value);
    clearTimeout(searchTimerRef.current);
    const id = ++searchIdRef.current;
    const q = value.trim();
    if (q.length < MIN_QUERY) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    searchTimerRef.current = setTimeout(() => runSearch(q, id), SEARCH_DEBOUNCE_MS);
  };

  // ── Hummed answer ──

  const stopHum = () => {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
  };

  const startHum = async () => {
    // A second click while the mic permission is pending would open another stream
    if (startingRef.current || recorderRef.current) return;
    setHumError(null);
    if (typeof window.MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setHumError("Tu navegador no soporta la grabación de audio.");
      return;
    }
    let stream;
    startingRef.current = true;
    setStarting(true);
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      startingRef.current = false;
      if (!unmountedRef.current) {
        setStarting(false);
        setHumError(micErrorText(err));
      }
      return;
    }
    startingRef.current = false;
    if (unmountedRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    setStarting(false);
    streamRef.current = stream;
    let rec;
    try {
      const mimeType = pickMimeType();
      rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      setHumError("Tu navegador no soporta la grabación de audio.");
      return;
    }
    chunksRef.current = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    rec.onstop = () => {
      clearTimeout(autoStopRef.current);
      stream.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      recorderRef.current = null;
      setRecording(false);
      onRecordingChange?.(false);
      const type = rec.mimeType || chunksRef.current[0]?.type || "audio/webm";
      const blob = new Blob(chunksRef.current, { type });
      if (blob.size === 0) {
        setHumError("No se grabó nada. Probá de nuevo.");
        return;
      }
      if (Date.now() - startedAtRef.current < MIN_RECORDING_MS) {
        setHumError(TOO_SHORT_TEXT);
        return;
      }
      onHum(blob, `tarareo.${extensionFor(type)}`);
    };
    recorderRef.current = rec;
    rec.start();
    startedAtRef.current = Date.now();
    setRecording(true);
    onRecordingChange?.(true);
    autoStopRef.current = setTimeout(stopHum, HUM_MAX_MS);
  };

  const trimmed = query.trim();

  return (
    <div className="answer-box">
      {!humOnly && (
        <>
          <input
            ref={inputRef}
            type="text"
            className="answer-input"
            placeholder={isArtist ? "Escribí el nombre del artista..." : "Escribí el nombre de la canción..."}
            value={query}
            onChange={handleChange}
            disabled={busy || recording}
            autoComplete="off"
            spellCheck={false}
            maxLength={100}
            aria-label={isArtist ? "Nombre del artista" : "Nombre de la canción"}
          />

          {searching && <p className="answer-hint">Buscando...</p>}
          {searchError && <p className="answer-error">{searchError}</p>}
          {!searching && !searchError && trimmed.length >= MIN_QUERY && results.length === 0 && (
            <p className="answer-hint">{isArtist ? "No encontramos artistas con ese nombre" : "No encontramos canciones con ese nombre"}</p>
          )}

          {results.length > 0 && (
            <ul className="answer-suggestions">
              {results.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    className="answer-suggestion"
                    onClick={() => onPick(r)}
                    disabled={busy || recording}
                  >
                    {(r.cover || r.picture) && <img src={r.cover || r.picture} alt="" className="answer-suggestion-cover" />}
                    <span className="answer-suggestion-text">
                      <span className="answer-suggestion-title">{isArtist ? r.name : r.title}</span>
                      {!isArtist && <span className="answer-suggestion-artist">{r.artist}</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {humEnabled && (
        <div className="answer-hum">
          {!humOnly && <span className="answer-or">o</span>}
          {recording ? (
            <button type="button" className="btn btn-stop answer-hum-btn" onClick={stopHum}>
              ⏹ Listo, enviar tarareo
            </button>
          ) : (
            <button type="button" className="btn btn-record answer-hum-btn" onClick={startHum} disabled={busy || starting}>
              🎤 Tararear
            </button>
          )}
          {recording && <p className="status recording">Grabando... tarareá la canción (hasta 15 s)</p>}
          {humError && <p className="answer-error">{humError}</p>}
        </div>
      )}

      {busy && <p className="answer-hint answer-busy">{busyText}</p>}
    </div>
  );
}
