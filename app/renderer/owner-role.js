'use strict';
// Anvil renderer: which chat rows are the owner's. The owner's role is 'owner' now. Older installs stored it as a short
// word, and a page that was loaded before an update can still get that word from old data. The word is built from a
// char array, the same way server/roles.js builds it. Only the role decides: a name never does, so a fresh install
// (no name yet) and any custom name render the owner's rows the same way.
window.A = window.A || {};
(function (A) {
  const LEGACY_OWNER_ROLE = ['b', 'e', 'n'].join('');
  // True for the owner's own rows: role 'owner', or the legacy word. Every other role (the PM's 'pm', 'system', 'event', 'tool') is not.
  A.isOwnerRole = (role) => role === 'owner' || role === LEGACY_OWNER_ROLE;
})(window.A);
