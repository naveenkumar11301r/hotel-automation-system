import 'dotenv/config';

const baseUrl = process.env.HOTEL_API_URL?.replace(/\/+$/, '');
const apiKey = process.env.HOTEL_API_KEY?.trim();

if (!baseUrl) {
  throw new Error('Missing HOTEL_API_URL in server/.env');
}

if (!apiKey) {
  throw new Error('Missing HOTEL_API_KEY in server/.env');
}

export const config = {
  api: {
    baseUrl,
    apiKey,
    maxRequestsPerSecond: 5,
    requestTimeoutMs: 10000,
    maxRetries: 4,
    baseRetryDelayMs: 500,
  },
  polling: {
    intervalMs: 1500,
    bookingsRefreshIntervalMs: 15000,
  },
  hotel: {
    roomSizeRank: {
      single: 1,
      double: 2,
      family: 3,
    },
    cleanersCount: 2,
    cleaningDurationMinutes: 30,
    cleaningDeadlineMinutes: 240, // 4 hotel hours
    repairWorkersCount: 1,
    repairDurationMinutes: 45,
    repairDeadlineMinutes: 120, // 2 hotel hours
    messageDeadlineMinutes: 120, // 2 hotel hours
    safetyMessageDeadlineMinutes: 30,
    arrivalAssignmentDeadlineMinutes: 30,
  },
};
