/**
 * Petites fonctions d'alerte autour de Sentry, sans effet si Sentry n'est pas configuré.
 * Une erreur de monitoring ne doit jamais faire échouer le traitement appelant.
 */
const Sentry = require('@sentry/node');

const enabled = () => !!process.env.SENTRY_DSN && Sentry.isInitialized();

const captureException = (error, context) => {
  if (!enabled()) return;
  try { Sentry.captureException(error, context); } catch (_) { /* ignoré */ }
};

const captureMessage = (message, context = {}) => {
  if (!enabled()) return;
  try { Sentry.captureMessage(message, { level: 'warning', ...context }); } catch (_) { /* ignoré */ }
};

const flush = async (timeout = 2000) => {
  if (!enabled()) return;
  try { await Sentry.flush(timeout); } catch (_) { /* ignoré */ }
};

module.exports = { captureException, captureMessage, flush, enabled };
