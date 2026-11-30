const Notification = require('../models/Notification');

/**
 * Notifications in-app automatiques (paiement, ticket…).
 * Ne lève jamais d'erreur : une notification ratée ne doit pas faire échouer
 * le paiement ou l'action qui l'a déclenchée.
 */
const notifyUser = async (userId, { title, message, type = 'general', data } = {}) => {
  try {
    if (!userId || !title || !message) return null;
    return await Notification.create({
      title: String(title).slice(0, 150),
      message: String(message).slice(0, 1000),
      recipientsType: 'users',
      recipients: [userId._id || userId],
      type,
      data,
    });
  } catch (error) {
    console.error('⚠️ Notification in-app non créée:', error.message);
    return null;
  }
};

const formatAmount = (amount, currency = 'XOF') => {
  const value = Number(amount) || 0;
  const formatted = Math.round(value).toLocaleString('fr-FR').replace(/ | /g, ' ');
  return currency === 'XOF' ? `${formatted} FCFA` : `${formatted} ${currency}`;
};

/**
 * SMS « don confirmé », uniquement si le donateur a activé « SMS pour les dons »
 * (Paramètres -> smsNotifications.donations), a un numéro et que le fournisseur SMS
 * est configuré (AT_API_KEY / AT_USERNAME). Ne lève jamais d'erreur.
 */
const smsDonationConfirmed = async (user, { amount, currency = 'XOF', receiptNumber } = {}) => {
  try {
    if (!user || !user.phone || user.smsNotifications?.donations !== true) return false;
    const smsService = require('./smsService');
    if (!smsService.isAvailable()) return false;
    const message = `Bonjour ${user.firstName || ''},\n\nVotre DON PARTENAIRE MAGB de ${formatAmount(amount, currency)} a été confirmé.`
      + (receiptNumber ? `\nReçu n° ${receiptNumber}` : '')
      + '\n\nMerci pour votre soutien !';
    await smsService.sendSms(user.phone, message);
    return true;
  } catch (error) {
    console.error('⚠️ SMS de confirmation non envoyé:', error.message);
    return false;
  }
};

module.exports = { notifyUser, formatAmount, smsDonationConfirmed };
