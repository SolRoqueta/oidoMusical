import { useState, useCallback } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import AudioRecorder from "../components/AudioRecorder";
import SearchHistory from "../components/SearchHistory";
import FriendsFeed from "../components/FriendsFeed";
import TopSongsToday from "../components/TopSongsToday";
import { MicIcon, NoteIcon } from "../components/EmptyState";
import { hasSeen, markSeen } from "../utils/onboarding";

// First visit only: the two ways in, humming and playing. Hidden for good once
// the user dismisses it, recognizes a song or starts a solo round.
function Welcome({ onDismiss, onPlay }) {
  return (
    <section className="welcome" aria-label="Primeros pasos">
      <p className="welcome-lead">¿Primera vez acá? Arrancá por donde quieras.</p>
      <ul className="welcome-paths">
        <li>
          <span className="welcome-path-icon" aria-hidden="true"><MicIcon /></span>
          <span>
            <strong>¿Tenés una canción en la cabeza?</strong>
            Tocá «Tararear», cantá un pedacito y te decimos cuál es.
          </span>
        </li>
        <li>
          <span className="welcome-path-icon" aria-hidden="true"><NoteIcon /></span>
          <span>
            <strong>¿Querés jugar?</strong>
            Escuchás un fragmento y adivinás la canción.{" "}
            <Link to="/game/solo" className="auth-link" onClick={onPlay}>Jugá una ronda</Link>
          </span>
        </li>
      </ul>
      <button type="button" className="welcome-skip" onClick={onDismiss}>
        Ya sé cómo es
      </button>
    </section>
  );
}

// Home for non-admin users: friends feed on the left, humming + today's top on the right.
export default function Home() {
  const { user } = useAuth();
  const [historyVersion, setHistoryVersion] = useState(0);
  const [feedVersion, setFeedVersion] = useState(0);
  const [topVersion, setTopVersion] = useState(0);
  const [showWelcome, setShowWelcome] = useState(() => !hasSeen(user.id, "welcome"));

  const handleHistoryUpdate = useCallback(() => setHistoryVersion((v) => v + 1), []);
  // Every recognition is logged by the backend, saved or not, so it may change the top.
  // A first recognition also completes onboarding; the welcome stays until the next visit
  // so the page doesn't jump under the results.
  const handleRecognized = useCallback(() => {
    setTopVersion((v) => v + 1);
    markSeen(user.id, "welcome");
  }, [user.id]);
  const handlePublished = useCallback(() => setFeedVersion((v) => v + 1), []);

  const dismissWelcome = useCallback(() => {
    markSeen(user.id, "welcome");
    setShowWelcome(false);
  }, [user.id]);
  const handleWelcomePlay = useCallback(() => markSeen(user.id, "welcome"), [user.id]);

  return (
    <div className="home">
      <FriendsFeed refreshKey={feedVersion} />
      <aside className="home-side">
        <div className="main-panel">
          <h1>OidoMusical</h1>
          <p className="subtitle">Tarareá una canción y descubrí cuál es</p>
          {showWelcome && <Welcome onDismiss={dismissWelcome} onPlay={handleWelcomePlay} />}
          <AudioRecorder
            onHistoryUpdate={handleHistoryUpdate}
            onPublished={handlePublished}
            onRecognized={handleRecognized}
          />
        </div>
        <TopSongsToday refreshKey={topVersion} />
        <div className="home-history">
          <SearchHistory refreshKey={historyVersion} onClear={handleHistoryUpdate} />
        </div>
      </aside>
    </div>
  );
}
