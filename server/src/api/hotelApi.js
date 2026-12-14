import { config } from '../config.js';
import { logger } from '../utils/logger.js';

export class HotelDayFinishedError extends Error {
  constructor(message = 'The hotel day is over.', data = null) {
    super(message);
    this.name = 'HotelDayFinishedError';
    this.status = 410;
    this.data = data;
  }
}

export class HotelApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.name = 'HotelApiError';
    this.status = status;
    this.data = data;
  }
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class HotelApiClient {
  constructor() {
    this.baseUrl = config.api.baseUrl;
    this.apiKey = config.api.apiKey;
    this.maxRps = config.api.maxRequestsPerSecond;
    this.timeoutMs = config.api.requestTimeoutMs;
    this.maxRetries = config.api.maxRetries;
    this.baseRetryDelayMs = config.api.baseRetryDelayMs;
    this.requestTimestamps = [];
    this.rateLimitChain = Promise.resolve();
  }

  /**
   * Enforce a strict sliding-window limit of maxRps requests per 1000ms.
   * Serialized via rateLimitChain so concurrent callers never exceed the cap.
   */
  acquireRateLimitSlot() {
    const waitTurn = this.rateLimitChain.then(async () => {
      while (true) {
        const now = Date.now();
        this.requestTimestamps = this.requestTimestamps.filter((ts) => now - ts < 1000);
        if (this.requestTimestamps.length < this.maxRps) {
          this.requestTimestamps.push(now);
          return;
        }
        const oldest = this.requestTimestamps[0];
        const waitMs = Math.max(25, 1000 - (now - oldest) + 10);
        await sleep(waitMs);
      }
    });
    this.rateLimitChain = waitTurn.catch(() => {});
    return waitTurn;
  }

  async request(method, path, body = undefined) {
    const url = `${this.baseUrl}${path}`;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      await this.acquireRateLimitSlot();

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const headers = {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
        };

        const options = {
          method,
          headers,
          signal: controller.signal,
        };

        if (body !== undefined) {
          headers['Content-Type'] = 'application/json';
          options.body = JSON.stringify(body);
        }

        const response = await fetch(url, options);
        const text = await response.text();
        let data = null;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = { raw: text };
          }
        }

        if (response.status === 410) {
          throw new HotelDayFinishedError(data?.error || 'The hotel day is over.', data);
        }

        if (response.ok) {
          return data;
        }

        const errorMsg = data?.error || `HTTP ${response.status} on ${method} ${path}`;
        if (RETRYABLE_STATUSES.has(response.status) && attempt < this.maxRetries) {
          const delayMs = this.baseRetryDelayMs * 2 ** attempt + Math.floor(Math.random() * 200);
          logger.warn(`Transient API error (${response.status}) on ${method} ${path}, retrying`, {
            attempt: attempt + 1,
            delayMs,
            error: errorMsg,
            hotelTime: data?.hotel_time,
          });
          await sleep(delayMs);
          continue;
        }

        throw new HotelApiError(response.status, errorMsg, data);
      } catch (err) {
        if (err instanceof HotelDayFinishedError || err instanceof HotelApiError) {
          throw err;
        }

        const isTimeout = err?.name === 'AbortError';
        if (attempt < this.maxRetries) {
          const delayMs = this.baseRetryDelayMs * 2 ** attempt + Math.floor(Math.random() * 200);
          logger.warn(
            `${isTimeout ? 'Timeout' : 'Network error'} on ${method} ${path}, retrying`,
            {
              attempt: attempt + 1,
              delayMs,
              error: err?.message || String(err),
            }
          );
          await sleep(delayMs);
          continue;
        }

        throw new HotelApiError(0, err?.message || 'Network request failed');
      } finally {
        clearTimeout(timeoutId);
      }
    }

    throw new HotelApiError(0, `Exhausted retries for ${method} ${path}`);
  }

  getStatus() {
    return this.request('GET', '/status');
  }

  getRooms() {
    return this.request('GET', '/rooms');
  }

  getBookingsPage(page = 1) {
    return this.request('GET', `/bookings?page=${page}`);
  }

  async getAllBookings() {
    const firstPage = await this.getBookingsPage(1);
    const allBookings = [...(firstPage?.bookings || [])];
    const totalPages = Number(firstPage?.pages || 1);

    for (let page = 2; page <= totalPages; page += 1) {
      const pageData = await this.getBookingsPage(page);
      if (Array.isArray(pageData?.bookings)) {
        allBookings.push(...pageData.bookings);
      }
    }

    return {
      bookings: allBookings,
      report_time: firstPage?.report_time,
      hotel_time: firstPage?.hotel_time,
      pages: totalPages,
    };
  }

  getEvents(after = 0) {
    return this.request('GET', `/events?after=${after}`);
  }

  assignRoom(bookingId, room) {
    return this.request('POST', '/assign', {
      booking_id: bookingId,
      room: Number(room),
    });
  }

  cleanRoom(room) {
    return this.request('POST', '/clean', {
      room: Number(room),
    });
  }

  repairRoom(room) {
    return this.request('POST', '/repair', {
      room: Number(room),
    });
  }

  replyMessage(messageId, text, topics = [], escalate = false) {
    return this.request('POST', '/reply', {
      message_id: messageId,
      text,
      topics,
      escalate: Boolean(escalate),
    });
  }
}

export const hotelApi = new HotelApiClient();
