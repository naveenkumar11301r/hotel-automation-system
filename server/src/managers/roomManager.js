import { config } from '../config.js';
import { hotelApi, HotelDayFinishedError } from '../api/hotelApi.js';
import { logger } from '../utils/logger.js';
import { diffMinutes, parseHotelTime } from '../utils/time.js';

const { roomSizeRank, arrivalAssignmentDeadlineMinutes } = config.hotel;

const FLOOR_WORDS = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  '1st': 1,
  '2nd': 2,
  '3rd': 3,
  '4th': 4,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
};

function parseFloorToken(token) {
  if (!token) return null;
  const t = token.toLowerCase().trim();
  if (FLOOR_WORDS[t] !== undefined) return FLOOR_WORDS[t];
  const n = Number(t);
  return Number.isInteger(n) && n >= 1 && n <= 4 ? n : null;
}

export class RoomManager {
  constructor() {
    this.bookingsById = new Map();
    this.waitingGuests = new Map(); // booking_id -> { arrivedAtHotelTime, booking }
    this.assignedBookings = new Set();
    this.reservedRoomToBooking = new Map(); // roomNumber -> bookingId (prevents duplicate assignments to expected bookings)
    this.inFlightRooms = new Set(); // rooms currently being assigned via POST /assign
    this.brokenRooms = new Set();
    this.assignmentQueue = Promise.resolve();
  }

  withAssignmentLock(task) {
    const run = this.assignmentQueue.then(task, task);
    this.assignmentQueue = run.catch(() => {});
    return run;
  }

  releaseBookingReservation(bookingId, specificRoom = null) {
    if (specificRoom !== null && specificRoom !== undefined) {
      const roomNum = Number(specificRoom);
      if (this.reservedRoomToBooking.get(roomNum) === bookingId) {
        this.reservedRoomToBooking.delete(roomNum);
      }
      return;
    }
    for (const [roomNum, ownerId] of this.reservedRoomToBooking.entries()) {
      if (ownerId === bookingId) {
        this.reservedRoomToBooking.delete(roomNum);
      }
    }
  }

  syncBookings(bookings = []) {
    const activeIds = new Set();
    for (const b of bookings) {
      if (!b?.booking_id) continue;
      activeIds.add(b.booking_id);
      const existing = this.bookingsById.get(b.booking_id);
      const merged = {
        ...existing,
        ...b,
      };
      // Preserve locally completed assignment if /bookings snapshot is stale (older report_time)
      const isTerminal =
        b.status === 'cancelled' || b.status === 'checked_out' || b.status === 'lost';
      if (this.assignedBookings.has(b.booking_id) && !b.room && existing?.room && !isTerminal) {
        merged.room = existing.room;
        merged.status = existing.status;
      }
      this.bookingsById.set(b.booking_id, merged);

      if (isTerminal) {
        this.waitingGuests.delete(b.booking_id);
        this.releaseBookingReservation(b.booking_id);
      } else if (merged.room) {
        this.assignedBookings.add(b.booking_id);
        this.reservedRoomToBooking.set(Number(merged.room), b.booking_id);
        this.waitingGuests.delete(b.booking_id);
      }
    }

    for (const id of this.waitingGuests.keys()) {
      if (!activeIds.has(id)) {
        this.waitingGuests.delete(id);
      }
    }
  }

  markRoomBroken(roomNumber) {
    this.brokenRooms.add(Number(roomNumber));
  }

  markRoomRepaired(roomNumber) {
    this.brokenRooms.delete(Number(roomNumber));
  }

  /**
   * Derive effective room requirements from structured fields AND natural-language comments.
   */
  parseBookingRequirements(booking) {
    const baseType = (booking?.room_type || 'single').toLowerCase();
    let minRank = roomSizeRank[baseType] || 1;
    let stepFree = Boolean(booking?.step_free);
    const comment = (booking?.comment || '').toLowerCase();

    if (Number(booking?.children || 0) > 0) {
      minRank = Math.max(minRank, roomSizeRank.family);
    }

    // Comment-based room size upgrades
    if (/\b(family|kids|children|crib|cot|baby|toddler)\b/.test(comment)) {
      minRank = Math.max(minRank, roomSizeRank.family);
    } else if (
      /\b(bigger bed|larger bed|bigger room|larger room|double bed|sister.*joining|partner.*joining|friend.*joining|two of us|2 people|upgrade)\b/.test(
        comment
      )
    ) {
      minRank = Math.max(minRank, Math.min(roomSizeRank.family, minRank + 1));
      minRank = Math.max(minRank, roomSizeRank.double);
    }

    // Comment-based accessibility / step-free requirements
    if (
      /\b(wheelchair|step[- ]?free|ground floor|first floor|floor 1|no stairs|cannot climb|mobility|crutches|walker|disabled|accessibility)\b/.test(
        comment
      )
    ) {
      stepFree = true;
    }

    const preferHighFloor = !stepFree && /\b(high floor|top floor|upper floor|quiet)\b/.test(comment);

    let minFloor = null;
    let maxFloor = null;

    const minFloorMatch = comment.match(
      /\b(?:floor\s+(\d|first|second|third|fourth|1st|2nd|3rd|4th)\s+(?:or\s+higher|and\s+above|\+)|at\s+least\s+(?:the\s+)?(\d|first|second|third|fourth|1st|2nd|3rd|4th)\s+floor|(\d|first|second|third|fourth|1st|2nd|3rd|4th)\s+floor\s+or\s+higher)\b/i
    );
    if (minFloorMatch) {
      minFloor = parseFloorToken(minFloorMatch[1] || minFloorMatch[2] || minFloorMatch[3]);
    }

    const maxFloorMatch = comment.match(
      /\b(?:nothing\s+above\s+(?:the\s+)?(?:floor\s+)?(\d|first|second|third|fourth|1st|2nd|3rd|4th)(?:\s+floor)?|no\s+higher\s+than\s+(?:the\s+)?(?:floor\s+)?(\d|first|second|third|fourth|1st|2nd|3rd|4th)(?:\s+floor)?|(?:floor\s+)?(\d|first|second|third|fourth|1st|2nd|3rd|4th)(?:\s+floor)?\s+or\s+lower)\b/i
    );
    if (maxFloorMatch) {
      maxFloor = parseFloorToken(maxFloorMatch[1] || maxFloorMatch[2] || maxFloorMatch[3]);
    }

    if (stepFree) {
      minFloor = 1;
      maxFloor = 1;
    }

    return {
      minRank,
      stepFree,
      preferHighFloor,
      minFloor,
      maxFloor,
    };
  }

  isRoomSuitable(room, requirements, reservedRooms = new Set()) {
    if (!room) return false;
    if (room.occupied_by !== null) return false;
    if (room.clean !== true) return false;
    if (room.cleaner_inside === true) return false;
    if (reservedRooms.has(room.room)) return false;
    if (this.inFlightRooms.has(room.room)) return false;
    if (this.reservedRoomToBooking.has(room.room)) return false;
    if (this.brokenRooms.has(room.room)) return false;
    for (const b of this.bookingsById.values()) {
      if (
        Number(b.room) === room.room &&
        b.status !== 'cancelled' &&
        b.status !== 'checked_out' &&
        b.status !== 'lost'
      ) {
        return false;
      }
    }

    const rank = roomSizeRank[room.type] || 0;
    if (rank < requirements.minRank) return false;
    if (requirements.stepFree && room.floor !== 1) return false;
    if (requirements.minFloor !== null && room.floor < requirements.minFloor) return false;
    if (requirements.maxFloor !== null && room.floor > requirements.maxFloor) return false;

    return true;
  }

  findBestRoom(booking, rooms, reservedRooms = new Set()) {
    const req = this.parseBookingRequirements(booking);
    const candidates = (rooms || []).filter((r) => this.isRoomSuitable(r, req, reservedRooms));

    if (candidates.length === 0) {
      return null;
    }

    candidates.sort((a, b) => {
      const rankDiffA = (roomSizeRank[a.type] || 0) - req.minRank;
      const rankDiffB = (roomSizeRank[b.type] || 0) - req.minRank;
      // 1. Prefer smallest suitable room so larger rooms stay available for bigger bookings
      if (rankDiffA !== rankDiffB) return rankDiffA - rankDiffB;

      // 2. If guest does not need step-free, preserve floor 1 rooms for step-free guests
      if (!req.stepFree) {
        const aIsFloor1 = a.floor === 1 ? 1 : 0;
        const bIsFloor1 = b.floor === 1 ? 1 : 0;
        if (aIsFloor1 !== bIsFloor1) return aIsFloor1 - bIsFloor1;
      }

      // 3. Respect high-floor / quiet preference when applicable
      if (req.preferHighFloor && a.floor !== b.floor) {
        return b.floor - a.floor;
      }

      // 4. Deterministic tie-breaker
      return a.room - b.room;
    });

    return candidates[0];
  }

  async handleBookingEvent(event, hotelTime, reservedRooms = new Set()) {
    const type = event?.type;
    const payload = event?.booking || event?.data || event;
    const bookingId = payload?.booking_id || event?.booking_id;

    if (!bookingId) {
      logger.warn('Booking event missing booking_id', { type, hotelTime });
      return;
    }

    if (type === 'booking.cancelled') {
      const existing = this.bookingsById.get(bookingId);
      if (existing) {
        existing.status = 'cancelled';
        existing.room = null;
      }
      this.waitingGuests.delete(bookingId);
      this.releaseBookingReservation(bookingId);
      logger.info(`Booking ${bookingId} cancelled`, { hotelTime });
      return;
    }

    if (type === 'guest.checked_out' || type === 'checkout') {
      const existing = this.bookingsById.get(bookingId);
      if (existing) {
        existing.status = 'checked_out';
        existing.room = null;
      }
      this.waitingGuests.delete(bookingId);
      this.releaseBookingReservation(bookingId);
      logger.info(`Guest checked out for booking ${bookingId}`, { hotelTime });
      return;
    }

    if (type === 'booking.created' || type === 'booking.changed') {
      const merged = {
        ...this.bookingsById.get(bookingId),
        ...payload,
        booking_id: bookingId,
      };
      this.bookingsById.set(bookingId, merged);
      logger.info(`Updated booking ${bookingId} from ${type}`, {
        guest: merged.guest,
        room_type: merged.room_type,
        step_free: merged.step_free,
        status: merged.status,
        hotelTime,
      });

      // If booking.changed updated requirements on an already-assigned room, verify it still fits
      if (type === 'booking.changed' && merged.room) {
        const freshRoomsRes = await hotelApi.getRooms();
        const currentRoom = (freshRoomsRes?.rooms || []).find((r) => r.room === merged.room);
        const req = this.parseBookingRequirements(merged);
        const stillFits =
          currentRoom &&
          (roomSizeRank[currentRoom.type] || 0) >= req.minRank &&
          (!req.stepFree || currentRoom.floor === 1) &&
          !reservedRooms.has(currentRoom.room);

        if (!stillFits) {
          logger.warn(
            `Booking ${bookingId} changed and current room ${merged.room} no longer satisfies requirements; relocating`,
            { requirements: req, hotelTime }
          );
          await this.moveGuestToSuitableRoom(bookingId, hotelTime, reservedRooms);
          return;
        }
      }

      // If guest is waiting or booking is expected without a room, assign proactively
      if (this.waitingGuests.has(bookingId) || merged.status === 'arrived') {
        await this.assignWaitingGuest(bookingId, hotelTime, reservedRooms);
      } else if (merged.status === 'expected' && !merged.room) {
        await this.assignWaitingGuest(bookingId, hotelTime, reservedRooms);
      }
      return;
    }

    if (type === 'guest.arrived') {
      // Refresh bookings if we don't have full details for this booking yet
      if (!this.bookingsById.has(bookingId)) {
        const bookingsRes = await hotelApi.getAllBookings();
        this.syncBookings(bookingsRes.bookings);
      }

      const booking = {
        ...this.bookingsById.get(bookingId),
        ...payload,
        booking_id: bookingId,
        status: 'arrived',
      };
      this.bookingsById.set(bookingId, booking);

      // Never unnecessarily move an already in-house guest who already has a room
      if (booking.room) {
        logger.info(`Guest ${booking.guest || bookingId} already has room ${booking.room}`, {
          hotelTime,
        });
        return;
      }

      const arrivedAt = event?.occurred_at || event?.hotel_time || hotelTime;
      this.waitingGuests.set(bookingId, { arrivedAtHotelTime: arrivedAt, booking });
      logger.info(`Guest arrived for booking ${bookingId} (${booking.guest || 'unknown'})`, {
        arrivedAt,
        hotelTime,
      });

      await this.assignWaitingGuest(bookingId, hotelTime, reservedRooms);
    }
  }

  async assignWaitingGuest(bookingId, hotelTime, reservedRooms = new Set(), forceMove = false) {
    return this.withAssignmentLock(async () => {
      const booking = this.bookingsById.get(bookingId);
      if (!booking) return null;
      if (booking.status === 'cancelled' || booking.status === 'checked_out' || booking.status === 'lost') {
        this.waitingGuests.delete(bookingId);
        return null;
      }
      if (!forceMove && (booking.room || booking.status === 'in_house')) {
        this.waitingGuests.delete(bookingId);
        return null;
      }

      const excludedRooms = new Set(reservedRooms);
      const maxAttempts = 3;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const booking = this.bookingsById.get(bookingId);
        if (!booking) return null;

        // Always fetch fresh room state immediately before assigning
        const freshRoomsRes = await hotelApi.getRooms();
        const freshRooms = freshRoomsRes?.rooms || [];
        const currentHotelTime = freshRoomsRes?.hotel_time || hotelTime;

        // Check if booking already occupies a room in live rooms list
        if (!forceMove) {
          const alreadyOccupied = freshRooms.find((r) => r.occupied_by === bookingId);
          if (alreadyOccupied) {
            booking.room = alreadyOccupied.room;
            booking.status = 'in_house';
            this.assignedBookings.add(bookingId);
            this.reservedRoomToBooking.set(alreadyOccupied.room, bookingId);
            this.waitingGuests.delete(bookingId);
            return alreadyOccupied.room;
          }
        }

        const bestRoom = this.findBestRoom(booking, freshRooms, excludedRooms);
        if (!bestRoom) {
          const waitingInfo = this.waitingGuests.get(bookingId);
          const waitedMin = waitingInfo
            ? diffMinutes(waitingInfo.arrivedAtHotelTime, currentHotelTime)
            : 0;
          logger.warn(`No suitable clean free room available yet for ${bookingId} (${booking.guest})`, {
            requirements: this.parseBookingRequirements(booking),
            waitedMinutes: waitedMin,
            deadlineMinutes: arrivalAssignmentDeadlineMinutes,
            hotelTime: currentHotelTime,
          });
          return null;
        }

        this.inFlightRooms.add(bestRoom.room);
        this.reservedRoomToBooking.set(bestRoom.room, bookingId);

        try {
          const res = await hotelApi.assignRoom(bookingId, bestRoom.room);
          booking.room = bestRoom.room;
          if (booking.status !== 'expected') {
            booking.status = 'in_house';
          }
          this.assignedBookings.add(bookingId);
          this.waitingGuests.delete(bookingId);

          logger.info(
            `Assigned room ${bestRoom.room} (${bestRoom.type}, floor ${bestRoom.floor}) to ${bookingId} (${booking.guest})`,
            {
              apiResponse: res,
              hotelTime: res?.hotel_time || currentHotelTime,
            }
          );

          return bestRoom.room;
        } catch (err) {
          this.releaseBookingReservation(bookingId, bestRoom.room);
          if (err instanceof HotelDayFinishedError) {
            throw err;
          }
          excludedRooms.add(bestRoom.room);
          logger.warn(
            `Assignment of room ${bestRoom.room} to ${bookingId} failed (attempt ${attempt}/${maxAttempts}); refreshing state and retrying`,
            {
              error: err?.message || String(err),
              status: err?.status,
              hotelTime: currentHotelTime,
            }
          );
          try {
            const bookingsRes = await hotelApi.getAllBookings();
            this.syncBookings(bookingsRes?.bookings || []);
          } catch {
            // Continue with freshRooms on next iteration
          }
        } finally {
          this.inFlightRooms.delete(bestRoom.room);
        }
      }

      return null;
    });
  }

  /**
   * Explicitly move an in-house guest (only used when required by a notice or broken room).
   */
  async moveGuestToSuitableRoom(bookingId, hotelTime, reservedRooms = new Set()) {
    return this.withAssignmentLock(async () => {
      let booking = this.bookingsById.get(bookingId);
      if (!booking) {
        const bookingsRes = await hotelApi.getAllBookings();
        this.syncBookings(bookingsRes.bookings);
        booking = this.bookingsById.get(bookingId);
      }

      if (!booking) {
        logger.error(`Cannot move unknown booking ${bookingId}: not found in /bookings`, {
          hotelTime,
        });
        return null;
      }

      const excludedRooms = new Set(reservedRooms);
      const maxAttempts = 3;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const freshRoomsRes = await hotelApi.getRooms();
        const freshRooms = freshRoomsRes?.rooms || [];
        const currentHotelTime = freshRoomsRes?.hotel_time || hotelTime;
        const bestRoom = this.findBestRoom(booking, freshRooms, excludedRooms);

        if (!bestRoom) {
          logger.error(
            `HUMAN INTERVENTION NEEDED: No suitable alternative room to move ${bookingId} (${booking.guest})`,
            {
              currentRoom: booking.room,
              requirements: this.parseBookingRequirements(booking),
              hotelTime: currentHotelTime,
            }
          );
          return null;
        }

        const previousRoom = booking.room;
        this.inFlightRooms.add(bestRoom.room);
        this.reservedRoomToBooking.set(bestRoom.room, bookingId);

        try {
          const res = await hotelApi.assignRoom(bookingId, bestRoom.room);
          if (previousRoom) {
            this.releaseBookingReservation(bookingId, previousRoom);
          }
          booking.room = bestRoom.room;
          booking.status = 'in_house';
          this.assignedBookings.add(bookingId);

          logger.info(
            `Moved guest ${booking.guest} (${bookingId}) from room ${previousRoom} to room ${bestRoom.room}`,
            {
              apiResponse: res,
              hotelTime: res?.hotel_time || currentHotelTime,
            }
          );

          return bestRoom.room;
        } catch (err) {
          this.releaseBookingReservation(bookingId, bestRoom.room);
          if (err instanceof HotelDayFinishedError) {
            throw err;
          }
          excludedRooms.add(bestRoom.room);
          logger.warn(
            `Relocation of ${bookingId} to room ${bestRoom.room} failed (attempt ${attempt}/${maxAttempts}); refreshing state`,
            {
              error: err?.message || String(err),
              status: err?.status,
              hotelTime: currentHotelTime,
            }
          );
        } finally {
          this.inFlightRooms.delete(bestRoom.room);
        }
      }

      return null;
    });
  }

  async processWaitingGuests(hotelTime, reservedRooms = new Set()) {
    const entries = [...this.waitingGuests.entries()].sort((a, b) => {
      const aMin = parseHotelTime(a[1].arrivedAtHotelTime) ?? 9999;
      const bMin = parseHotelTime(b[1].arrivedAtHotelTime) ?? 9999;
      return aMin - bMin;
    });

    for (const [bookingId] of entries) {
      await this.assignWaitingGuest(bookingId, hotelTime, reservedRooms);
    }
  }

  /**
   * Proactively assign suitable rooms to expected bookings arriving within 60 hotel minutes.
   * Step-free bookings are prioritized so floor-1 rooms are allocated to them first.
   */
  async assignExpectedBookings(hotelTime, reservedRooms = new Set()) {
    const nowMin = parseHotelTime(hotelTime);
    const expected = [...this.bookingsById.values()].filter((b) => {
      if (b.status !== 'expected' || b.room || this.assignedBookings.has(b.booking_id)) {
        return false;
      }
      if (nowMin === null || !b.arrival_time) return true;
      const arrMin = parseHotelTime(b.arrival_time);
      if (arrMin === null) return true;
      return arrMin - nowMin <= 60;
    });

    if (expected.length === 0) return;

    expected.sort((a, b) => {
      const aStep = this.parseBookingRequirements(a).stepFree ? 0 : 1;
      const bStep = this.parseBookingRequirements(b).stepFree ? 0 : 1;
      if (aStep !== bStep) return aStep - bStep;

      const aArr = parseHotelTime(a.arrival_time) ?? 9999;
      const bArr = parseHotelTime(b.arrival_time) ?? 9999;
      if (aArr !== bArr) return aArr - bArr;

      return a.booking_id.localeCompare(b.booking_id);
    });

    for (const booking of expected) {
      await this.assignWaitingGuest(booking.booking_id, hotelTime, reservedRooms);
    }
  }
}
