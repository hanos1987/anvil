'use strict';
// Clicks a mode on the top bar's switcher, for the e2e tests. Home is on the bar; the Studios modes (Web, Image, 3D and
// Views) are in the Studios menu, which is closed until its button opens it. So a Studios mode opens the menu first,
// the way the owner does, and then picks the item. Desktop only: a phone picks from the drawer's select.
const STUDIOS = ['web', 'image', '3d', 'views'];

async function clickMode(pg, id) {
  if (STUDIOS.includes(id)) {
    if (!(await pg.locator('#studios-menu').isVisible())) await pg.locator('#studios-btn').click();
    await pg.locator(`#studios-menu .mode-tab[data-mode="${id}"]`).click();
    return;
  }
  await pg.locator(`#mode-tabs .mode-tab[data-mode="${id}"]`).click();
}

module.exports = { clickMode, STUDIOS };
