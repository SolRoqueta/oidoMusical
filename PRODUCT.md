# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Two primary audiences, weighted equally:

- **Someone with a song stuck in their head.** They hum or record a fragment and want the song's name, plus a way to play it (Spotify, YouTube).
- **Friends who want to play together.** They create a room, invite friends and compete in real time to guess songs from 30-second previews. Solo play covers the same game when nobody else is around.

Secondary: administrators who manage users and roles and review each user's search history.

## Product Purpose

Oído Musical recognizes songs from humming or recordings (ACRCloud) and turns music into a game: choose a genre, listen to a preview and pick the right answer from four options, alone or against friends. Success means that someone who arrives to identify a song stays to play, and that someone who arrives to play also uses recognition.

## Positioning

Humming recognition and a social, real-time music game in one product. Recognition apps don't make you play, and music quizzes don't listen to you: Oído Musical does both, with friends.

## Operating Context

- Recording happens mostly on a phone, often on the spot, in a noisy place, with one hand.
- Multiplayer rooms run live over WebSockets; every player listens to the same preview at the same moment.
- Previews and genres come from Deezer; recognition results link out to Spotify and YouTube.
- Sign-in with Google OAuth; accounts have a profile, an emoji avatar, friends and a search history.

## Capabilities and Constraints

- Features: humming/recording recognition, solo game by genre, multiplayer rooms, user search, friend requests, public profiles, admin panel (users, roles, history).
- Stack: React 19 + Vite (frontend, Vercel), FastAPI + WebSockets (backend, Render), MySQL / TiDB Serverless.
- Audio recording must work in Safari (fixed earlier; do not regress).
- Light and dark mode are both required; the user's choice persists across visits.

## Brand Commitments

- Name: **Oído Musical**, with the accent and a space, everywhere users can see it (wordmark, tab title, share texts). Code identifiers and the repo stay `oidoMusical`.
- Language: Spanish. The voice is **Rioplatense** (vos: "tarareá", "grabá", "elegís"). Note: some current copy uses tú (e.g. login: "Tararea una canción y descubre su nombre") and should move to vos.
- Profile avatars are emoji.

## Evidence on Hand

- No real testimonials, user counts, press or case studies exist. Do not invent any.
- Assets: `frontend/public/favicon.svg`. There is no other logo or illustration.

## Product Principles

1. **Two front doors, one house.** Recognition and play are equal entry points, and each should lead naturally into the other.
2. **Phone in hand, right now.** Recording and joining a game have to work fast on mobile in real-world conditions.
3. **Play is social.** Multiplayer, friends and profiles are the core of the product, not extras.
4. **Speak like a friend from the Río de la Plata.** Copy is short, warm, uses vos and is never corporate.

## Accessibility & Inclusion

WCAG 2.x AA is required, in both light and dark themes. Audio-centric flows need non-audio cues, such as visible recording state, timers and results.
