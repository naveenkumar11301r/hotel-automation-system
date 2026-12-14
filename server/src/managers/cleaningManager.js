import { config } from '../config.js';
import { hotelApi } from '../api/hotelApi.js';
import { logger } from '../utils/logger.js';
import { diffMinutes, parseHotelTime } from '../utils/time.js';

const { cleanersCount, cleaningDeadlineMinutes } = config.hotel;

export class CleaningManager {
  constructor() {
    this.activeJobs = new Map(); // roomNumber -> { room, requestedAtHotelTime }
    this.dirtySince = new Map(); // roomNumber -> hotelTime string
  }

  handleEvent(event, hotelTime) {
    const type = event?.type;
    const room = Number(event?.room || event?.data?.room);

    if (type === 'cleaning.finished' || type === 'room.cleaned') {
      if (room) {
        this.activeJobs.delete(room);
        this.dirtySince.delete(room);
        logger.info(`Cleaning finished for room ${room}`, { hotelTime: event?.hotel_time || hotelTime });
      }
      return;
    }

    if (type === 'guest.checked_out' || type === 'checkout' || type === 'room.dirty') {
      if (room && !this.dirtySince.has(room)) {
        this.dirtySince.set(room, event?.hotel_time || hotelTime);
      }
    }
  }

  reconcileWithRooms(rooms, hotelTime) {
    for (const r of rooms || []) {
      if (!r.clean && r.occupied_by === null && !this.dirtySince.has(r.room)) {
        this.dirtySince.set(r.room, hotelTime);
      }

      if (r.clean && !r.cleaner_inside) {
        this.activeJobs.delete(r.room);
        this.dirtySince.delete(r.room);
      }
    }
  }

  async tick(hotelTime, priorityRooms = new Set()) {
    const freshRoomsRes = await hotelApi.getRooms();
    const rooms = freshRoomsRes?.rooms || [];
    const currentHotelTime = freshRoomsRes?.hotel_time || hotelTime;

    this.reconcileWithRooms(rooms, currentHotelTime);

    // Count cleaners currently working (from live cleaner_inside flag or tracked activeJobs)
    const busyRooms = new Set();
    for (const r of rooms) {
      if (r.cleaner_inside) busyRooms.add(r.room);
    }
    for (const roomNum of this.activeJobs.keys()) {
      const liveRoom = rooms.find((r) => r.room === roomNum);
      if (liveRoom && !liveRoom.clean && liveRoom.occupied_by === null) {
        busyRooms.add(roomNum);
      } else if (liveRoom && (liveRoom.clean || liveRoom.occupied_by !== null)) {
        this.activeJobs.delete(roomNum);
      }
    }

    let availableCleaners = Math.max(0, cleanersCount - busyRooms.size);
    if (availableCleaners === 0) return;

    const candidates = rooms.filter(
      (r) =>
        r.occupied_by === null &&
        r.clean === false &&
        r.cleaner_inside === false &&
        !this.activeJobs.has(r.room)
    );

    if (candidates.length === 0) return;

    candidates.sort((a, b) => {
      const aPriority = priorityRooms.has(a.room) ? 0 : 1;
      const bPriority = priorityRooms.has(b.room) ? 0 : 1;
      if (aPriority !== bPriority) return aPriority - bPriority;

      const aSince = parseHotelTime(this.dirtySince.get(a.room)) ?? 9999;
      const bSince = parseHotelTime(this.dirtySince.get(b.room)) ?? 9999;
      if (aSince !== bSince) return aSince - bSince;

      return a.room - b.room;
    });

    for (const room of candidates) {
      if (availableCleaners <= 0) break;

      // Re-verify occupancy guard immediately before POST /clean
      if (room.occupied_by !== null || room.cleaner_inside || room.clean) continue;

      const dirtyAt = this.dirtySince.get(room.room);
      const elapsed = dirtyAt ? diffMinutes(dirtyAt, currentHotelTime) : 0;
      if (elapsed !== null && elapsed > cleaningDeadlineMinutes - 45) {
        logger.warn(`Room ${room.room} approaching 4-hour cleaning deadline (${elapsed}m elapsed)`, {
          hotelTime: currentHotelTime,
        });
      }

      const res = await hotelApi.cleanRoom(room.room);
      this.activeJobs.set(room.room, {
        room: room.room,
        requestedAtHotelTime: res?.hotel_time || currentHotelTime,
      });
      availableCleaners -= 1;

      logger.info(`Dispatched cleaner to room ${room.room}`, {
        priority: priorityRooms.has(room.room),
        apiResponse: res,
        hotelTime: res?.hotel_time || currentHotelTime,
      });
    }
  }
}
