/**
 * Moyens de paiement pilotables sans nouveau build de l'application mobile.
 *
 * Chaque moyen s'active / se désactive via une variable d'environnement du serveur
 * (Render → Environment). L'application lit GET /api/payments/providers pour n'afficher
 * que les moyens actifs, et POST /api/payments/initialize refuse les moyens désactivés.
 *
 *   MONEYFUSION_ENABLED = true | false   (actif par défaut)
 *   GENIUSPAY_ENABLED   = true | false   (désactivé par défaut)
 *
 * Les fournisseurs absents de cette liste ne sont pas concernés par ce réglage.
 */
const PROVIDERS = {
  moneyfusion: {
    label: 'MoneyFusion',
    description: 'Orange Money, MTN, Moov, Wave',
    envFlag: 'MONEYFUSION_ENABLED',
    defaultEnabled: true
  },
  geniuspay: {
    label: 'GeniusPay',
    description: 'Wave, Orange Money, MTN, Carte bancaire',
    envFlag: 'GENIUSPAY_ENABLED',
    defaultEnabled: false
  }
};

const isManagedProvider = (key) => Object.prototype.hasOwnProperty.call(PROVIDERS, key);

const isProviderEnabled = (key) => {
  if (!key || !isManagedProvider(key)) return true;
  const { envFlag, defaultEnabled } = PROVIDERS[key];
  const raw = process.env[envFlag];
  if (raw === undefined || String(raw).trim() === '') return defaultEnabled;
  return String(raw).trim().toLowerCase() === 'true';
};

const listProviders = () => Object.entries(PROVIDERS).map(([value, p]) => ({
  value,
  label: p.label,
  description: p.description,
  enabled: isProviderEnabled(value)
}));

const enabledProviderLabels = () => listProviders().filter(p => p.enabled).map(p => p.label);

module.exports = { PROVIDERS, isManagedProvider, isProviderEnabled, listProviders, enabledProviderLabels };
