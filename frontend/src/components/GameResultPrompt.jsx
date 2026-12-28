import { useEffect, useRef, useState } from "react";
import { describeGameResult, publishGameResult } from "../utils/posts";
import PublishPrompt from "./PublishPrompt";

// End of a game (solo or room): how it went, and the offer to post it to the
// friends feed. The result comes from the server (it counted the rounds), so the
// post only references it by id. Saying no, or leaving, publishes nothing.
export default function GameResultPrompt({ result }) {
  const [state, setState] = useState("ask"); // "ask" | "published" | "dismissed"
  const { headline, detail } = describeGameResult(result, true);
  const headlineRef = useRef(null);
  const doneRef = useRef(null);

  useEffect(() => {
    if (state === "published") doneRef.current?.focus();
    else if (state === "dismissed") headlineRef.current?.focus();
  }, [state]);

  return (
    <div className="game-result-summary">
      <p className="game-result-headline" ref={headlineRef} tabIndex={-1}>{headline}</p>
      {detail && <p className="game-result-detail">{detail}</p>}
      {state === "ask" && (
        <PublishPrompt
          question="¿Querés publicar cómo te fue para que lo vean tus amigos?"
          placeholder="¿Cómo estuvo la partida?"
          onPublish={(comment) => publishGameResult(result.resultId, comment)}
          onDone={(published) => setState(published ? "published" : "dismissed")}
        />
      )}
      {state === "published" && (
        <p className="publish-done" ref={doneRef} tabIndex={-1}>Publicado para tus amigos</p>
      )}
    </div>
  );
}
