import { useEffect, useRef, useState } from "react";

// Accessible timer bar: the same progress bar markup the game already uses,
// exposed as a progressbar with the remaining seconds. Self-contained: it
// owns its own polite live region for the "Quedan N segundos" warnings, so
// it doesn't announce every tick.
//
// percent:        how much of the bar is filled (0-100), drawn as before
// remainingMs:    time left, for aria-valuenow / the visible seconds
// totalSeconds:   aria-valuemax
// label:          accessible name ("Tiempo de escucha", ...)
// barClassName:   extra class for .game-progress-bar (e.g. game-progress-countdown)
// showSeconds:    render the remaining seconds as visible text ("12 s")
// announceAt:     remaining seconds at which to announce (empty = never)
export default function TimerBar({
  percent,
  remainingMs,
  totalSeconds,
  label,
  barClassName = "",
  showSeconds = false,
  announceAt = [],
}) {
  const seconds = Math.max(0, Math.min(totalSeconds, Math.ceil(remainingMs / 1000)));
  const [announcement, setAnnouncement] = useState("");
  const prevSecondsRef = useRef(seconds);

  const announceKey = announceAt.join(",");
  useEffect(() => {
    const prev = prevSecondsRef.current;
    prevSecondsRef.current = seconds;
    // Announce only when crossing a threshold downwards (not on every tick)
    const crossed = announceKey
      .split(",")
      .filter(Boolean)
      .map(Number)
      .find((n) => prev > n && seconds <= n);
    if (crossed !== undefined) setAnnouncement(`Quedan ${crossed} segundos`);
  }, [seconds, announceKey]);

  return (
    <>
      <div
        className={`game-progress-bar${barClassName ? ` ${barClassName}` : ""}`}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={totalSeconds}
        aria-valuenow={seconds}
        aria-valuetext={`Quedan ${seconds} segundos`}
      >
        <div className="game-progress-fill" style={{ transform: `scaleX(${percent / 100})` }}></div>
      </div>
      {showSeconds && (
        <p className="game-timer-label" aria-hidden="true">{seconds} s</p>
      )}
      <span role="status" className="sr-only">{announcement}</span>
    </>
  );
}
