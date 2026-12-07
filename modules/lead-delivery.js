'use strict';

const MINUTE = 60_000;

function createLeadDelivery({ leadsDb, telegram, logger, now = Date.now }) {
  let active = false;

  async function flush() {
    if (active || !leadsDb) return;
    active = true;
    try {
      const pending = await leadsDb.getDueNotifications(now(), 5);
      for (const lead of pending) {
        let delivered = false;
        try {
          delivered = Boolean(await telegram.notifyLead(lead));
        } catch (_) {
          // Keep the saved lead available for retry even if Telegram throws.
        }
        if (delivered) {
          await leadsDb.markNotificationDelivered(lead._id, now());
        } else {
          const attempts = lead.notificationAttempts || 0;
          const delay = Math.min(60, 2 ** Math.min(attempts, 6)) * MINUTE;
          await leadsDb.rescheduleNotification(lead._id, now() + delay);
          if (!attempts) logger.warn('[Leads] Telegram not confirmed; saved submission queued for retry');
        }
      }
    } catch (_) {
      logger.warn('[Leads] Unable to process saved notifications');
    } finally {
      active = false;
    }
  }

  function start() {
    if (!leadsDb) return;
    const timer = setInterval(() => void flush(), MINUTE);
    timer.unref();
    void flush();
  }

  return { flush, start };
}

module.exports = { createLeadDelivery };
