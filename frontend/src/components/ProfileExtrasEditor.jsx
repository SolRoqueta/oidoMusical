import { useState, useEffect, useId } from "react";
import { getGenres, searchTracks, searchArtists } from "../utils/profile";

// Keep in sync with backend/profile_extras.py
const BIO_MAX_LENGTH = 160;
const MAX_FAVORITES = 5;

function SearchPicker({ label, placeholder, selected, onChange, search, renderItem }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState(null);
  const inputId = useId();

  const full = selected.length >= MAX_FAVORITES;

  const runSearch = async () => {
    if (!query.trim()) return;
    setSearching(true);
    setError(null);
    try {
      const found = await search(query);
      setResults(found);
      if (found.length === 0) setError("No encontramos resultados");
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
  };

  const remove = (id) => onChange(selected.filter((s) => s.id !== id));

  return (
    <div className="profile-field">
      <label className="profile-label" htmlFor={inputId}>
        {label} ({selected.length}/{MAX_FAVORITES})
      </label>
      {selected.length > 0 && (
        <ul className="profile-extras-list">
          {selected.map((item) => (
            <li key={item.id} className="profile-extras-item">
              {renderItem(item)}
              <button type="button" className="profile-extras-remove" onClick={() => remove(item.id)} aria-label={`Quitar ${item.title || item.name || ""}`.trim()}>
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      {!full && (
        <div className="profile-extras-search">
          <input
            id={inputId}
            type="text"
            className="auth-input"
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
            {searching ? "..." : "Buscar"}
          </button>
        </div>
      )}
      {error && <p className="auth-error" role="status">{error}</p>}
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
export default function ProfileExtrasEditor({ value, onChange }) {
  const [genres, setGenres] = useState([]);
  const [genresError, setGenresError] = useState(null);
  const bioId = useId();
  const genresId = useId();
  const spotifyId = useId();
  const ytId = useId();

  useEffect(() => {
    getGenres()
      .then(setGenres)
      .catch((err) => setGenresError(err.message));
  }, []);

  const set = (field) => (v) => onChange({ ...value, [field]: v });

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
          Bio ({value.bio.length}/{BIO_MAX_LENGTH})
        </label>
        <textarea
          id={bioId}
          className="auth-input profile-extras-textarea"
          value={value.bio}
          maxLength={BIO_MAX_LENGTH}
          rows={3}
          placeholder="Contá algo sobre vos y tu música"
          onChange={(e) => set("bio")(e.target.value)}
        />
      </div>

      <div className="profile-field">
        <p className="profile-label" id={genresId}>
          Géneros favoritos ({value.favoriteGenres.length}/{MAX_FAVORITES})
        </p>
        {genresError && <p className="auth-error">{genresError}</p>}
        <div className="profile-extras-chips" role="group" aria-labelledby={genresId}>
          {genres.map((g) => {
            const selected = value.favoriteGenres.some((s) => s.id === g.id);
            return (
              <button
                key={g.id}
                type="button"
                className={`profile-extras-chip selectable ${selected ? "selected" : ""}`}
                onClick={() => toggleGenre(g)}
                aria-pressed={selected}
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
        <label className="profile-label" htmlFor={ytId}>Perfil de YouTube Music</label>
        <input
          id={ytId}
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
