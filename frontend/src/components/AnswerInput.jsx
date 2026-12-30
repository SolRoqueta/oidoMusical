import { useState, useRef, useEffect, useId } from "react";
import { pickMimeType, extensionFor, micErrorText, startLevelMeter, MIN_RECORDING_MS, TOO_SHORT_TEXT, SILENT_TEXT } from "../utils/recording";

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
// autoFocus: focus the search box on mount (off while a dialog over it holds the focus)
//
// The input is an ARIA combobox (APG pattern) over the suggestions listbox:
// ↑/↓ move the active suggestion, Enter picks it, Escape closes the list
// (and clears the text if it was already closed).
export default function AnswerInput({
  onPick, onHum, humEnabled, busy, busyText, kind = "track", humOnly = false, onRecordingChange,
  autoFocus = true,
}) {
  const isArtist = kind === "artist";
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [recording, setRecording] = useState(false);
  const [humError, setHumError] = useState(null);
  const [starting, setStarting] = useState(false);
  const [listOpen, setListOpen] = useState(true); // false after Escape, until the next search
  const [activeIndex, setActiveIndex] = useState(-1);

  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const searchErrorId = `${baseId}-search-error`;
  const humErrorId = `${baseId}-hum-error`;
  const optionId = (r) => `${baseId}-option-${r.id}`;

  const inputRef = useRef(null);
  const searchTimerRef = useRef(null);
  const searchIdRef = useRef(0);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const meterRef = useRef(null);
  const chunksRef = useRef([]);
  const autoStopRef = useRef(null);
  const unmountedRef = useRef(false);
  const startingRef = useRef(false);
  const startedAtRef = useRef(0);
  // The box had the focus when the answer was sent: it's disabled while the
  // server checks it (the focus drops), so it gets it back if the round goes on
  const refocusInputRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    if (autoFocus) inputRef.current?.focus();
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
      meterRef.current?.stop();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- mount only: autoFocus as it was then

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
      setActiveIndex(-1);
      setListOpen(true);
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
    setActiveIndex(-1);
    setListOpen(true);
    if (q.length < MIN_QUERY) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    searchTimerRef.current = setTimeout(() => runSearch(q, id), SEARCH_DEBOUNCE_MS);
  };

  const expanded = listOpen && results.length > 0;
  const disabled = busy || recording;

  const pick = (r) => {
    if (disabled) return;
    refocusInputRef.current = document.activeElement === inputRef.current;
    onPick(r);
  };

  // The check failed (still mounted, not busy anymore): back to the box,
  // unless the player already moved the focus somewhere else
  useEffect(() => {
    if (disabled || !refocusInputRef.current) return;
    refocusInputRef.current = false;
    const active = document.activeElement;
    // (App's <main id="contenido" tabIndex={-1}> takes it on a click in an empty area)
    if (!active || active === document.body || active.id === "contenido" || active === inputRef.current) inputRef.current?.focus();
  }, [disabled]);

  const handleKeyDown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (results.length === 0) return;
      e.preventDefault();
      const n = results.length;
      setListOpen(true);
      if (!expanded) {
        // Opening the list again: start at the first / last suggestion
        setActiveIndex(e.key === "ArrowDown" ? 0 : n - 1);
      } else if (e.key === "ArrowDown") {
        setActiveIndex((i) => (i + 1) % n);
      } else {
        setActiveIndex((i) => (i <= 0 ? n - 1 : i - 1));
      }
    } else if (e.key === "Enter") {
      if (expanded && activeIndex >= 0 && results[activeIndex]) {
        e.preventDefault();
        pick(results[activeIndex]);
      }
    } else if (e.key === "Escape") {
      if (expanded) {
        e.preventDefault();
        setListOpen(false);
        setActiveIndex(-1);
      } else if (query) {
        e.preventDefault();
        clearTimeout(searchTimerRef.current);
        searchIdRef.current++; // drop a search in flight
        setQuery("");
        setResults([]);
        setSearching(false);
        setSearchError(null);
        setActiveIndex(-1);
      }
    }
  };

  // Keep the active suggestion visible in the scrollable list
  useEffect(() => {
    if (!expanded || activeIndex < 0) return;
    const r = results[activeIndex];
    if (r) document.getElementById(optionId(r))?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, expanded, results]);

  // ── Hummed answer ──

  const stopHum = () => {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
  };

  const startHum = async () => {
    // A second click while the mic permission is pending would open another stream
    // (aria-disabled, not disabled, while starting or busy: the button keeps the focus)
    if (busy || startingRef.current || recorderRef.current) return;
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
    const meter = startLevelMeter(stream);
    meterRef.current = meter;
    rec.onstop = () => {
      clearTimeout(autoStopRef.current);
      meter?.stop();
      meterRef.current = null;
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
      if (meter?.isSilent()) {
        setHumError(SILENT_TEXT);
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
  const noResults = !searching && !searchError && trimmed.length >= MIN_QUERY && results.length === 0;
  const noResultsText = isArtist ? "No encontramos artistas con ese nombre" : "No encontramos canciones con ese nombre";

  // One polite live region, always mounted, for what the box is doing
  let statusText = "";
  if (busy) statusText = busyText || "";
  else if (recording) statusText = "Grabando… (hasta 15 s)";
  else if (searching) statusText = "Buscando…";
  else if (results.length > 0) {
    const one = isArtist ? "artista encontrado" : "canción encontrada";
    const many = isArtist ? "artistas encontrados" : "canciones encontradas";
    statusText = results.length === 1 ? `1 ${one}` : `${results.length} ${many}`;
  } else if (noResults) statusText = noResultsText;

  const describedBy = [searchError && searchErrorId, humError && humErrorId].filter(Boolean).join(" ") || undefined;
  const activeOption = expanded && activeIndex >= 0 && results[activeIndex] ? optionId(results[activeIndex]) : undefined;

  return (
    <div className="answer-box">
      {/* Live region: always mounted, visually hidden (the visible hints stay as they were) */}
      <span role="status" className="sr-only">{statusText}</span>

      {!humOnly && (
        <>
          <input
            ref={inputRef}
            type="text"
            className="answer-input"
            placeholder={isArtist ? "Escribí el nombre del artista..." : "Escribí el nombre de la canción..."}
            value={query}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            disabled={busy || recording}
            autoComplete="off"
            spellCheck={false}
            maxLength={100}
            aria-label={isArtist ? "Nombre del artista" : "Nombre de la canción"}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={expanded}
            aria-controls={listboxId}
            aria-activedescendant={activeOption}
            aria-describedby={describedBy}
          />

          <span role="alert" className="sr-only" id={searchErrorId}>{searchError || ""}</span>

          {searching && <p className="answer-hint" aria-hidden="true">Buscando...</p>}
          {searchError && <p className="answer-error" aria-hidden="true">{searchError}</p>}
          {noResults && (
            <p className="answer-hint" aria-hidden="true">{noResultsText}</p>
          )}

          {expanded && (
            <ul
              className="answer-suggestions"
              id={listboxId}
              role="listbox"
              aria-label={isArtist ? "Artistas sugeridos" : "Canciones sugeridas"}
            >
              {results.map((r, i) => (
                <li key={r.id} role="presentation">
                  <button
                    type="button"
                    id={optionId(r)}
                    role="option"
                    aria-selected={i === activeIndex}
                    tabIndex={-1}
                    className={`answer-suggestion${i === activeIndex ? " answer-suggestion-active" : ""}`}
                    // Keep the focus in the input (the combobox) when clicking/tapping
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(r)}
                    disabled={disabled}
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
            // Same element in both branches, so the focus stays on it
            <button type="button" className="btn btn-stop answer-hum-btn" onClick={stopHum} aria-label="Listo, enviar tarareo (detener grabación)">
              <span aria-hidden="true">⏹ </span>Listo, enviar tarareo
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-record answer-hum-btn"
              onClick={startHum}
              aria-disabled={busy || starting ? "true" : undefined}
            >
              <span aria-hidden="true">🎤 </span>Tararear
            </button>
          )}
          {recording && <p className="status recording" aria-hidden="true">Grabando... tarareá la canción (hasta 15 s)</p>}
          <span role="alert" className="sr-only" id={humErrorId}>{humError || ""}</span>
          {humError && <p className="answer-error" aria-hidden="true">{humError}</p>}
        </div>
      )}

      {busy && <p className="answer-hint answer-busy" aria-hidden="true">{busyText}</p>}
    </div>
  );
}
