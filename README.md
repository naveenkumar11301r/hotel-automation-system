# Azzurro Hotels Operations Automation System

An automated hotel operations backend built with Node.js (ES Modules) that polls the Azzurro Hotels API in real time to manage room allocations, guest arrivals, housekeeping, maintenance repairs, guest messages, and operational notices.

## Technology Stack

- **Runtime:** Node.js 18+ (tested on Node.js 24)
- **Language:** Modern JavaScript (ES6+, ES Modules)
- **HTTP Client:** Native `fetch` API with `AbortController`
- **Configuration:** `dotenv`

## Project Structure

```text
hotel-automation/
  README.md
  server/
    src/
      api/
        hotelApi.js          # Rate-limited HTTP client (max 5 req/s) with retries & 410 handling
      managers/
        roomManager.js       # Room suitability, comment parsing, serialized assignments
        cleaningManager.js   # Housekeeping queue (2 concurrent cleaners, 30m/room, 4h SLA)
        guestManager.js      # Message topic detection, replies, escalations & 1-worker repairs
        noticeManager.js     # Plain-English notice parsing, room reservations & relocations
      utils/
        logger.js            # Console + persistent file logger with secret redaction
        time.js              # 24h/12h hotel time parser and SLA math helpers
      config.js              # Environment validation and hotel operational constants
      index.js               # Main polling engine and event router
    .env.example             # Environment variable template
    .gitignore               # Excludes node_modules, .env, and logs
    package.json
    package-lock.json
```

## Installation

1. Navigate to the `server` directory:
   ```bash
   cd server
   ```
2. Install dependencies:
   ```bash
   npm install
   ```

## Environment Variable Setup

1. Copy the example environment file:
   ```bash
   cp .env.example .env
   ```
   *(On Windows PowerShell: `Copy-Item .env.example .env`)*
2. Edit `server/.env` and set your API URL and key:
   ```env
   HOTEL_API_URL=https://ai-interview.azzurrohotels.com/api/hotel/v1
   HOTEL_API_KEY=YOUR_API_KEY
   ```

> **Security Note:** Never commit `server/.env` or `server/logs/` to version control.

## Running the Application

From the `server/` directory:

```bash
npm start
```

The engine will:
1. Load configuration from `server/.env`.
2. Sync initial status, rooms, and all paginated bookings.
3. Continuously poll `GET /status` and `GET /events?after=<cursor>`.
4. Stop automatically when `finished: true` or `HTTP 410` indicates the hotel day has ended.

## Main Managers & Responsibilities

- **`HotelApiClient` (`src/api/hotelApi.js`)**
  Enforces a strict 5 requests/second sliding-window rate limit, attaches `Authorization: Bearer` headers, retries transient `503`/network errors with exponential backoff, paginates `/bookings`, and detects end-of-day (`HTTP 410`).
- **`RoomManager` (`src/managers/roomManager.js`)**
  Parses structured booking fields and natural-language comments (upgrades, wheelchair/step-free floor-1 requirements, floor bounds), serializes all `POST /assign` calls through an async queue, verifies fresh `GET /rooms` state before every assignment, and prevents duplicate room bookings.
- **`CleaningManager` (`src/managers/cleaningManager.js`)**
  Tracks checkout and dirty rooms, prioritizes notice-affected rooms and oldest dirty rooms (4-hour SLA), enforces the 2-cleaner concurrency limit, and never cleans occupied rooms.
- **`GuestManager` (`src/managers/guestManager.js`)**
  Classifies `message.received` events across topics (`safety`, `refund`, `room_problem`, `noise`, `late_arrival`, `early_checkin`, `lost_property`, `question`), enforces `escalate: true` on `safety`/`refund` without promising refunds, and manages the 1-person repair queue with a 55-hotel-minute stuck-repair timeout.
- **`NoticeManager` (`src/managers/noticeManager.js`)**
  Dynamically parses plain-English notices for affected rooms, deadlines, and hold durations; reserves affected rooms; relocates occupants only when suitable alternatives exist; prioritizes cleaning; and verifies compliance against live room state.
