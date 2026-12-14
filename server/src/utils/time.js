/**
 * Parse hotel time strings like "07:24", "16:20", "5:35pm", "12:30pm" into minutes since 00:00.
 * Returns null if the string cannot be parsed.
 */
export function parseHotelTime(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const cleaned = timeStr.trim().toLowerCase();

  const match12 = cleaned.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/);
  if (match12) {
    let hours = Number(match12[1]);
    const minutes = Number(match12[2]);
    const meridiem = match12[3];
    if (hours < 1 || hours > 12 || minutes < 0 || minutes > 59) return null;
    if (meridiem === 'am' && hours === 12) hours = 0;
    if (meridiem === 'pm' && hours !== 12) hours += 12;
    return hours * 60 + minutes;
  }

  const match24 = cleaned.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    const hours = Number(match24[1]);
    const minutes = Number(match24[2]);
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
    return hours * 60 + minutes;
  }

  return null;
}

export function formatHotelTime(totalMinutes) {
  if (typeof totalMinutes !== 'number' || Number.isNaN(totalMinutes)) return null;
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hours = String(Math.floor(normalized / 60)).padStart(2, '0');
  const mins = String(normalized % 60).padStart(2, '0');
  return `${hours}:${mins}`;
}

export function diffMinutes(fromTime, toTime) {
  const fromMin = typeof fromTime === 'number' ? fromTime : parseHotelTime(fromTime);
  const toMin = typeof toTime === 'number' ? toTime : parseHotelTime(toTime);
  if (fromMin === null || toMin === null) return null;
  return toMin - fromMin;
}

export function addMinutes(time, minutesToAdd) {
  const base = typeof time === 'number' ? time : parseHotelTime(time);
  if (base === null) return null;
  return formatHotelTime(base + minutesToAdd);
}
