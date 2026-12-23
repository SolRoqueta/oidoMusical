import { publishSong } from "../utils/posts";
import PublishPrompt from "./PublishPrompt";

// Shown under a recognized song once the user picks it: offers to post it to the
// friends feed, with an optional comment (moderated by the backend).
export default function PublishSongPrompt({ song, onDone }) {
  return (
    <PublishPrompt
      question="¿Querés publicarla para que la vean tus amigos?"
      placeholder="¿Qué te pareció?"
      onPublish={(comment) => publishSong(song, comment)}
      onDone={onDone}
    />
  );
}
