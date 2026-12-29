const assert = require('node:assert/strict');

// Controls are at least 24px, and 44px on a phone.
exports.screen = async page => {
  const small = await page.evaluate(() => {
    const min = innerWidth <= 700 ? 44 : 24;
    return [...document.querySelectorAll('button,input,textarea,select,summary,a.btn,[role=button]')]
      .filter(el => {
        const {width, height} = el.getBoundingClientRect();
        return width && height && getComputedStyle(el).visibility === 'visible' && (width < min || height < min);
      }).map(el => el.outerHTML.slice(0, 120));
  });
  assert.deepEqual(small, []);
};
