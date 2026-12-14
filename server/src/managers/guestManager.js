import { config } from '../config.js';
import { hotelApi } from '../api/hotelApi.js';
import { logger } from '../utils/logger.js';
import { diffMinutes, parseHotelTime } from '../utils/time.js';

const { repairDeadlineMinutes } = config.hotel;

const TOPIC_PATTERNS = {
  safety:
    /\b(safety|unsafe|fire|smoke|alarm|gas|spark|electric|shock|flood|leak(?:ing)?\s*(?:water|ceiling)?|lock\s*broken|door\s*won'?t\s*lock|intruder|emergency|injury|injured|medical|hazard)\b/i,
  refund: /\b(refund|money back|reimburse|reimbursement|chargeback|compensation|credit back|overcharged)\b/i,
  room_problem:
    /\b(broken|not working|doesn'?t work|won'?t turn on|ac|air conditioning|heater|heating|shower|toilet|sink|tap|plumbing|light|bulb|tv|wifi|wi-fi|window|stained|dirty|smell|odor|clogged|leaking|ducha|no funciona|poca agua|arreglar(?:la|lo)?|roto|rota|fuga|calefacci[oó]n|aire)\b/i,
  noise: /\b(noise|noisy|loud|party|music|barking|construction|shouting|can'?t sleep)\b/i,
  late_arrival: /\b(late arrival|arrive late|arriving late|delayed|flight delay|after midnight|late check-?in)\b/i,
  early_checkin: /\b(early check-?in|arrive early|arriving early|check in early|drop(?:ping)? (?:off )?(?:my |our )?(?:bags|luggage))\b/i,
  lost_property: /\b(lost|left behind|forgot(?:ten)?|misplaced|missing|found item|handed in)\b/i,
  question: /\?|^(?:what|when|where|how|can|could|do|does|is|are)\b/i,
};

export class GuestManager {
  constructor(roomManager) {
    this.roomManager = roomManager;
    this.repliedMessageIds = new Set();
    this.activeRepair = null; // { room, issue, startedAtHotelTime }
    this.repairQueue = []; // [{ room, issue, reportedAtHotelTime }]
    this.queuedOrActiveRooms = new Set();
    this.repairDispatching = false;
  }

  detectTopics(text) {
    if (!text || typeof text !== 'string') return ['question'];
    const topics = [];
    for (const [topic, regex] of Object.entries(TOPIC_PATTERNS)) {
      if (topic === 'question') continue;
      if (regex.test(text)) {
        topics.push(topic);
      }
    }
    if (topics.length === 0) {
      topics.push('question');
    }
    return topics;
  }

  buildReply(topics, guestName) {
    const greeting = guestName ? `Hello ${guestName},` : 'Hello,';
    const parts = [];
    const escalate = topics.includes('safety') || topics.includes('refund');

    if (topics.includes('safety')) {
      parts.push(
        'Thank you for alerting us immediately. Your safety is our top priority, and we have escalated this to our duty manager and maintenance team for urgent action.'
      );
    }

    if (topics.includes('room_problem')) {
      parts.push(
        'We apologize for the issue in your room. We have logged a maintenance repair request and our technician will attend to it as soon as possible.'
      );
    }

    if (topics.includes('noise')) {
      parts.push(
        'We apologize for the noise disturbance. Our front desk team will look into this promptly to ensure a quiet stay.'
      );
    }

    if (topics.includes('late_arrival')) {
      parts.push(
        'Thank you for letting us know about your late arrival. We have noted this on your reservation so your check-in will be ready when you arrive.'
      );
    }

    if (topics.includes('early_checkin')) {
      parts.push(
        'Thank you for reaching out regarding early check-in. While room availability depends on cleaning completion, we are happy to store your luggage until your room is ready.'
      );
    }

    if (topics.includes('lost_property')) {
      parts.push(
        'We have logged your lost property inquiry with our housekeeping and front desk teams and will contact you as soon as we have an update.'
      );
    }

    if (topics.includes('refund')) {
      // Never promise a refund
      parts.push(
        'We have noted your billing and refund request and escalated it to our management team for review. They will follow up with you directly regarding the outcome.'
      );
    }

    if (parts.length === 0) {
      parts.push(
        'Thank you for your message. Our front desk team has received your inquiry and will be happy to assist you.'
      );
    }

    return {
      reply: `${greeting} ${parts.join(' ')}`,
      escalate,
    };
  }

  enqueueRepair(roomNumber, issue, hotelTime) {
    const room = Number(roomNumber);
    if (!room || this.queuedOrActiveRooms.has(room)) return;

    this.queuedOrActiveRooms.add(room);
    this.roomManager.markRoomBroken(room);
    this.repairQueue.push({
      room,
      issue: issue || 'Guest reported room issue',
      reportedAtHotelTime: hotelTime,
    });
    logger.info(`Queued repair for room ${room}`, { issue, hotelTime });
  }

  async handleMessageEvent(event, hotelTime) {
    const payload = event?.message || event?.data || event;
    const messageId = payload?.message_id || event?.message_id || event?.id;
    const text = payload?.text || payload?.body || payload?.content || payload?.message || '';
    const bookingId = payload?.booking_id || event?.booking_id;
    let roomNumber = payload?.room || event?.room;

    if (!messageId) {
      logger.warn('message.received event missing message_id', { event, hotelTime });
      return;
    }

    if (this.repliedMessageIds.has(messageId)) {
      logger.debug(`Skipping duplicate reply for message ${messageId}`, { hotelTime });
      return;
    }

    const booking = bookingId ? this.roomManager.bookingsById.get(bookingId) : null;
    if (!roomNumber && booking?.room) {
      roomNumber = booking.room;
    }

    const topics = this.detectTopics(text);
    const { reply, escalate } = this.buildReply(topics, booking?.guest || payload?.guest);

    const res = await hotelApi.replyMessage(messageId, reply, topics, escalate);
    this.repliedMessageIds.add(messageId);

    logger.info(`Replied to message ${messageId}`, {
      topics,
      escalate,
      bookingId,
      room: roomNumber,
      apiResponse: res,
      hotelTime: res?.hotel_time || hotelTime,
    });

    if (topics.includes('room_problem') || topics.includes('safety')) {
      if (!roomNumber && bookingId) {
        try {
          const freshRoomsRes = await hotelApi.getRooms();
          const matchedRoom = (freshRoomsRes?.rooms || []).find((r) => r.occupied_by === bookingId);
          if (matchedRoom) {
            roomNumber = matchedRoom.room;
          }
        } catch {
          // Fall through to warning if room cannot be resolved
        }
      }

      if (roomNumber) {
        this.enqueueRepair(roomNumber, text.slice(0, 120), res?.hotel_time || hotelTime);
      } else {
        logger.warn(`Room issue reported in message ${messageId} without room number`, {
          bookingId,
          topics,
          hotelTime,
        });
      }
    }
  }

  handleRepairEvent(event, hotelTime) {
    const type = event?.type;
    const room = Number(event?.room || event?.data?.room);

    if (type === 'repair.finished') {
      if (room) {
        const finishedAt = event?.occurred_at || event?.hotel_time || hotelTime;
        const isStaleEvent =
          this.activeRepair?.room === room &&
          this.activeRepair.startedAtHotelTime &&
          finishedAt &&
          diffMinutes(this.activeRepair.startedAtHotelTime, finishedAt) < 0;

        if (isStaleEvent) {
          logger.warn(
            `Ignoring late repair.finished for room ${room} (${finishedAt} < active repair start ${this.activeRepair.startedAtHotelTime})`,
            { hotelTime: finishedAt }
          );
          return;
        }

        if (this.activeRepair?.room === room) {
          this.activeRepair = null;
        }
        this.queuedOrActiveRooms.delete(room);
        this.roomManager.markRoomRepaired(room);
        logger.info(`Repair finished for room ${room}`, {
          hotelTime: finishedAt,
        });
      }
      return;
    }

    if (type === 'room.broken' || type === 'repair.needed') {
      if (room) {
        this.enqueueRepair(room, event?.issue || event?.data?.issue || type, event?.hotel_time || hotelTime);
      }
    }
  }

  async processRepairQueue(hotelTime) {
    if (this.repairDispatching) return;
    this.repairDispatching = true;

    try {
      const freshRoomsRes = await hotelApi.getRooms();
      const currentHotelTime = freshRoomsRes?.hotel_time || hotelTime;

      if (this.activeRepair) {
        const activeElapsed = diffMinutes(this.activeRepair.startedAtHotelTime, currentHotelTime);
        if (activeElapsed !== null && activeElapsed >= 55) {
          logger.warn(
            `Active repair for room ${this.activeRepair.room} exceeded 55 hotel minutes (${activeElapsed}m); clearing stale repair state`,
            { hotelTime: currentHotelTime }
          );
          const staleRoom = this.activeRepair.room;
          this.activeRepair = null;
          this.queuedOrActiveRooms.delete(staleRoom);
          this.roomManager.markRoomRepaired(staleRoom);
        } else {
          return;
        }
      }

      if (this.repairQueue.length === 0) return;

      // Sort by earliest reported time so we meet the 2-hour repair deadline
      this.repairQueue.sort((a, b) => {
        const aMin = parseHotelTime(a.reportedAtHotelTime) ?? 9999;
        const bMin = parseHotelTime(b.reportedAtHotelTime) ?? 9999;
        return aMin - bMin;
      });

      const nextJob = this.repairQueue.shift();
      if (!nextJob) return;

      const elapsed = diffMinutes(nextJob.reportedAtHotelTime, currentHotelTime);
      if (elapsed !== null && elapsed > repairDeadlineMinutes - 45) {
        logger.warn(`Room ${nextJob.room} repair approaching 2-hour deadline (${elapsed}m elapsed)`, {
          hotelTime: currentHotelTime,
        });
      }

      const res = await hotelApi.repairRoom(nextJob.room);
      this.activeRepair = {
        room: nextJob.room,
        issue: nextJob.issue,
        startedAtHotelTime: res?.hotel_time || currentHotelTime,
      };

      logger.info(`Dispatched repair person to room ${nextJob.room}`, {
        issue: nextJob.issue,
        apiResponse: res,
        hotelTime: res?.hotel_time || currentHotelTime,
      });
    } finally {
      this.repairDispatching = false;
    }
  }
}
