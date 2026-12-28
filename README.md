# OidoMusical

Aplicación web para reconocer canciones por tarareo y jugar a adivinar canciones, solo o con amigos.

- **Reconocimiento:** tarareás o grabás un fragmento y la app te dice qué canción es (ACRCloud), con links a Spotify y YouTube.
- **Juego solo:** elegís uno o más géneros, escuchás un preview de 30 s y respondés escribiendo el nombre (con sugerencias) o tarareando.
- **Multijugador:** creás una sala, invitás amigos y compiten en tiempo real por WebSocket.
- **Social:** buscar usuarios, solicitudes de amistad y perfiles públicos con bio, géneros, canciones y artistas favoritos y links a Spotify / YouTube Music.
- **Administración:** gestión de usuarios y roles, y el historial de búsquedas de cada usuario.

## Tecnologías

| Capa | Stack |
|------|-------|
| Backend | Python 3.12, FastAPI, WebSockets, MySQL / TiDB Serverless, PyJWT, google-auth |
| Frontend | React 19, Vite, react-router-dom, @react-oauth/google |
| APIs externas | ACRCloud (reconocimiento de audio), Deezer (géneros, charts y previews) |
| Deploy | Render (backend), Vercel (frontend), TiDB Serverless (base de datos) |

## Desarrollo local

### Requisitos
- Python 3.12+
- Node.js 18+
- MySQL 8+ (o una base TiDB Serverless)
- Cuenta en [ACRCloud](https://www.acrcloud.com/) (proyecto de reconocimiento de audio y de tarareo)
- Proyecto en [Google Cloud](https://console.cloud.google.com/apis/credentials) con un Client ID de OAuth 2.0 de tipo "Web application"

### Base de datos
```sql
CREATE DATABASE oido_musical;
```
Las tablas se crean y migran solas al iniciar el backend.

### Backend
```bash
cd backend
pip install -r requirements.txt
cp .env.example .env   # y completar los valores
uvicorn main:app --reload
```
Queda en http://127.0.0.1:8000.

### Frontend
```bash
cd frontend
npm install
cp .env.example .env   # y completar los valores
npm run dev
```
Queda en http://localhost:5173.

### Google OAuth
1. En Google Cloud Console, configurar la pantalla de consentimiento de OAuth.
2. Crear una credencial **OAuth 2.0 → Web application**.
3. Agregar en "Authorized JavaScript origins" `http://localhost:5173` y la URL de producción del frontend.
4. Usar el mismo Client ID en `GOOGLE_CLIENT_ID` (backend) y en `VITE_GOOGLE_CLIENT_ID` (frontend).

## Tests

### Backend
Los tests (pytest) corren contra un MySQL 8 real, en una base aparte cuyo nombre **tiene que terminar en `_test`** (por defecto `oido_test`): se crea sola si no existe, toma el esquema de `init_db()` y se vacía antes de cada test. Nunca leen `backend/.env` y no salen a la red (Deezer, ACRCloud y Google se reemplazan por fakes).

```bash
cd backend
pip install -r requirements-dev.txt
# Conexión al MySQL de pruebas (estos son los valores por defecto)
DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=root DB_PASSWORD= DB_NAME=oido_test pytest
```
En PowerShell: `$env:DB_PORT="3307"; pytest` para cambiar uno. `JWT_SECRET` tiene un valor de prueba por defecto. En GitHub Actions corren en cada PR y push a `master` (`.github/workflows/backend.yml`).

## Variables de entorno

### Backend (`backend/.env`)
| Variable | Obligatoria | Descripción |
|----------|:-----------:|-------------|
| `JWT_SECRET` | ✅ | Secreto para firmar los tokens. **Mínimo 32 caracteres**: sin él el backend no arranca. Generar con `python -c "import secrets; print(secrets.token_urlsafe(48))"` |
| `GOOGLE_CLIENT_ID` | ✅ | Client ID de OAuth de Google |
| `ACR_ACCESS_KEY` / `ACR_ACCESS_SECRET` | ✅ | Credenciales de ACRCloud. Sin ellas, `/recognize` responde 503 |
| `ACR_HOST` | | Host de ACRCloud (por defecto `identify-us-west-2.acrcloud.com`) |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | ✅ | Conexión a MySQL (`DB_PORT` por defecto 3306) |
| `DB_SSL` | | `true` para bases en la nube (TiDB Serverless: `DB_SSL=true`, `DB_PORT=4000`) |
| `FRONTEND_URL` | ✅ | Orígenes permitidos por CORS, separados por coma |
| `ADMIN_EMAILS` | | Emails (separados por coma) que quedan como admin al loguearse con Google. Ver [Administradores](#administradores) |
| `LOG_LEVEL` | | `DEBUG`, `INFO` (por defecto), `WARNING` o `ERROR` |
| `MODERATION_PROVIDER` | | `wordlist` (por defecto) o `claude`: la lista de palabras y, si pasa, Claude con criterio PG-13 |
| `ANTHROPIC_API_KEY` | | Key de la API de Claude, solo para `MODERATION_PROVIDER=claude` (sin ella se usa solo la lista) |
| `MODERATION_CLAUDE_MODEL` | | Modelo para moderar (por defecto `claude-haiku-5-5`) |
| `MODERATION_CLAUDE_TIMEOUT` | | Espera máxima de Claude en segundos (por defecto `3`) |
| `MODERATION_FAIL_MODE` | | Si Claude falla: `open` (por defecto) deja pasar el texto y lo marca para revisar en el panel de admin; `closed` lo rechaza |

Las variables reales del entorno tienen prioridad sobre el archivo `.env`.

### Frontend (`frontend/.env`)
| Variable | Descripción |
|----------|-------------|
| `VITE_API_URL` | URL del backend, sin `/` final (local: `http://localhost:8000`) |
| `VITE_GOOGLE_CLIENT_ID` | El mismo Client ID que `GOOGLE_CLIENT_ID` |

## Autenticación

- El login es solo con **Google**. El frontend obtiene un ID token de Google y lo envía a `POST /auth/google`. El backend lo verifica y devuelve un JWT propio, que dura 24 horas.
- **Primer login:** se crea el usuario. El username sale del nombre de la cuenta de Google; si ya existe o es muy largo, se ajusta automáticamente (`Juan Pérez-2`).
- **Cuenta existente:** si ya hay un usuario con ese email, se le vincula la cuenta de Google.
- **Uso del token:** el JWT va en `Authorization: Bearer <token>`. En el WebSocket va en el primer mensaje, `{"type": "auth", "token": "<jwt>"}`, y no en la URL, para que no quede en los logs de acceso. Si no llega en 5 segundos, se cierra la conexión.

### Administradores
- **Crear admins:** en una base nueva, el primer admin se crea poniendo su email en `ADMIN_EMAILS`. Al loguearse con Google (con el email verificado), el usuario queda como `admin`. Sacar un email de la lista **no** le quita el rol.
- **Gestión desde el panel** (`/admin`), un admin puede:
  - promover o degradar a otros usuarios, pero no cambiar su propio rol;
  - editar usernames y emails;
  - eliminar usuarios, salvo a sí mismo.
- **Siempre queda al menos un admin:** el sistema no permite degradar ni eliminar al último.
- **Revocación inmediata:** los permisos de admin se leen siempre desde la base, así que degradar a alguien tiene efecto en el momento.
- **Limitación:** los admins no tienen acceso a las secciones de usuario (reconocer, amigos). La app los redirige siempre al panel.

## Juego

Los previews de 30 s y los géneros vienen de los charts de Deezer.

### Reglas
1. Suena una canción. Cualquier jugador puede presionar **PARAR** (una vez por ronda).
2. Quien para tiene **30 s** para responder: **escribe el nombre** y elige la canción entre las sugerencias (búsqueda en Deezer, tolera errores de tipeo), o **la tararea** y ACRCloud decide si es la canción que sonaba. El servidor valida la respuesta; cuenta como correcta otra versión de la misma canción (por ejemplo "Remastered" o "Live"). Mientras se analiza el tarareo el tiempo se pausa, y si el reconocimiento falla no cuenta como respuesta.
3. **Si acierta:** +1 punto y termina la ronda.
4. **Si elige otra canción, su tarareo no coincide, se le acaba el tiempo o elige "Me rindo":** pierde su PARAR en esa ronda y la canción **sigue desde donde se pausó** para el resto.
5. **"Seguir escuchando":** el que paró renuncia a responder, pierde su PARAR y la canción sigue hasta completar los 30 s, aunque ya nadie más pueda parar.
6. **Fin de la ronda sin ganador:** cuando se cumplen 30 s de escucha en total, la canción se revela. También se revela en el momento si alguien falla (se equivoca, se le acaba el tiempo, elige "Me rindo" o se desconecta) y ya nadie más puede parar.
7. El tiempo de pensar **no** descuenta de los 30 s de escucha.

En el **modo solo** PARAR no tiene límite: podés parar y seguir escuchando las veces que quieras dentro de los 30 s. Acertar, equivocarse, elegir "Me rindo" o que se acabe el tiempo de pensar terminan la ronda y revelan la canción. No hay puntos, pero se cuentan las canciones adivinadas (ver Resultados y publicaciones). Las reglas 2 y 7 son iguales que en multijugador.

### Salas multijugador
- El creador elige a quién invitar entre sus amigos. Los invitados ven la sala en `/game`.
- El creador elige los géneros, inicia la partida, avanza de ronda y puede volver al lobby o cerrar la sala.
- **Si el creador sale de la sala, se cierra para todos.** Si recarga la página o pierde la conexión, tiene 30 segundos para volver antes de que se cierre.
- Las salas viven **en la memoria del servidor**: se pierden si el backend se reinicia, y por eso Render corre con un solo worker.

### Jugar o retar con una publicación
- En una publicación de canción (si Deezer la encontró) hay dos botones: **"Jugar esta canción"** abre el modo solo con esa canción como primera ronda, y **"Retar a <autor>"** crea una sala que invita al autor con esa canción como primera ronda de la primera partida.
- Solo se puede jugar una publicación que podés ver (la tuya o la de un amigo, y que no esté oculta por reportes). No podés retarte con tu propia publicación.
- El cliente nunca recibe la respuesta: igual que siempre, recibe solo el preview y el servidor valida lo que respondas. Si a la hora de empezar Deezer ya no tiene la canción, la sala sigue con una al azar.

### Resultados y publicaciones
- El servidor guarda cómo le fue a cada jugador en la tabla `game_results`, con lo que contó él mismo (las respuestas las valida el servidor), así nadie puede publicar un puntaje inventado.
- **Salas:** se guarda el resultado de cada jugador (puntos, puesto entre los que estaban en la sala, cantidad de jugadores y rondas) cuando el creador vuelve al lobby, cuando la sala se cierra o cuando el jugador sale a mitad de partida (con "Salir de la sala" o porque no volvió a tiempo). Solo si se terminó al menos una ronda. A cada jugador conectado le llega `game_result`.
- **Solo:** una partida va desde "Jugar" hasta "Terminar partida". Cada ronda cuenta cuando se responde o se revela; pedir otra canción sin resolver la anterior la cuenta como errada. Se guardan las canciones adivinadas, las rondas y la mejor racha. Si salís de la pantalla sin terminar, se guarda igual (sin preguntar).
- Al terminar, la app pregunta si querés publicarlo en el feed de tus amigos, con un comentario opcional (moderado). La publicación (`POST /posts` con `{ type: "game", resultId, comment }`) copia los datos del resultado guardado, que tiene que ser tuyo, de las últimas 24 horas y no publicado antes.

## API

Todas las rutas, salvo `/health` y `/auth/google`, requieren `Authorization: Bearer <token>`.

### Autenticación y perfil
| Método | Ruta | Descripción |
|--------|------|-------------|
| POST | `/auth/google` | Login con un ID token de Google: `{ credential }` → `{ token, user }` |
| GET | `/auth/me` | Usuario actual |
| PUT | `/auth/profile` | Cambiar `username` (de 3 a 50 caracteres) y/o `avatar`. Devuelve un token nuevo |
| GET | `/profile/extras` | Bio, favoritos y links del usuario actual |
| PUT | `/profile/extras` | Cambiar `bio` (máx. 160), `genre_ids`, `song_ids`, `artist_ids` (máx. 5 cada uno, ids de Deezer), `spotify_url` (`https://open.spotify.com/...`) y/o `youtube_music_url` (`https://music.youtube.com/...`). Los campos que no se mandan no cambian; `""` o `[]` los borran |
| GET | `/profile/search/tracks?q=` | Buscar canciones en Deezer para los favoritos |
| GET | `/profile/search/artists?q=` | Buscar artistas en Deezer para los favoritos |
| GET | `/profile/tracks/{id}/preview` | URL de preview nueva de una canción (las de Deezer vencen, por eso no se guardan) |

### Reconocimiento
| Método | Ruta | Descripción |
|--------|------|-------------|
| POST | `/recognize` | `multipart/form-data` con el campo `audio`: webm, mp4/m4a o aac, máximo 5 MB |
| GET | `/health` | Estado del servidor (sin auth) |

### Historial
| Método | Ruta | Descripción |
|--------|------|-------------|
| GET | `/history` | Canciones guardadas (últimas 50) |
| POST | `/history` | Guardar una canción |
| DELETE | `/history` | Limpiar el historial (se ocultan los registros, no se borran) |

### Social
| Método | Ruta | Descripción |
|--------|------|-------------|
| GET | `/social/search?q=` | Buscar usuarios, con el estado de amistad de cada uno |
| POST | `/social/friends/request` | Enviar una solicitud: `{ receiver_id }`. Si el otro ya te había enviado una, se aceptan las dos |
| GET | `/social/friends/requests` | Solicitudes recibidas pendientes |
| PUT | `/social/friends/requests/{id}/accept` | Aceptar una solicitud |
| PUT | `/social/friends/requests/{id}/reject` | Rechazar una solicitud |
| GET | `/social/friends` | Lista de amigos |
| DELETE | `/social/friends/{friendship_id}` | Eliminar un amigo |
| GET | `/social/users/{id}` | Perfil público, con los mismos campos que `/profile/extras` |

### Juego (solo)
| Método | Ruta | Descripción |
|--------|------|-------------|
| GET | `/game/genres` | Géneros de Deezer |
| GET | `/game/song?genre_ids=&genre_ids=&new_run=` | Canción nueva de alguno de los géneros (sin géneros = todos; `genre_id` sigue andando): `{ sessionToken, previewUrl, humEnabled }`. `new_run=true` empieza una partida nueva (guarda la anterior si había); si no, la canción suma a la partida actual. `post_id` juega la canción de esa publicación (tenés que poder verla) |
| GET | `/game/search?q=` | Sugerencias mientras se escribe la respuesta (Deezer, tolera errores de tipeo): `{ results: [{ id, title, artist, cover }] }` |
| POST | `/game/answer` | Responder escribiendo: `{ sessionToken, trackId }` (la sugerencia elegida) → `{ correct, song, guess }` |
| POST | `/game/hum` | Responder tarareando (multipart: `sessionToken`, `audio`) → `{ correct, song, heard }`. Si ACRCloud falla no cuenta como respuesta |
| POST | `/game/reveal?sessionToken=` | Revelar sin responder → `{ song }` |
| POST | `/game/solo/finish` | Terminar la partida: la guarda y devuelve `{ result: { resultId, mode, score, rounds, bestStreak, ... } }` (`null` si no se jugó ninguna ronda) |

### Juego (salas)
| Método | Ruta | Descripción |
|--------|------|-------------|
| POST | `/game/rooms` | Crear una sala: `{ invited_ids }`, que tienen que ser amigos. Con `post_id` es un reto: la primera ronda es la canción de esa publicación y su autor tiene que estar invitado |
| GET | `/game/rooms` | Salas que creaste o a las que te invitaron |
| DELETE | `/game/rooms/{room_id}` | Cerrar una sala (solo el creador) |
| POST | `/game/rooms/{room_id}/hum` | Responder tarareando (multipart `audio`, solo quien paró). El resultado llega por el WebSocket |
| WS | `/game/ws/{room_id}` | Conexión de juego. El primer mensaje autentica: `{"type": "auth", "token": "<jwt>"}` |

**Mensajes del cliente al servidor:**

| Mensaje | Descripción |
|---------|-------------|
| `auth` (con `token`) | Autenticarse. Tiene que ser el primer mensaje, dentro de los 5 segundos |
| `set_mode` (con `mode`: `in_person` u `online`) | Elegir el tipo de partida en el lobby (solo el creador) |
| `start` (con `genres`) | Iniciar la partida (solo el creador) |
| `stop` | Presionar PARAR |
| `answer` (con `trackId`) | Responder con la sugerencia elegida |
| `keep_listening` | Renunciar a responder y seguir escuchando |
| `give_up` | "Me rindo" |
| `next_round` | Pasar a la ronda siguiente (solo el creador) |
| `back_to_lobby` | Volver al lobby (solo el creador) |
| `leave` | Salir de la sala sin período de gracia; si es el creador, la sala se cierra |

**Mensajes del servidor al cliente:**

| Mensaje | Descripción |
|---------|-------------|
| `state` | Estado actual de la sala al conectarse (incluye `mode`, y `challenge` si la primera ronda todavía va a ser la canción de una publicación) |
| `players` | Lista de jugadores |
| `player_event` | Otro jugador entró, salió, se desconectó, volvió o no volvió a tiempo. Trae `event` (`joined`, `left`, `disconnected`, `reconnected`, `timeout`), `userId` y `username`. No lo recibe el jugador del evento |
| `mode` | El creador cambió el tipo de partida |
| `game_start` | Empieza una canción, con `previewUrl` |
| `player_stopped` | Alguien presionó PARAR. Trae `thinkSeconds` y `humEnabled` |
| `answer_checking` | Se está analizando el tarareo de quien paró (el tiempo se pausa) |
| `answer_resume` | No se pudo analizar el tarareo: no cuenta y sigue el tiempo (`thinkRemaining`) |
| `answer_wrong` | Alguien se equivocó, se le acabó el tiempo o se rindió (`reason`, `guess`). Trae `offset` para seguir la canción desde donde se pausó |
| `keep_listening` | Alguien eligió seguir escuchando. Trae `offset` |
| `round_won` | Alguien acertó. Trae `song`, `scores` y `method` (`typed` o `hum`) |
| `round_lost` | Nadie acertó. Trae `song` y `scores` |
| `back_to_lobby` | La sala volvió al lobby |
| `game_result` | Terminó la partida para vos (vuelta al lobby, sala cerrada o saliste): `result` con `resultId`, `mode`, `score`, `rounds`, `place` y `players`, para ofrecer publicarlo |
| `room_closed` | El creador cerró la sala |
| `error` | Error, con `message` |

### Administración (solo admin)
| Método | Ruta | Descripción |
|--------|------|-------------|
| GET | `/admin/users` | Listar usuarios |
| PUT | `/admin/users/{id}` | Editar `username`, `email` y/o `role` |
| DELETE | `/admin/users/{id}` | Eliminar un usuario |
| GET | `/admin/users/{id}/search-log` | Todas las búsquedas del usuario (últimas 200) |
| GET | `/admin/users/{id}/saved` | Historial guardado del usuario |

## Base de datos

Las tablas se crean y migran en `init_db()` (`backend/database.py`) al iniciar el backend.

| Tabla | Contenido |
|-------|-----------|
| `users` | `id`, `username` (único, hasta 50 caracteres), `email` (único), `google_id` (único), `role` (`user`/`admin`), `avatar`, `created_at`. `password_hash` quedó de la versión con contraseña y ya no se usa |
| `search_history` | Canciones guardadas por cada usuario: `title`, `artist`, `album`, `spotify_url`, `youtube_url`, `hidden` (borrado lógico), `created_at`. Única por (usuario, título, artista) |
| `search_log` | Registro automático de cada resultado de `/recognize`, con `score`. Lo ve el admin |
| `friendships` | `sender_id`, `receiver_id`, `status` (`pending`/`accepted`), fechas |
| `game_results` | Resultado de cada jugador en cada partida terminada: `mode` (`solo`, `in_person`, `online`), `game_key` (agrupa a los jugadores de una partida en sala), `score` (puntos o canciones adivinadas), `rounds`, `place`, `players`, `best_streak` (solo), `posted` (ya se publicó) |

## Logs

- **Formato:** el backend escribe a stdout con `fecha nivel módulo [request_id] mensaje`.
- **Request ID:** cada request HTTP tiene un ID, que se toma de `X-Request-ID` o se genera, y se devuelve en la respuesta. Sirve para encontrar en los logs de Render todo lo que pasó en un request.
- **WebSocket:** los logs del juego incluyen `room=` y `user_id=`.

## Deploy

- **Backend:** Render, con el blueprint `render.yaml`.
  - `startCommand` usa `--workers 1`, porque las salas viven en memoria.
  - Las variables con `sync: false` se cargan en el dashboard.
  - El plan gratuito duerme el servicio cuando está inactivo. El frontend reintenta mientras el backend despierta.
- **Frontend:** Vercel. Con `vercel.json`, todas las rutas van a `index.html` (SPA). Cargar `VITE_API_URL` y `VITE_GOOGLE_CLIENT_ID` en las variables de entorno del proyecto.
- **Base de datos:** TiDB Serverless, con `DB_SSL=true` y `DB_PORT=4000`.

## Estructura del proyecto

```
oidoMusical/
├── backend/
│   ├── main.py            # App FastAPI, CORS, middleware de logs, /recognize, /health
│   ├── auth.py            # Login con Google, JWT, perfil, admins (ADMIN_EMAILS)
│   ├── admin.py           # Gestión de usuarios y roles
│   ├── history.py         # Historial guardado del usuario
│   ├── social.py          # Búsqueda de usuarios, amistades, perfil público
│   ├── profile_extras.py  # Bio, favoritos y links del perfil; búsqueda en Deezer
│   ├── game.py            # Juego: modo solo (REST) y salas multijugador (WebSocket)
│   ├── game_results.py    # Resultados de partidas guardados por el servidor (#54)
│   ├── database.py        # Pool de MySQL, creación y migración de tablas
│   ├── logging_config.py  # Logger centralizado con request ID
│   ├── requirements.txt
│   └── .env.example
├── frontend/
│   ├── src/
│   │   ├── App.jsx                   # Rutas y navbar
│   │   ├── main.jsx                  # Entry point (Router, GoogleOAuthProvider, AuthProvider)
│   │   ├── App.css / index.css       # Estilos y tema claro/oscuro
│   │   ├── context/AuthContext.jsx   # Sesión y login con Google
│   │   ├── components/
│   │   │   ├── AudioRecorder.jsx     # Grabación y resultados del reconocimiento
│   │   │   ├── WaveformPlayer.jsx    # Reproductor con forma de onda
│   │   │   ├── SearchHistory.jsx     # Historial guardado
│   │   │   ├── ProfileExtras.jsx     # Bio, favoritos y links (vista)
│   │   │   ├── ProfileExtrasEditor.jsx # Bio, favoritos y links (edición)
│   │   │   └── ProtectedRoute.jsx    # Rutas que requieren login
│   │   ├── pages/
│   │   │   ├── Login.jsx             # Login con Google
│   │   │   ├── Profile.jsx           # Mi perfil (username, avatar, bio y favoritos)
│   │   │   ├── PublicProfile.jsx     # Perfil de otro usuario
│   │   │   ├── Friends.jsx           # Amigos y solicitudes
│   │   │   ├── GameRooms.jsx         # Salas: crear, unirse, cerrar
│   │   │   ├── Game.jsx              # Partida multijugador (WebSocket)
│   │   │   ├── SoloGame.jsx          # Modo solo
│   │   │   ├── Admin.jsx             # Panel de administración
│   │   │   └── UserDetail.jsx        # Detalle de usuario (admin)
│   │   └── utils/                    # Llamadas a la API (history, social, gameRooms, profile)
│   ├── vercel.json
│   └── .env.example
├── render.yaml
└── README.md
```
