import { hotelApi } from '../api/hotelApi.js';
import { logger } from '../utils/logger.js';
import { addMinutes, diffMinutes, parseHotelTime } from '../utils/time.js';

const WORD_NUMBERS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
};

export class NoticeManager {
  constructor(roomManager) {
    this.roomManager = roomManager;
    this.notices = new Map(); // noticeKey -> parsed notice plan & state
  }

  /**
   * Parse plain-English notice text into structured rooms, deadline, hold duration, and required conditions.
   */
  parseNotice(text, fallbackTime) {
    const raw = String(text || '');
    const lower = raw.toLowerCase();

    // Extract 3-digit hotel room numbers (101-405)
    const roomMatches = raw.match(/\b[1-4]0[1-5]\b/g) || [];
    const affectedRooms = [...new Set(roomMatches.map(Number))];

    // Extract deadline time (e.g. "at 16:44", "by 14:30", "before 5:00pm")
    const timeMatch = raw.match(/\b(\d{1,2}:\d{2}\s*(?:am|pm)?)\b/i);
    const deadline = timeMatch ? timeMatch[1].trim() : null;

    // Extract hold duration (e.g. "for one hour", "for 2 hours", "for 30 minutes")
    let holdMinutes = 60; // default 1 hour if inspection/hold mentioned without explicit number
    const hourMatch = lower.match(/\bfor\s+(\d+|one|two|three|four|five|six)\s+hours?\b/);
    const minMatch = lower.match(/\bfor\s+(\d+)\s+minutes?\b/);
    if (hourMatch) {
      const n = WORD_NUMBERS[hourMatch[1]] || Number(hourMatch[1]);
      if (n > 0) holdMinutes = n * 60;
    } else if (minMatch) {
      const n = Number(minMatch[1]);
      if (n > 0) holdMinutes = n;
    }

    const holdUntil = deadline ? addMinutes(deadline, holdMinutes) : null;

    const requireEmpty = /\b(empty|vacant|unoccupied|vacated|clear|no guests?)\b/.test(lower);
    const requireClean = /\b(clean|cleaned|sanitized|ready)\b/.test(lower);
    const needsHumanIntervention =
      affectedRooms.length === 0 ||
      /\b(call|contact|human|manual|police|ambulance|fire brigade|evacuate)\b/.test(lower);

    return {
      raw,
      affectedRooms,
      deadline,
      holdMinutes,
      holdUntil,
      requireEmpty,
      requireClean,
      needsHumanIntervention,
      createdAtHotelTime: fallbackTime,
      verified: false,
      alertedFailure: false,
    };
  }

  async handleNoticeEvent(event, hotelTime) {
    const payload = event?.notice || event?.data || event;
    const text =
      (typeof payload === 'string' ? payload : payload?.text || payload?.message || payload?.content || payload?.description) ||
      '';
    const noticeId =
      event?.event_id || event?.id || payload?.notice_id || `${hotelTime}:${text.slice(0, 40)}`;

    if (this.notices.has(noticeId)) {
      return;
    }

    const eventTime = event?.occurred_at || event?.hotel_time || hotelTime;
    const plan = this.parseNotice(text, eventTime);
    this.notices.set(noticeId, plan);

    logger.info(`Parsed new notice ${noticeId}`, {
      affectedRooms: plan.affectedRooms,
      deadline: plan.deadline,
      holdUntil: plan.holdUntil,
      requireEmpty: plan.requireEmpty,
      requireClean: plan.requireClean,
      hotelTime,
    });

    if (plan.needsHumanIntervention) {
      logger.error(`HUMAN INTERVENTION NEEDED for notice ${noticeId}: "${plan.raw}"`, {
        hotelTime,
      });
    }

    await this.executePlan(noticeId, plan, hotelTime);
  }

  getReservedRooms(hotelTime) {
    const reserved = new Set();
    const nowMin = parseHotelTime(hotelTime);

    for (const plan of this.notices.values()) {
      const holdUntilMin = parseHotelTime(plan.holdUntil);
      // Keep rooms reserved until holdUntil passes (or indefinitely if no holdUntil)
      if (nowMin === null || holdUntilMin === null || nowMin <= holdUntilMin) {
        for (const room of plan.affectedRooms) {
          reserved.add(room);
        }
      }
    }

    return reserved;
  }

  getPriorityCleaningRooms() {
    const priority = new Set();
    for (const plan of this.notices.values()) {
      if (!plan.verified && plan.requireClean) {
        for (const room of plan.affectedRooms) {
          priority.add(room);
        }
      }
    }
    return priority;
  }

  async executePlan(noticeId, plan, hotelTime) {
    if (plan.affectedRooms.length === 0) return;

    const reservedRooms = this.getReservedRooms(hotelTime);
    const [freshRoomsRes, bookingsRes] = await Promise.all([
      hotelApi.getRooms(),
      hotelApi.getAllBookings(),
    ]);
    this.roomManager.syncBookings(bookingsRes.bookings);

    const rooms = freshRoomsRes?.rooms || [];
    const currentHotelTime = freshRoomsRes?.hotel_time || hotelTime;

    // Reassign any expected booking that was pre-assigned to a newly notice-reserved room
    for (const booking of this.roomManager.bookingsById.values()) {
      if (
        booking.status === 'expected' &&
        booking.room &&
        plan.affectedRooms.includes(Number(booking.room))
      ) {
        const oldRoom = booking.room;
        booking.room = null;
        this.roomManager.assignedBookings.delete(booking.booking_id);
        this.roomManager.releaseBookingReservation(booking.booking_id, oldRoom);
        logger.warn(
          `Clearing pre-assigned room ${oldRoom} for expected booking ${booking.booking_id} due to notice ${noticeId}`,
          { hotelTime: currentHotelTime }
        );
        await this.roomManager.assignWaitingGuest(
          booking.booking_id,
          currentHotelTime,
          reservedRooms,
          true
        );
      }
    }

    for (const roomNum of plan.affectedRooms) {
      const room = rooms.find((r) => r.room === roomNum);
      if (!room) {
        logger.error(`Notice ${noticeId} references unknown room ${roomNum}`, {
          hotelTime: currentHotelTime,
        });
        continue;
      }

      if (plan.requireEmpty && room.occupied_by !== null) {
        logger.info(
          `Notice ${noticeId}: room ${roomNum} is occupied by ${room.occupied_by}, seeking suitable alternative`,
          { hotelTime: currentHotelTime }
        );
        const movedTo = await this.roomManager.moveGuestToSuitableRoom(
          room.occupied_by,
          currentHotelTime,
          reservedRooms
        );
        if (!movedTo) {
          plan.alertedFailure = true;
          logger.error(
            `HUMAN INTERVENTION NEEDED: Could not relocate ${room.occupied_by} from notice room ${roomNum}`,
            { deadline: plan.deadline, hotelTime: currentHotelTime }
          );
        }
      }
    }

    await this.verifyNotice(noticeId, plan, currentHotelTime);
  }

  async verifyNotice(noticeId, plan, hotelTime) {
    if (plan.affectedRooms.length === 0) return false;

    const freshRoomsRes = await hotelApi.getRooms();
    const rooms = freshRoomsRes?.rooms || [];
    const currentHotelTime = freshRoomsRes?.hotel_time || hotelTime;

    let allSatisfied = true;
    for (const roomNum of plan.affectedRooms) {
      const room = rooms.find((r) => r.room === roomNum);
      if (!room) {
        allSatisfied = false;
        continue;
      }
      if (plan.requireEmpty && room.occupied_by !== null) {
        allSatisfied = false;
      }
      if (plan.requireClean && (room.clean !== true || room.cleaner_inside === true)) {
        allSatisfied = false;
      }
    }

    if (allSatisfied) {
      if (!plan.verified) {
        plan.verified = true;
        logger.info(`VERIFIED notice ${noticeId}: all rooms satisfy requirements`, {
          affectedRooms: plan.affectedRooms,
          deadline: plan.deadline,
          hotelTime: currentHotelTime,
        });
      }
      return true;
    }

    plan.verified = false;
    if (plan.deadline) {
      const minsLeft = diffMinutes(currentHotelTime, plan.deadline);
      if (minsLeft !== null && minsLeft <= 30 && !plan.alertedFailure) {
        plan.alertedFailure = true;
        logger.error(
          `ALERT: Notice ${noticeId} not yet satisfied with ${minsLeft}m until deadline ${plan.deadline}`,
          { affectedRooms: plan.affectedRooms, hotelTime: currentHotelTime }
        );
      }
    }
    return false;
  }

  async tick(hotelTime) {
    for (const [noticeId, plan] of this.notices.entries()) {
      const holdUntilMin = parseHotelTime(plan.holdUntil);
      const nowMin = parseHotelTime(hotelTime);
      if (holdUntilMin !== null && nowMin !== null && nowMin > holdUntilMin) {
        continue;
      }
      await this.executePlan(noticeId, plan, hotelTime);
    }
  }
}
