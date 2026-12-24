import { useState, useCallback } from "react";
import AudioRecorder from "../components/AudioRecorder";
import SearchHistory from "../components/SearchHistory";
import FriendsFeed from "../components/FriendsFeed";
import TopSongsToday from "../components/TopSongsToday";
import DailyChallengeCard from "../components/DailyChallengeCard";
import LeagueCard from "../components/LeagueCard";

// Home for non-admin users: friends feed on the left, humming + today's top on the right.
export default function Home() {
  const [historyVersion, setHistoryVersion] = useState(0);
  const [feedVersion, setFeedVersion] = useState(0);
  const [topVersion, setTopVersion] = useState(0);

  const handleHistoryUpdate = useCallback(() => setHistoryVersion((v) => v + 1), []);
  // Every recognition is logged by the backend, saved or not, so it may change the top.
  const handleRecognized = useCallback(() => setTopVersion((v) => v + 1), []);
  const handlePublished = useCallback(() => setFeedVersion((v) => v + 1), []);

  return (
    <div className="home">
      <FriendsFeed refreshKey={feedVersion} />
      <aside className="home-side">
        <DailyChallengeCard />
        <LeagueCard />
        <div className="main-panel">
          <h1>Oído Musical</h1>
          <p className="subtitle">Tarareá una canción y descubrí su nombre</p>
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
