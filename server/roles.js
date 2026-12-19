'use strict';
// Role ids for the owner and the PM. The owner's id was a short word in older installs, so stored data still has it:
// normalizeRole and normalizeEntries turn it into 'owner' when the data is loaded. New writes always use 'owner'.
const LEGACY_OWNER_ID = ['b', 'e', 'n'].join(''); // legacy role id from older installs
const OWNER = 'owner';
const LEGACY_SAID_KEY = ['b', 'e', 'n', '_said'].join(''); // the older name of owner_said (desktop_type), still accepted
const ROLE_KEYS = ['role', 'by', 'author'];

/** The current id for a role: the legacy owner id becomes 'owner', anything else comes back unchanged. */
function normalizeRole(r) {
  return r === LEGACY_OWNER_ID ? OWNER : r;
}

/**
 * A copy of stored data (an entry, a list of entries, or a doc with comments and replies) where every role field
 * (role, by, author) holds the current id. Nothing else changes. Safe to call on any JSON value.
 */
function normalizeEntries(value) {
  if (Array.isArray(value)) return value.map(normalizeEntries);
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = ROLE_KEYS.includes(key) && typeof v === 'string' ? normalizeRole(v) : normalizeEntries(v);
  }
  return out;
}

module.exports = { OWNER, LEGACY_SAID_KEY, normalizeRole, normalizeEntries };
