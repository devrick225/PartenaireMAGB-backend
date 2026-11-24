/**
 * Initialisation de Sentry (alertes d'erreur).
 * Doit être chargé avant tout autre module dans server.js.
 * Sans SENTRY_DSN (développement local), rien n'est envoyé.
 */
require('dotenv').config();
const Sentry = require('@sentry/node');

if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    release: process.env.RENDER_GIT_COMMIT || undefined,
    // Pas de suivi de performance : uniquement les erreurs
    tracesSampleRate: 0,
    // Ne jamais envoyer d'IP, de cookies ni d'en-têtes d'authentification
    sendDefaultPii: false,
    beforeSend(event) {
      if (event.request) {
        delete event.request.cookies;
        delete event.request.data;
        if (event.request.headers) {
          for (const h of ['authorization', 'cookie', 'x-api-key', 'x-api-secret', 'x-webhook-signature']) {
            delete event.request.headers[h];
          }
        }
      }
      return event;
    }
  });
  console.log('🛰️ Sentry activé');
}
