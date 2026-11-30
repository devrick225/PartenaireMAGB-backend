/**
 * Partenaires « Archanges du RIA » : contribution annuelle fixe (400 000 FCFA par défaut,
 * ARCHANGE_ANNUAL_AMOUNT), réglée en 1 à 5 versements mensuels égaux.
 *
 * - L'Archange choisit son plan (1 à 5 mois) : un don « en attente » est créé par versement,
 *   qu'il règle avec le parcours de paiement habituel.
 * - Chaque paiement confirmé met l'engagement à jour ; tout payé = engagement « complété ».
 * - Rappels avant chaque échéance puis relances de retard (statut « en retard », il reste Archange).
 * - À la date anniversaire, il est invité à choisir le plan de sa nouvelle année.
 */
const ArchangeCommitment = require('../models/ArchangeCommitment');
const Donation = require('../models/Donation');
const User = require('../models/User');
const { toXOF } = require('../utils/currency');
const { notifyUser, formatAmount } = require('./notificationService');

const DAY_MS = 24 * 60 * 60 * 1000;
const PLAN_MONTHS = [1, 2, 3, 4, 5];
const PRE_DUE_REMINDER_DAYS = 3;   // rappel 3 jours avant l'échéance
const OVERDUE_REMINDER_EVERY_DAYS = 7;
const MAX_REMINDERS = 5;           // 1 rappel avant échéance + 4 relances de retard

class ArchangeError extends Error {
  constructor(message, status = 400, code = 'ARCHANGE_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const annualAmount = () => {
  const value = Number(process.env.ARCHANGE_ANNUAL_AMOUNT);
  return Number.isFinite(value) && value >= 1000 ? Math.round(value) : 400000;
};

/** Ajoute n mois sans déborder sur le mois suivant (31 janvier + 1 mois = 28/29 février) */
const addMonths = (date, n) => {
  const d = new Date(date);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d;
};

/** Répartit le total en n versements entiers égaux ; l'arrondi va sur le dernier */
const splitAmount = (total, n) => {
  const base = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? total - base * (n - 1) : base));
};

const planOptions = () => {
  const total = annualAmount();
  return PLAN_MONTHS.map(months => {
    const amounts = splitAmount(total, months);
    return {
      months,
      installmentAmount: amounts[0],
      lastInstallmentAmount: amounts[amounts.length - 1],
      label: months === 1 ? 'En une fois (sous 1 mois)' : `En ${months} mois (${months} versements)`
    };
  });
};

const serializeCommitment = (c, now = new Date()) => {
  if (!c) return null;
  const installments = (c.installments || []).map(i => ({
    number: i.number,
    amount: i.amount,
    dueDate: i.dueDate,
    status: i.status,
    paidAt: i.paidAt || null,
    donationId: i.donation ? String(i.donation._id || i.donation) : null,
    overdue: i.status === 'pending' && new Date(i.dueDate) < now
  }));
  const next = installments.find(i => i.status === 'pending') || null;
  return {
    id: String(c._id),
    periodStart: c.periodStart,
    periodEnd: c.periodEnd,
    totalAmount: c.totalAmount,
    currency: c.currency || 'XOF',
    paidAmount: c.paidAmount,
    remainingAmount: Math.max(0, c.totalAmount - c.paidAmount),
    progress: c.totalAmount > 0 ? Math.min(100, Math.round((c.paidAmount / c.totalAmount) * 100)) : 0,
    status: c.status,
    installmentsCount: c.installmentsCount,
    installments,
    nextInstallment: next,
    completedAt: c.completedAt || null
  };
};

const isCurrent = (c, now) => c.periodStart <= now && now < c.periodEnd;

/** Début de la prochaine année d'engagement : anniversaire si l'année précédente vient de finir */
const nextPeriodStart = async (userId, now = new Date()) => {
  const last = await ArchangeCommitment.findOne({ user: userId, status: { $ne: 'cancelled' } }).sort({ periodStart: -1 });
  if (last && last.periodEnd <= now && now.getTime() - last.periodEnd.getTime() < 365 * DAY_MS) {
    return last.periodEnd;
  }
  return now;
};

/** Situation de partenariat d'un utilisateur (type, année en cours, plans, retards) */
const getStatus = async (userOrId, now = new Date()) => {
  const user = userOrId && userOrId.partnerType !== undefined
    ? userOrId
    : await User.findById(userOrId).select('partnerType archangeSince');
  if (!user) throw new ArchangeError('Utilisateur introuvable', 404, 'NOT_FOUND');

  const partnerType = user.partnerType || 'ordinaire';
  const commitments = await ArchangeCommitment.find({ user: user._id, status: { $ne: 'cancelled' } })
    .sort({ periodStart: -1 })
    .limit(10);
  const current = commitments.find(c => isCurrent(c, now)) || null;
  const unpaidPrevious = commitments.filter(c => c !== current && ['active', 'overdue'].includes(c.status));

  return {
    partnerType,
    archangeSince: user.archangeSince || null,
    annualAmount: annualAmount(),
    currency: 'XOF',
    plans: planOptions(),
    current: serializeCommitment(current, now),
    needsPlan: partnerType === 'archange' && !current,
    unpaidPrevious: unpaidPrevious.map(c => serializeCommitment(c, now)),
    history: commitments.filter(c => c !== current).slice(0, 5).map(c => serializeCommitment(c, now))
  };
};

/** Crée l'engagement de l'année et un don « en attente » par versement */
const createCommitment = async (user, months, { now = new Date(), paymentMethod = 'moneyfusion' } = {}) => {
  const n = Number(months);
  if (!PLAN_MONTHS.includes(n)) {
    throw new ArchangeError('Choisissez un plan de 1 à 5 mois', 400, 'INVALID_PLAN');
  }
  if (user.partnerType !== 'archange') {
    throw new ArchangeError('Seuls les Archanges du RIA ont un engagement annuel', 400, 'NOT_ARCHANGE');
  }
  const existing = await ArchangeCommitment.findOne({
    user: user._id, status: { $ne: 'cancelled' }, periodStart: { $lte: now }, periodEnd: { $gt: now }
  });
  if (existing) {
    throw new ArchangeError('Votre engagement de cette année est déjà en place', 409, 'ALREADY_COMMITTED');
  }

  const total = annualAmount();
  const periodStart = await nextPeriodStart(user._id, now);
  const periodEnd = addMonths(periodStart, 12);
  // Les échéances partent du jour du choix (un renouvellement tardif ne crée pas de retard immédiat)
  const planStart = periodStart > now ? periodStart : now;
  const amounts = splitAmount(total, n);
  const installments = amounts.map((amount, i) => {
    const due = addMonths(planStart, i + 1);
    return { number: i + 1, amount, dueDate: due > periodEnd ? periodEnd : due, status: 'pending' };
  });

  let commitment;
  try {
    commitment = await ArchangeCommitment.create({
      user: user._id, periodStart, periodEnd, totalAmount: total, installmentsCount: n, installments
    });
  } catch (error) {
    if (error.code === 11000) {
      throw new ArchangeError('Votre engagement de cette année est déjà en place', 409, 'ALREADY_COMMITTED');
    }
    throw error;
  }

  const created = [];
  try {
    for (const inst of installments) {
      const donation = await Donation.create({
        user: user._id,
        amount: inst.amount,
        currency: 'XOF',
        category: 'archange_ria',
        type: 'one_time',
        paymentMethod: ['moneyfusion', 'geniuspay'].includes(paymentMethod) ? paymentMethod : 'moneyfusion',
        status: 'pending',
        message: n === 1
          ? 'Archange du RIA – contribution annuelle'
          : `Archange du RIA – versement ${inst.number}/${n}`,
        archangeCommitment: commitment._id,
        installmentNumber: inst.number,
        dueDate: inst.dueDate
      });
      created.push(donation);
    }
  } catch (error) {
    // Pas d'engagement à moitié créé
    await Donation.deleteMany({ _id: { $in: created.map(d => d._id) } });
    await ArchangeCommitment.deleteOne({ _id: commitment._id });
    throw error;
  }

  commitment.installments.forEach((inst, i) => { inst.donation = created[i]._id; });
  await commitment.save();

  const first = commitment.installments[0];
  await notifyUser(user._id, {
    title: 'Engagement Archange enregistré',
    message: n === 1
      ? `Votre contribution annuelle de ${formatAmount(total)} est à régler avant le ${first.dueDate.toLocaleDateString('fr-FR')}.`
      : `${n} versements de ${formatAmount(amounts[0])}. Premier versement avant le ${first.dueDate.toLocaleDateString('fr-FR')}.`,
    type: 'donation',
    data: { commitmentId: String(commitment._id), donationId: String(created[0]._id) }
  });

  return commitment;
};

/** Annule les versements encore impayés des engagements en cours (passage en Ordinaire) */
const cancelOpenCommitments = async (userId, now = new Date()) => {
  const open = await ArchangeCommitment.find({ user: userId, status: { $in: ['active', 'overdue'] } });
  for (const c of open) {
    for (const inst of c.installments) {
      if (inst.status !== 'pending') continue;
      // Un versement dont le paiement est en cours (processing) n'est pas annulé
      const res = inst.donation
        ? await Donation.updateOne({ _id: inst.donation, status: 'pending' }, { $set: { status: 'cancelled' } })
        : { modifiedCount: 1 };
      if (res.modifiedCount > 0) inst.status = 'cancelled';
    }
    c.status = 'cancelled';
    c.cancelledAt = now;
    await c.save();
  }
  return open.length;
};

/** Change le type de partenaire ; pour un Archange, crée l'engagement si un plan est fourni */
const setPartnerType = async (userId, type, { months, now = new Date(), paymentMethod } = {}) => {
  if (!['ordinaire', 'archange'].includes(type)) {
    throw new ArchangeError('Type de partenaire invalide', 400, 'INVALID_TYPE');
  }
  const user = await User.findById(userId);
  if (!user) throw new ArchangeError('Utilisateur introuvable', 404, 'NOT_FOUND');

  if (type === 'ordinaire') {
    if (user.partnerType === 'archange') {
      await cancelOpenCommitments(user._id, now);
      await User.updateOne({ _id: user._id }, { $set: { partnerType: 'ordinaire' } });
      user.partnerType = 'ordinaire';
    }
    return getStatus(user, now);
  }

  if (user.partnerType !== 'archange') {
    await User.updateOne({ _id: user._id }, { $set: { partnerType: 'archange', archangeSince: now } });
    user.partnerType = 'archange';
    user.archangeSince = now;
    await require('./badgeService').evaluateBadges(user._id);
  }
  if (months !== undefined && months !== null && months !== '') {
    await createCommitment(user, months, { now, paymentMethod });
  }
  return getStatus(user, now);
};

/** Paiement confirmé d'un versement : met l'engagement à jour (idempotent) */
const recordInstallmentPaid = async (donation, now = new Date()) => {
  if (!donation?.archangeCommitment || !donation.installmentNumber) return null;
  const amount = toXOF(donation.amount, donation.currency);

  const updated = await ArchangeCommitment.findOneAndUpdate(
    { _id: donation.archangeCommitment, installments: { $elemMatch: { number: donation.installmentNumber, status: { $ne: 'paid' } } } },
    {
      $set: { 'installments.$.status': 'paid', 'installments.$.paidAt': now },
      $inc: { paidAmount: amount }
    },
    { new: true }
  );
  if (!updated) return null; // déjà enregistré

  const userId = updated.user;
  const pending = updated.installments.filter(i => i.status === 'pending');

  if (pending.length === 0 && ['active', 'overdue'].includes(updated.status)) {
    const done = await ArchangeCommitment.findOneAndUpdate(
      { _id: updated._id, status: { $in: ['active', 'overdue'] } },
      { $set: { status: 'completed', completedAt: now } },
      { new: true }
    );
    if (done) {
      await notifyUser(userId, {
        title: 'Contribution annuelle complète 🎉',
        message: `Merci ! Vous avez réglé votre contribution d'Archange du RIA de ${formatAmount(done.totalAmount)} pour cette année.`,
        type: 'donation',
        data: { commitmentId: String(done._id) }
      });
    }
    return done || updated;
  }

  // Plus aucun versement en retard : l'engagement redevient « en cours »
  if (updated.status === 'overdue' && !pending.some(i => i.dueDate < now)) {
    await ArchangeCommitment.updateOne({ _id: updated._id, status: 'overdue' }, { $set: { status: 'active' } });
  }
  if (pending.length > 0) {
    const next = pending[0];
    await notifyUser(userId, {
      title: 'Versement Archange reçu',
      message: `Reste ${formatAmount(updated.totalAmount - updated.paidAmount)}. Prochain versement de ${formatAmount(next.amount)} avant le ${next.dueDate.toLocaleDateString('fr-FR')}.`,
      type: 'donation',
      data: { commitmentId: String(updated._id), donationId: next.donation ? String(next.donation) : undefined }
    });
  }
  return updated;
};

// ---------------------------------------------------------------------------
// Rappels (cron quotidien)
// ---------------------------------------------------------------------------

const sendReminder = async (user, { title, message, data }) => {
  await notifyUser(user._id, { title, message, type: 'donation', data });

  if (user.email && user.emailNotifications?.reminders !== false) {
    try {
      const appUrl = (process.env.FRONTEND_NEW_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '');
      await require('./emailService').sendEmail(
        user.email,
        `${title} – PARTENAIRE MAGB`,
        `<p>Bonjour ${user.firstName || ''},</p><p>${message}</p>`
        + (appUrl ? `<p><a href="${appUrl}/partenariat">Voir mon engagement</a></p>` : '')
        + '<p>Merci pour votre fidélité,<br>PARTENAIRE MAGB</p>'
      );
    } catch (error) {
      console.error('⚠️ Rappel Archange (email) non envoyé:', error.message);
    }
  }

  if (user.phone && user.smsNotifications?.reminders) {
    try {
      const smsService = require('./smsService');
      if (smsService.isAvailable()) {
        await smsService.sendSms(user.phone, `Bonjour ${user.firstName || ''},\n${message}\nPARTENAIRE MAGB`);
      }
    } catch (error) {
      console.error('⚠️ Rappel Archange (SMS) non envoyé:', error.message);
    }
  }
};

const processDue = async (now = new Date()) => {
  const results = { reminded: 0, overdue: 0, renewals: 0, errors: 0 };
  const soon = new Date(now.getTime() + PRE_DUE_REMINDER_DAYS * DAY_MS);

  const commitments = await ArchangeCommitment.find({
    status: { $in: ['active', 'overdue'] },
    installments: { $elemMatch: { status: 'pending', dueDate: { $lte: soon } } }
  }).populate('user', 'firstName email phone partnerType emailNotifications smsNotifications');

  for (const c of commitments) {
    try {
      const user = c.user;
      if (!user) continue;

      const hasOverdue = c.installments.some(i => i.status === 'pending' && i.dueDate < now);
      if (hasOverdue && c.status === 'active') {
        const res = await ArchangeCommitment.updateOne({ _id: c._id, status: 'active' }, { $set: { status: 'overdue' } });
        if (res.modifiedCount > 0) results.overdue++;
      }

      for (const inst of c.installments) {
        if (inst.status !== 'pending' || inst.dueDate > soon || inst.remindersSent >= MAX_REMINDERS) continue;
        const overdue = inst.dueDate < now;
        const last = inst.lastReminderAt ? inst.lastReminderAt.getTime() : 0;
        const due = overdue
          ? (last < inst.dueDate.getTime() || now.getTime() - last >= OVERDUE_REMINDER_EVERY_DAYS * DAY_MS)
          : inst.remindersSent === 0;
        if (!due) continue;

        // Réserver le rappel de façon atomique (pas de doublon si deux traitements se croisent)
        const claim = await ArchangeCommitment.updateOne(
          { _id: c._id, installments: { $elemMatch: { number: inst.number, status: 'pending', remindersSent: inst.remindersSent } } },
          { $inc: { 'installments.$.remindersSent': 1 }, $set: { 'installments.$.lastReminderAt': now } }
        );
        if (claim.modifiedCount === 0) continue;

        const label = c.installmentsCount === 1 ? 'votre contribution annuelle' : `votre versement ${inst.number}/${c.installmentsCount}`;
        await sendReminder(user, overdue ? {
          title: 'Versement Archange en retard',
          message: `${label.charAt(0).toUpperCase() + label.slice(1)} de ${formatAmount(inst.amount)} était attendu le ${inst.dueDate.toLocaleDateString('fr-FR')}. Vous pouvez le régler dans l'application.`,
          data: { commitmentId: String(c._id), donationId: inst.donation ? String(inst.donation) : undefined }
        } : {
          title: 'Échéance Archange bientôt',
          message: `Pensez à régler ${label} de ${formatAmount(inst.amount)} avant le ${inst.dueDate.toLocaleDateString('fr-FR')}.`,
          data: { commitmentId: String(c._id), donationId: inst.donation ? String(inst.donation) : undefined }
        });
        results.reminded++;
      }
    } catch (error) {
      results.errors++;
      console.error(`❌ Erreur rappels Archange ${c._id}:`, error.message);
    }
  }

  // Date anniversaire : inviter à choisir le plan de la nouvelle année
  const ended = await ArchangeCommitment.find({
    periodEnd: { $lte: now }, renewalNotified: false, status: { $ne: 'cancelled' }
  }).populate('user', 'firstName email phone partnerType emailNotifications smsNotifications');

  for (const c of ended) {
    try {
      const claim = await ArchangeCommitment.updateOne({ _id: c._id, renewalNotified: false }, { $set: { renewalNotified: true } });
      if (claim.modifiedCount === 0 || !c.user || c.user.partnerType !== 'archange') continue;
      const hasNext = await ArchangeCommitment.exists({
        user: c.user._id, status: { $ne: 'cancelled' }, periodStart: { $gte: c.periodEnd }
      });
      if (hasNext) continue;
      await sendReminder(c.user, {
        title: "Nouvelle année d'Archange",
        message: `Votre nouvelle année d'Archange du RIA commence. Choisissez votre plan de paiement (1 à 5 mois) pour votre contribution de ${formatAmount(annualAmount())}.`,
        data: { partnership: true }
      });
      results.renewals++;
    } catch (error) {
      results.errors++;
      console.error(`❌ Erreur renouvellement Archange ${c._id}:`, error.message);
    }
  }

  return results;
};

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

const listArchanges = async ({ status, now = new Date() } = {}) => {
  const users = await User.find({ partnerType: 'archange' })
    .select('firstName lastName email phone partnerId archangeSince')
    .sort({ lastName: 1, firstName: 1 })
    .lean();
  const commitments = await ArchangeCommitment.find({ user: { $in: users.map(u => u._id) }, status: { $ne: 'cancelled' } })
    .sort({ periodStart: -1 })
    .lean();

  const byUser = new Map();
  commitments.forEach(c => {
    const key = String(c.user);
    if (!byUser.has(key)) byUser.set(key, []);
    byUser.get(key).push(c);
  });

  const total = annualAmount();
  const rows = users.map(u => {
    const list = byUser.get(String(u._id)) || [];
    const current = list.find(c => isCurrent(c, now)) || null;
    const overdue = list.some(c => c.status === 'overdue');
    const state = overdue ? 'overdue' : !current ? 'needs_plan' : current.status === 'completed' ? 'completed' : 'active';
    return {
      user: {
        id: String(u._id),
        name: [u.firstName, u.lastName].filter(Boolean).join(' '),
        email: u.email,
        phone: u.phone,
        partnerId: u.partnerId || null,
        archangeSince: u.archangeSince || null
      },
      state,
      current: serializeCommitment(current, now),
      overdueAmount: list
        .filter(c => c.status === 'overdue')
        .reduce((sum, c) => sum + c.installments
          .filter(i => i.status === 'pending' && new Date(i.dueDate) < now)
          .reduce((s, i) => s + i.amount, 0), 0)
    };
  });

  const summary = {
    total: rows.length,
    completed: rows.filter(r => r.state === 'completed').length,
    active: rows.filter(r => r.state === 'active').length,
    overdue: rows.filter(r => r.state === 'overdue').length,
    needsPlan: rows.filter(r => r.state === 'needs_plan').length,
    collected: rows.reduce((sum, r) => sum + (r.current?.paidAmount || 0), 0),
    expected: rows.filter(r => r.current).length * total,
    annualAmount: total
  };

  return { summary, archanges: status ? rows.filter(r => r.state === status) : rows };
};

module.exports = {
  ArchangeError,
  annualAmount,
  planOptions,
  splitAmount,
  addMonths,
  getStatus,
  createCommitment,
  setPartnerType,
  cancelOpenCommitments,
  recordInstallmentPaid,
  processDue,
  listArchanges,
  serializeCommitment
};
