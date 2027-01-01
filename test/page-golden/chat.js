/**
 * Golden master page: the chat page of the family release (test/test-page-golden.js runs it)
 * Purpose: the states this page draws (`spec`). It seeds no rows of its own.
 */

/** Position in the Phase 4 plan: the suite draws and the seeds run in this order. */
export const order = 66;

/** @type {import('../page-golden-pages.js').PageSpec} */
export const spec = {
  module: '/pages/chat/index.js',
  style: '/styles/chat.css',
  states: {
    'admin': { role: 'admin' },
    'admin-mobile': { role: 'admin', device: 'mobile' },
    'admin-tablet': { role: 'admin', device: 'tablet' },
    'member': { role: 'member' },
  },
};
