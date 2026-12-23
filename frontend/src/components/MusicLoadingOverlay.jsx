// Full-page overlay with a dancing monkey, shown while we wait on Deezer.
export default function MusicLoadingOverlay({ message = "Buscando tu música...", detail }) {
  return (
    <div className="music-loading-overlay" role="status" aria-live="polite">
      <div className="music-loading-card">
        <div className="music-loading-stage" aria-hidden="true">
          <span className="music-loading-note n1">🎵</span>
          <span className="music-loading-monkey">🐒</span>
          <span className="music-loading-note n2">🎶</span>
          <span className="music-loading-note n3">🎵</span>
        </div>
        <p className="music-loading-text">{message}</p>
        {detail && <p className="music-loading-detail">{detail}</p>}
      </div>
    </div>
  );
}
