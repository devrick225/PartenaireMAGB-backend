const Campaign = require('../models/Campaign');
const Donation = require('../models/Donation');
const Notification = require('../models/Notification');
const { toXOF } = require('../utils/currency');

const formatXOF = (amount) => `${Math.round(Number(amount) || 0).toLocaleString('fr-FR').replace(/ | /g, ' ')} FCFA`;

/** Annonce à tous les utilisateurs (notification in-app) — ne lève jamais d'erreur */
const notifyAll = async ({ title, message, data }) => {
  try {
    await Notification.create({
      title: String(title).slice(0, 150),
      message: String(message).slice(0, 1000),
      recipientsType: 'all',
      type: 'campaign',
      data,
    });
  } catch (error) {
    console.error('⚠️ Notification de collecte non créée:', error.message);
  }
};

/**
 * Fermer une collecte active (atomique : un seul appel gagne si plusieurs dons
 * franchissent l'objectif en même temps).
 * @param {'goal_reached'|'end_date'|'manual'} reason
 */
const closeCampaign = async (campaignId, reason) => {
  const status = reason === 'goal_reached' ? 'reached' : 'ended';
  const closed = await Campaign.findOneAndUpdate(
    { _id: campaignId, status: 'active' },
    { $set: { status, closedAt: new Date(), closedReason: reason } },
    { new: true }
  );
  if (!closed) return null;

  console.log(`🎯 Collecte ${closed._id} fermée (${reason}) : ${closed.raisedAmount}/${closed.goalAmount} XOF`);

  if (reason === 'goal_reached') {
    await notifyAll({
      title: 'Objectif atteint 🎉',
      message: `La collecte « ${closed.title} » a atteint son objectif de ${formatXOF(closed.goalAmount)}. Merci à tous les contributeurs !`,
      data: { campaignId: String(closed._id) },
    });
  }
  return closed;
};

/**
 * Comptabiliser un don confirmé dans sa collecte, puis fermer la collecte si l'objectif
 * est atteint. Appelé une seule fois par don (paymentCompletionService ne l'appelle que
 * lorsque le don passe réellement en « completed »).
 *
 * Le don compte même si la collecte vient d'être fermée : un paiement lancé avant la
 * fermeture a été encaissé, il alimente le surplus.
 */
const recordContribution = async (donation) => {
  const campaignId = donation?.campaign?._id || donation?.campaign;
  if (!campaignId) return null;

  try {
    const amountXOF = toXOF(donation.amount, donation.currency);
    const userId = donation.user?._id || donation.user;

    // Nouveau contributeur s'il n'a aucun autre don confirmé pour cette collecte
    const alreadyContributed = await Donation.exists({
      campaign: campaignId,
      user: userId,
      status: 'completed',
      _id: { $ne: donation._id },
    });

    const updated = await Campaign.findByIdAndUpdate(
      campaignId,
      { $inc: { raisedAmount: amountXOF, donationsCount: 1, contributorsCount: alreadyContributed ? 0 : 1 } },
      { new: true }
    );
    if (!updated) return null;

    if (updated.status === 'active' && updated.raisedAmount >= updated.goalAmount) {
      await closeCampaign(updated._id, 'goal_reached');
    }
    return updated;
  } catch (error) {
    // Le paiement est encaissé : une erreur de compteur ne doit pas le faire échouer.
    console.error(`❌ Erreur comptabilisation collecte (don ${donation?._id}):`, error.message);
    return null;
  }
};

/** Fermer les collectes dont la date de fin est passée (tâche cron) */
const closeExpiredCampaigns = async () => {
  const expired = await Campaign.find({ status: 'active', endsAt: { $lte: new Date() } }).select('_id');
  let closed = 0;
  for (const c of expired) {
    if (await closeCampaign(c._id, 'end_date')) closed++;
  }
  return { checked: expired.length, closed };
};

/** Annonce du lancement d'une collecte */
const announceLaunch = (campaign) => notifyAll({
  title: 'Nouvelle collecte',
  message: `${campaign.title} — objectif ${formatXOF(campaign.goalAmount)}. Participez dès maintenant !`,
  data: { campaignId: String(campaign._id) },
});

/** Contributeurs affichables publiquement (prénom + initiale, ou « Anonyme ») */
const getRecentContributors = async (campaignId, limit = 10) => {
  const donations = await Donation.find({ campaign: campaignId, status: 'completed' })
    .sort({ updatedAt: -1 })
    .limit(limit)
    .populate('user', 'firstName lastName')
    .select('amount currency isAnonymous updatedAt user');

  return donations.map((d) => {
    const first = d.user?.firstName || '';
    const initial = d.user?.lastName ? `${d.user.lastName.charAt(0)}.` : '';
    const name = d.isAnonymous || !d.user ? 'Anonyme' : (`${first} ${initial}`.trim() || 'Anonyme');
    return { name, amount: toXOF(d.amount, d.currency), date: d.updatedAt };
  });
};

module.exports = {
  recordContribution,
  closeCampaign,
  closeExpiredCampaigns,
  announceLaunch,
  getRecentContributors,
  formatXOF,
};
