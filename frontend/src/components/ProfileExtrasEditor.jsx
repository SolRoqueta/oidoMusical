import { useState, useEffect, useId, useRef, useCallback } from "react";
import { getGenres, searchTracks, searchArtists } from "../utils/profile";

// Keep in sync with backend/profile_extras.py
const BIO_MAX_LENGTH = 160;
const MAX_FAVORITES = 5;

function SearchPicker({ label, placeholder, selected, onChange, search, renderItem }) {
  const inputId = useId();
  const countId = useId();
  const errorId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState("");
  const inputRef = useRef(null);
  const removeRefs = useRef({});
  // Id of the item whose remove button gets focus after a re-render, or "input".
  const pendingFocus = useRef(null);

  const full = selected.length >= MAX_FAVORITES;
  const itemName = (item) => item.title || item.name || "";

  useEffect(() => {
    const target = pendingFocus.current;
    if (target == null) return;
    pendingFocus.current = null;
    (target === "input" ? inputRef.current : removeRefs.current[target] || inputRef.current)?.focus();
  });

  const runSearch = async () => {
    if (!query.trim()) return;
    setSearching(true);
    setError(null);
    setStatus("");
    try {
      const found = await search(query);
      setResults(found);
      if (found.length === 0) setError("No encontramos resultados");
      else setStatus(found.length === 1 ? "1 resultado" : `${found.length} resultados`);
    } catch (err) {
      setError(err.message);
    } finally {
      setSearching(false);
    }
  };

  const add = (item) => {
    if (full || selected.some((s) => s.id === item.id)) return;
    onChange([...selected, item]);
    // Close the results so the list below doesn't shift under the next click.
    setResults([]);
    setQuery("");
    setError(null);
    setStatus(`Agregaste ${itemName(item)}`.trim());
    pendingFocus.current = selected.length + 1 >= MAX_FAVORITES ? item.id : "input";
  };

  const remove = (item) => {
    const index = selected.findIndex((s) => s.id === item.id);
    const rest = selected.filter((s) => s.id !== item.id);
    onChange(rest);
    setStatus(`Quitaste ${itemName(item)}`.trim());
    const next = rest[Math.min(index, rest.length - 1)];
    pendingFocus.current = next ? next.id : "input";
  };

  return (
    <div className="profile-field" aria-busy={searching}>
      <label className="profile-label" htmlFor={full ? undefined : inputId}>
        {label} <span aria-hidden="true">({selected.length}/{MAX_FAVORITES})</span>
      </label>
      <span id={countId} className="sr-only">
        {selected.length} de {MAX_FAVORITES} elegidos
      </span>
      {selected.length > 0 && (
        <ul className="profile-extras-list">
          {selected.map((item) => (
            <li key={item.id} className="profile-extras-item">
              {renderItem(item)}
              <button
                type="button"
                className="profile-extras-remove"
                ref={(el) => (removeRefs.current[item.id] = el)}
                onClick={() => remove(item)}
                aria-label={`Quitar ${itemName(item)}`.trim()}
              >
                <span aria-hidden="true">✕</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!full && (
        <div className="profile-extras-search">
          <input
            id={inputId}
            ref={inputRef}
            type="text"
            className="auth-input"
            aria-describedby={`${countId} ${errorId}`}
            placeholder={placeholder}
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Enter searches instead of submitting the profile form.
              if (e.key === "Enter") {
                e.preventDefault();
                runSearch();
              }
            }}
          />
          <button type="button" className="profile-extras-search-btn" onClick={runSearch} disabled={searching || !query.trim()}>
            {searching ? "Buscando…" : "Buscar"}
          </button>
        </div>
      )}
      <p id={errorId} className="auth-error" role="alert">{error}</p>
      <p className="sr-only" role="status">{status}</p>
      {!full && results.length > 0 && (
        <ul className="profile-extras-list results">
          {results.map((item) => {
            const already = selected.some((s) => s.id === item.id);
            return (
              <li key={item.id} className="profile-extras-item">
                {renderItem(item)}
                <button type="button" className="profile-extras-add" onClick={() => add(item)} disabled={already}>
                  {already ? "Agregado" : "Agregar"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const renderSong = (s) => (
  <>
    {s.cover && <img src={s.cover} alt="" className="profile-extras-cover" />}
    <div className="profile-extras-text">
      <span className="profile-extras-name">{s.title}</span>
      <span className="profile-extras-sub">{s.artist}</span>
    </div>
  </>
);

const renderArtist = (a) => (
  <>
    {a.picture && <img src={a.picture} alt="" className="profile-extras-cover round" />}
    <div className="profile-extras-text">
      <span className="profile-extras-name">{a.name}</span>
    </div>
  </>
);

// Form fields for the profile extras. `value` has the same shape as GET /profile/extras.
// `invalidField` ("bio" | "spotifyUrl" | "youtubeMusicUrl") marks the field a save
// error points to; `errorId` is the id of that error message.
export default function ProfileExtrasEditor({ value, onChange, invalidField = null, errorId }) {
  const bioId = useId();
  const bioCountId = useId();
  const genresLabelId = useId();
  const genresCountId = useId();
  const spotifyId = useId();
  const youtubeId = useId();
  const [genres, setGenres] = useState([]);
  const [genresError, setGenresError] = useState(null);
  const [genresRetrying, setGenresRetrying] = useState(false);
  const chipsRef = useRef(null);
  const focusChipsOnLoad = useRef(false); // set by Reintentar: its button is gone once they load

  // The error stays visible until a load succeeds.
  const loadGenres = useCallback(() => {
    getGenres()
      .then((data) => {
        setGenres(data);
        setGenresError(null);
      })
      .catch((err) => {
        focusChipsOnLoad.current = false;
        setGenresError(err.message || "No pudimos cargar los géneros.");
      })
      .finally(() => setGenresRetrying(false));
  }, []);

  useEffect(() => {
    loadGenres();
  }, [loadGenres]);

  const retryGenres = () => {
    if (genresRetrying) return;
    focusChipsOnLoad.current = true;
    setGenresRetrying(true);
    loadGenres();
  };

  useEffect(() => {
    if (genresError || !focusChipsOnLoad.current) return;
    focusChipsOnLoad.current = false;
    chipsRef.current?.focus();
  }, [genresError]);

  const set = (field) => (v) => onChange({ ...value, [field]: v });

  const invalidProps = (field, describedBy) => {
    const ids = [describedBy, invalidField === field && errorId].filter(Boolean).join(" ");
    return {
      "aria-invalid": invalidField === field || undefined,
      "aria-describedby": ids || undefined,
    };
  };

  const toggleGenre = (genre) => {
    const selected = value.favoriteGenres;
    if (selected.some((g) => g.id === genre.id)) {
      set("favoriteGenres")(selected.filter((g) => g.id !== genre.id));
    } else if (selected.length < MAX_FAVORITES) {
      set("favoriteGenres")([...selected, { id: genre.id, name: genre.name }]);
    }
  };

  return (
    <>
      <div className="profile-field">
        <label className="profile-label" htmlFor={bioId}>
          Bio <span aria-hidden="true">({value.bio.length}/{BIO_MAX_LENGTH})</span>
        </label>
        <span id={bioCountId} className="sr-only">
          {value.bio.length} de {BIO_MAX_LENGTH} caracteres
        </span>
        <textarea
          id={bioId}
          {...invalidProps("bio", bioCountId)}
          className="auth-input profile-extras-textarea"
          value={value.bio}
          maxLength={BIO_MAX_LENGTH}
          rows={3}
          placeholder="Contá algo sobre vos y tu música"
          onChange={(e) => set("bio")(e.target.value)}
        />
      </div>

      <div className="profile-field" role="group" aria-labelledby={genresLabelId} aria-describedby={genresCountId}>
        <span id={genresLabelId} className="profile-label">
          Géneros favoritos <span aria-hidden="true">({value.favoriteGenres.length}/{MAX_FAVORITES})</span>
        </span>
        <span id={genresCountId} className="sr-only">
          {value.favoriteGenres.length} de {MAX_FAVORITES} elegidos
        </span>
        {/* Emptied while retrying so a retry that fails the same way is announced again. */}
        <p className="sr-only" role="alert">{genresRetrying ? null : genresError}</p>
        {genresError && <p className="auth-error">{genresError}</p>}
        {genresError && (
          <button
            type="button"
            className="btn-save"
            onClick={retryGenres}
            aria-disabled={genresRetrying ? "true" : undefined}
          >
            {genresRetrying ? "Reintentando…" : "Reintentar"}
          </button>
        )}
        <div className="profile-extras-chips" ref={chipsRef} tabIndex={-1}>
          {genres.map((g) => {
            const selected = value.favoriteGenres.some((s) => s.id === g.id);
            return (
              <button
                key={g.id}
                type="button"
                className={`profile-extras-chip selectable ${selected ? "selected" : ""}`}
                aria-pressed={selected}
                onClick={() => toggleGenre(g)}
                disabled={!selected && value.favoriteGenres.length >= MAX_FAVORITES}
              >
                {g.name}
              </button>
            );
          })}
        </div>
      </div>

      <SearchPicker
        label="Canciones favoritas"
        placeholder="Buscá una canción en Deezer"
        selected={value.favoriteSongs}
        onChange={set("favoriteSongs")}
        search={searchTracks}
        renderItem={renderSong}
      />

      <SearchPicker
        label="Artistas favoritos"
        placeholder="Buscá un artista en Deezer"
        selected={value.favoriteArtists}
        onChange={set("favoriteArtists")}
        search={searchArtists}
        renderItem={renderArtist}
      />

      <div className="profile-field">
        <label className="profile-label" htmlFor={spotifyId}>Perfil de Spotify</label>
        <input
          id={spotifyId}
          {...invalidProps("spotifyUrl")}
          type="text"
          inputMode="url"
          className="auth-input"
          placeholder="https://open.spotify.com/user/..."
          value={value.spotifyUrl}
          maxLength={255}
          onChange={(e) => set("spotifyUrl")(e.target.value)}
        />
      </div>

      <div className="profile-field">
        <label className="profile-label" htmlFor={youtubeId}>Perfil de YouTube Music</label>
        <input
          id={youtubeId}
          {...invalidProps("youtubeMusicUrl")}
          type="text"
          inputMode="url"
          className="auth-input"
          placeholder="https://music.youtube.com/channel/..."
          value={value.youtubeMusicUrl}
          maxLength={255}
          onChange={(e) => set("youtubeMusicUrl")(e.target.value)}
        />
      </div>
    </>
  );
}
