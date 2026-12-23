// Full-page overlay with a dancing stick figure, shown while a slow request runs.
export default function MusicLoadingOverlay({ message = "Cargando...", detail }) {
  return (
    <div className="music-loading-overlay" role="status" aria-live="polite">
      <div className="music-loading-card">
        <div className="music-loading-stage" aria-hidden="true">
          <span className="music-loading-note n1">🎵</span>
          <svg className="music-loading-dancer" viewBox="0 0 100 120" width="80" height="96">
            <g className="dancer-body">
              <circle cx="50" cy="18" r="10" />
              <line x1="50" y1="28" x2="50" y2="70" />
              <line className="dancer-arm left" x1="50" y1="38" x2="28" y2="56" />
              <line className="dancer-arm right" x1="50" y1="38" x2="72" y2="56" />
              <line className="dancer-leg left" x1="50" y1="70" x2="36" y2="104" />
              <line className="dancer-leg right" x1="50" y1="70" x2="64" y2="104" />
            </g>
          </svg>
          <span className="music-loading-note n2">🎶</span>
          <span className="music-loading-note n3">🎵</span>
        </div>
        <p className="music-loading-text">{message}</p>
        {detail && <p className="music-loading-detail">{detail}</p>}
      </div>
    </div>
  );
}
