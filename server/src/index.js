import { config } from './config.js';
import { hotelApi, HotelDayFinishedError } from './api/hotelApi.js';
import { RoomManager } from './managers/roomManager.js';
import { CleaningManager } from './managers/cleaningManager.js';
import { GuestManager } from './managers/guestManager.js';
import { NoticeManager } from './managers/noticeManager.js';
import { logger } from './utils/logger.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getEventKey(event) {
  if (event?.event_id !== undefined && event?.event_id !== null) {
    return `event_id:${event.event_id}`;
  }
  if (event?.id !== undefined && event?.id !== null) {
    return `id:${event.id}`;
  }
  return `sig:${event?.type || 'unknown'}:${event?.occurred_at || event?.hotel_time || ''}:${JSON.stringify(event)}`;
}

class HotelAutomationEngine {
  constructor() {
    this.roomManager = new RoomManager();
    this.cleaningManager = new CleaningManager();
    this.guestManager = new GuestManager(this.roomManager);
    this.noticeManager = new NoticeManager(this.roomManager);

    this.lastEventId = 0;
    this.processedEventKeys = new Set();
    this.hotelTime = null;
    this.lastBookingsSyncAt = 0;
    this.running = true;
  }

  async syncInitialState() {
    const status = await hotelApi.getStatus();
    this.hotelTime = status?.hotel_time || this.hotelTime;

    if (status?.finished) {
      logger.info('Hotel day is already finished', { status, hotelTime: this.hotelTime });
      this.running = false;
      return false;
    }

    const [roomsRes, bookingsRes] = await Promise.all([
      hotelApi.getRooms(),
      hotelApi.getAllBookings(),
    ]);

    this.hotelTime = roomsRes?.hotel_time || bookingsRes?.hotel_time || this.hotelTime;
    this.roomManager.syncBookings(bookingsRes?.bookings || []);
    this.cleaningManager.reconcileWithRooms(roomsRes?.rooms || [], this.hotelTime);
    this.lastBookingsSyncAt = Date.now();

    logger.info('Initialized hotel automation state', {
      roomsCount: (roomsRes?.rooms || []).length,
      bookingsCount: (bookingsRes?.bookings || []).length,
      endsAt: status?.ends_at,
      hotelTime: this.hotelTime,
    });

    return true;
  }

  async refreshBookingsIfStale() {
    if (Date.now() - this.lastBookingsSyncAt < config.polling.bookingsRefreshIntervalMs) {
      return;
    }
    const bookingsRes = await hotelApi.getAllBookings();
    this.roomManager.syncBookings(bookingsRes?.bookings || []);
    this.lastBookingsSyncAt = Date.now();
  }

  async routeEvent(event) {
    const key = getEventKey(event);
    if (this.processedEventKeys.has(key)) {
      logger.debug(`Skipping duplicate event ${key}`, { hotelTime: this.hotelTime });
      return;
    }
    this.processedEventKeys.add(key);

    const eventTime = event?.occurred_at || event?.hotel_time || this.hotelTime;
    const type = event?.type;
    logger.info(`Processing event: ${type}`, {
      eventId: event?.event_id || event?.id,
      hotelTime: eventTime,
    });

    const reservedRooms = this.noticeManager.getReservedRooms(eventTime);

    switch (type) {
      case 'booking.created':
      case 'booking.changed':
      case 'booking.cancelled':
      case 'guest.arrived':
        await this.roomManager.handleBookingEvent(event, eventTime, reservedRooms);
        break;

      case 'guest.checked_out':
      case 'checkout':
        this.cleaningManager.handleEvent(event, eventTime);
        await this.roomManager.handleBookingEvent(event, eventTime, reservedRooms);
        break;

      case 'cleaning.finished':
      case 'room.cleaned':
      case 'room.dirty':
        this.cleaningManager.handleEvent(event, eventTime);
        break;

      case 'message.received':
        await this.guestManager.handleMessageEvent(event, eventTime);
        break;

      case 'repair.finished':
      case 'room.broken':
      case 'repair.needed':
        this.guestManager.handleRepairEvent(event, eventTime);
        break;

      case 'notice':
      case 'notice.received':
      case 'inspection.notice':
        await this.noticeManager.handleNoticeEvent(event, eventTime);
        break;

      default:
        logger.warn(`Unhandled event type: ${type}`, { event, hotelTime: eventTime });
        break;
    }
  }

  async runCycle() {
    const status = await hotelApi.getStatus();
    this.hotelTime = status?.hotel_time || this.hotelTime;

    if (status?.finished) {
      logger.info('Hotel day finished (status.finished=true). Stopping automation.', {
        status,
        hotelTime: this.hotelTime,
      });
      this.running = false;
      return;
    }

    const eventsRes = await hotelApi.getEvents(this.lastEventId);
    this.hotelTime = eventsRes?.hotel_time || this.hotelTime;
    const events = Array.isArray(eventsRes?.events) ? eventsRes.events : [];

    // Process safety messages first if multiple events arrive together
    const sortedEvents = [...events].sort((a, b) => {
      const aSafety = a?.type === 'message.received' ? 0 : 1;
      const bSafety = b?.type === 'message.received' ? 0 : 1;
      return aSafety - bSafety;
    });

    for (const event of sortedEvents) {
      await this.routeEvent(event);
    }

    if (typeof eventsRes?.next === 'number' && eventsRes.next > this.lastEventId) {
      this.lastEventId = eventsRes.next;
    }

    await this.refreshBookingsIfStale();

    // Run manager ticks using fresh room/booking state
    await this.noticeManager.tick(this.hotelTime);

    const priorityCleaningRooms = this.noticeManager.getPriorityCleaningRooms();
    await this.cleaningManager.tick(this.hotelTime, priorityCleaningRooms);

    await this.guestManager.processRepairQueue(this.hotelTime);

    const reservedRooms = this.noticeManager.getReservedRooms(this.hotelTime);
    await this.roomManager.processWaitingGuests(this.hotelTime, reservedRooms);
    await this.roomManager.assignExpectedBookings(this.hotelTime, reservedRooms);
  }

  async start() {
    logger.info('Starting Azzurro Hotels Automation Engine');

    try {
      const active = await this.syncInitialState();
      if (!active) return;

      while (this.running) {
        try {
          await this.runCycle();
        } catch (err) {
          if (err instanceof HotelDayFinishedError) {
            logger.info('Hotel day finished (HTTP 410). Stopping automation.', {
              hotelTime: this.hotelTime,
            });
            this.running = false;
            break;
          }
          logger.error('Error during automation cycle; continuing on next poll', {
            error: err?.message || String(err),
            status: err?.status,
            hotelTime: this.hotelTime,
          });
        }

        if (this.running) {
          await sleep(config.polling.intervalMs);
        }
      }
    } catch (err) {
      if (err instanceof HotelDayFinishedError) {
        logger.info('Hotel day finished (HTTP 410). Stopping automation.');
        return;
      }
      logger.error('Fatal error during automation startup', {
        error: err?.message || String(err),
      });
      process.exitCode = 1;
    }

    logger.info('Azzurro Hotels Automation Engine stopped cleanly.');
  }

  stop() {
    logger.info('Shutdown signal received; stopping after current cycle...');
    this.running = false;
  }
}

const engine = new HotelAutomationEngine();

process.on('SIGINT', () => engine.stop());
process.on('SIGTERM', () => engine.stop());

engine.start();
