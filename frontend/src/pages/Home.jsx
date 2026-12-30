import { useState, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import AudioRecorder from "../components/AudioRecorder";
import SearchHistory from "../components/SearchHistory";
import FriendsFeed from "../components/FriendsFeed";
import TopSongsToday from "../components/TopSongsToday";
import DailyChallengeCard from "../components/DailyChallengeCard";
import LeagueCard from "../components/LeagueCard";

// Home for non-admin users: friends feed on the left, humming + today's top on the right.
// The side comes first in the DOM so phones get humming before the endless feed.
export default function Home() {
  const [historyVersion, setHistoryVersion] = useState(0);
  const [feedVersion, setFeedVersion] = useState(0);
  const [topVersion, setTopVersion] = useState(0);

  const handleHistoryUpdate = useCallback(() => setHistoryVersion((v) => v + 1), []);
  // Every recognition is logged by the backend, saved or not, so it may change the top.
  const handleRecognized = useCallback(() => setTopVersion((v) => v + 1), []);
  const handlePublished = useCallback(() => setFeedVersion((v) => v + 1), []);
  // A notification link (?post=) is about the feed, so phones show it first. Only
  // CSS moves it: moving it in the DOM would remount it and drop its focus and pages.
  const [searchParams] = useSearchParams();
  const feedFirst = searchParams.has("post");

  return (
    <div className={feedFirst ? "home feed-first" : "home"}>
      <aside className="home-side">
        <div className="main-panel">
          <h1>Oído Musical</h1>
          <p className="subtitle">Tarareá una canción y descubrí su nombre</p>
          <AudioRecorder
            onHistoryUpdate={handleHistoryUpdate}
            onPublished={handlePublished}
            onRecognized={handleRecognized}
          />
        </div>
        <DailyChallengeCard />
        <LeagueCard />
        <TopSongsToday refreshKey={topVersion} />
        <div className="home-history">
          <SearchHistory refreshKey={historyVersion} onClear={handleHistoryUpdate} />
        </div>
      </aside>
      <FriendsFeed refreshKey={feedVersion} />
    </div>
  );
}
