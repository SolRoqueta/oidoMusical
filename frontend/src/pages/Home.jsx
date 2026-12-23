import { useState, useCallback } from "react";
import AudioRecorder from "../components/AudioRecorder";
import SearchHistory from "../components/SearchHistory";
import FriendsFeed from "../components/FriendsFeed";
import TopSongsToday from "../components/TopSongsToday";

// Home for non-admin users: friends feed on the left, humming + today's top on the right.
export default function Home() {
  const [historyVersion, setHistoryVersion] = useState(0);
  const [feedVersion, setFeedVersion] = useState(0);

  // Saving a result means a song was just recognized, so the top may have changed too.
  const handleHistoryUpdate = useCallback(() => setHistoryVersion((v) => v + 1), []);
  const handlePublished = useCallback(() => setFeedVersion((v) => v + 1), []);

  return (
    <div className="home">
      <FriendsFeed refreshKey={feedVersion} />
      <aside className="home-side">
        <div className="main-panel">
          <h1>OidoMusical</h1>
          <p className="subtitle">Tararea una canción y descubre su nombre</p>
          <AudioRecorder onHistoryUpdate={handleHistoryUpdate} onPublished={handlePublished} />
        </div>
        <TopSongsToday refreshKey={historyVersion} />
        <div className="home-history">
          <SearchHistory refreshKey={historyVersion} onClear={handleHistoryUpdate} />
        </div>
      </aside>
    </div>
  );
}
