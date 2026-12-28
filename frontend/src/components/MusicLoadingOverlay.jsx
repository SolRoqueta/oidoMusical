import { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

// Full-page overlay with a dancing stick figure, shown while a slow request runs.
// It is portaled to <body> so the whole app (#root) can be made inert while it shows:
// keyboard and screen reader users can't reach the page behind it.
export default function MusicLoadingOverlay({ message = "Cargando...", detail }) {
  const cardRef = useRef(null);
  const textId = useId();
  const detailId = useId();

  useLayoutEffect(() => {
    const root = document.getElementById("root");
    const previouslyFocused = document.activeElement;
    const rootWasInert = root ? root.inert : false;
    if (root) root.inert = true;
    cardRef.current?.focus({ preventScroll: true });

    return () => {
      if (root && !rootWasInert) root.inert = false;
      if (
        previouslyFocused instanceof HTMLElement &&
        previouslyFocused !== document.body &&
        previouslyFocused.isConnected
      ) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, []);

  return createPortal(
    <div className="music-loading-overlay">
      <div
        className="music-loading-card"
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={textId}
        aria-describedby={detail ? detailId : undefined}
      >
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
        <p id={textId} className="music-loading-text" role="status">{message}</p>
        <p id={detailId} className="music-loading-detail" hidden={!detail}>{detail}</p>
      </div>
    </div>,
    document.body,
  );
}
