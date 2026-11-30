/**
 * Origines des sites web autorisés (CORS et retour après paiement sur le web).
 * Lues à chaque appel pour suivre les variables d'environnement (tests, Render).
 */
const allowedWebOrigins = () => [
  process.env.FRONTEND_URL || 'http://localhost:3000',
  process.env.ADMIN_URL || 'http://localhost:3001',
  process.env.FRONTEND_NEW_URL || 'http://localhost:8080',
  'https://partenairemagb-frontend.onrender.com'
].filter(Boolean).map((url) => url.replace(/\/$/, ''));

/** URL http(s) dont l'origine est un de nos sites : sert de retour web après paiement */
const isAllowedWebReturnUrl = (value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && allowedWebOrigins().includes(url.origin);
  } catch (error) {
    return false;
  }
};

module.exports = { allowedWebOrigins, isAllowedWebReturnUrl };
