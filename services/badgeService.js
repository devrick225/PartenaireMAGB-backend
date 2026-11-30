const User = require('../models/User');
const Donation = require('../models/Donation');
const ArchangeCommitment = require('../models/ArchangeCommitment');

/**
 * Badges de gamification.
 *
 * Les règles sont recalculées à partir des données (totaux du donateur, dons de collecte,
 * engagements d'Archange) : l'attribution est idempotente et rattrape les anciens comptes.
 * Un badge gagné reste acquis (un remboursement ne le retire pas).
 *
 * `icon` est une clé neutre : chaque client (mobile, web) la traduit en icône.
 */
const BADGES = [
  {
    code: 'premier_don',
    name: 'Premier don',
    description: 'Votre premier don a été confirmé.',
    hint: 'Faites votre premier don.',
    icon: 'heart',
    target: 1,
    value: s => s.donationCount,
  },
  {
    code: 'fidele',
    name: 'Partenaire fidèle',
    description: '10 dons confirmés.',
    hint: 'Atteignez 10 dons confirmés.',
    icon: 'repeat',
    target: 10,
    value: s => s.donationCount,
  },
  {
    code: 'pilier',
    name: 'Pilier de la maison',
    description: '50 dons confirmés.',
    hint: 'Atteignez 50 dons confirmés.',
    icon: 'home',
    target: 50,
    value: s => s.donationCount,
  },
  {
    code: 'bronze',
    name: 'Partenaire Bronze',
    description: 'Plus de 300 000 FCFA donnés.',
    hint: 'Dépassez 300 000 FCFA de dons.',
    icon: 'medal-bronze',
    target: 300001,
    money: true,
    value: s => s.totalDonations,
  },
  {
    code: 'argent',
    name: 'Partenaire Argent',
    description: 'Plus de 1 000 000 FCFA donnés.',
    hint: 'Dépassez 1 000 000 FCFA de dons.',
    icon: 'medal-silver',
    target: 1000001,
    money: true,
    value: s => s.totalDonations,
  },
  {
    code: 'or',
    name: 'Partenaire Or',
    description: 'Plus de 10 000 000 FCFA donnés.',
    hint: 'Dépassez 10 000 000 FCFA de dons.',
    icon: 'medal-gold',
    target: 10000001,
    money: true,
    value: s => s.totalDonations,
  },
  {
    code: 'soutien_collecte',
    name: 'Soutien des collectes',
    description: 'Vous avez donné pour une collecte.',
    hint: 'Participez à une collecte.',
    icon: 'flag',
    target: 1,
    value: s => s.campaignDonations,
  },
  {
    code: 'archange',
    name: 'Archange du RIA',
    description: 'Vous avez rejoint les Archanges du RIA.',
    hint: 'Devenez Archange du RIA.',
    icon: 'ribbon',
    target: 1,
    value: s => (s.partnerType === 'archange' || s.archangeSince ? 1 : 0),
  },
  {
    code: 'engagement_honore',
    name: 'Engagement honoré',
    description: "Votre contribution annuelle d'Archange est entièrement réglée.",
    hint: "Réglez votre contribution annuelle d'Archange.",
    icon: 'trophy',
    target: 1,
    value: s => s.completedCommitments,
  },
];

const BY_CODE = Object.fromEntries(BADGES.map(b => [b.code, b]));

const collectStats = async (user) => {
  const [campaignDonations, completedCommitments] = await Promise.all([
    Donation.countDocuments({ user: user._id, campaign: { $ne: null }, status: 'completed' }),
    ArchangeCommitment.countDocuments({ user: user._id, status: 'completed' }),
  ]);
  return {
    donationCount: Number(user.donationCount) || 0,
    totalDonations: Number(user.totalDonations) || 0,
    partnerType: user.partnerType,
    archangeSince: user.archangeSince,
    campaignDonations,
    completedCommitments,
  };
};

const formatTarget = (badge, n) => (badge.money ? `${Math.round(n).toLocaleString('fr-FR').replace(/\s/g, ' ')} FCFA` : String(n));

/**
 * Attribue les badges nouvellement mérités. Renvoie la liste des badges gagnés à l'instant.
 * notify = false : attribution silencieuse (rattrapage lors de la consultation).
 * Ne lève jamais d'erreur : un badge raté ne doit pas faire échouer un paiement.
 */
const evaluateBadges = async (userOrId, { notify = true } = {}) => {
  try {
    const id = userOrId?._id || userOrId;
    if (!id) return [];
    const user = await User.findById(id).select('donationCount totalDonations partnerType archangeSince badges');
    if (!user) return [];

    const owned = new Set((user.badges || []).map(b => b.code).filter(Boolean));
    const stats = await collectStats(user);
    const earned = [];

    for (const badge of BADGES) {
      if (owned.has(badge.code) || badge.value(stats) < badge.target) continue;
      // Condition sur le code : deux évaluations simultanées n'ajoutent pas deux fois le badge
      const res = await User.updateOne(
        { _id: user._id, 'badges.code': { $ne: badge.code } },
        { $push: { badges: { code: badge.code, name: badge.name, description: badge.description, icon: badge.icon, earnedAt: new Date() } } }
      );
      if (res.modifiedCount) earned.push(badge);
    }

    if (notify && earned.length) {
      const { notifyUser } = require('./notificationService');
      for (const badge of earned) {
        await notifyUser(user._id, {
          title: `Nouveau badge : ${badge.name} 🏅`,
          message: `${badge.description} Merci pour votre fidélité !`,
          type: 'general',
          data: { badge: badge.code },
        });
      }
    }
    return earned;
  } catch (error) {
    console.error('⚠️ Évaluation des badges:', error.message);
    return [];
  }
};

/** Catalogue complet pour l'utilisateur : gagnés (avec date) et à débloquer (avec progression) */
const listBadges = async (userId) => {
  await evaluateBadges(userId, { notify: false });
  const user = await User.findById(userId).select('donationCount totalDonations partnerType archangeSince badges');
  if (!user) return null;
  const stats = await collectStats(user);
  const ownedByCode = new Map((user.badges || []).filter(b => b.code).map(b => [b.code, b]));

  const badges = BADGES.map(badge => {
    const owned = ownedByCode.get(badge.code);
    const current = Math.min(badge.value(stats), badge.target);
    return {
      code: badge.code,
      name: badge.name,
      description: owned ? badge.description : badge.hint,
      icon: badge.icon,
      earned: !!owned,
      earnedAt: owned?.earnedAt || null,
      progress: { current, target: badge.target, percent: Math.round((current / badge.target) * 100), label: `${formatTarget(badge, current)} / ${formatTarget(badge, badge.target)}` },
    };
  });

  return { badges, earnedCount: badges.filter(b => b.earned).length, total: badges.length };
};

module.exports = { BADGES, BY_CODE, evaluateBadges, listBadges };
