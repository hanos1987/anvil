// Ported from Anvil Studio v0.17.0 (server/clock.js, MIT, see LICENSE here), unchanged.
// The wall clock the PM sees: the person's local date and time, in the
// zone set by STUDIO_TZ (an IANA name like Europe/Berlin), or the server's
// own zone. It rides in each message, not the system prompt, so the cached
// prompt stays the same from turn to turn.
const zoneOk = (tz) => {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
};
export const TZ = process.env.STUDIO_TZ && zoneOk(process.env.STUDIO_TZ)
  ? process.env.STUDIO_TZ
  : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, weekday: "long", year: "numeric", month: "long", day: "numeric",
  hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short",
});

export const nowText = (d = new Date()) => fmt.format(d);
export const nowLine = (d = new Date()) => `Current date and time: ${nowText(d)} (the person's local time, ${TZ}).`;
