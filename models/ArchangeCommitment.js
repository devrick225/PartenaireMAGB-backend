const mongoose = require('mongoose');

/**
 * Engagement annuel d'un « Archange du RIA » : une contribution fixe par an
 * (400 000 FCFA par défaut), réglée en 1 à 5 versements mensuels égaux.
 * Chaque versement est un don « en attente » que l'Archange règle comme un autre.
 */
const installmentSchema = new mongoose.Schema({
  number: { type: Number, required: true, min: 1, max: 5 },
  amount: { type: Number, required: true, min: 1 },
  dueDate: { type: Date, required: true },
  donation: { type: mongoose.Schema.ObjectId, ref: 'Donation' },
  status: { type: String, enum: ['pending', 'paid', 'cancelled'], default: 'pending' },
  paidAt: Date,
  // Rappels envoyés pour ce versement (avant échéance puis relances de retard)
  remindersSent: { type: Number, default: 0 },
  lastReminderAt: Date
}, { _id: false });

const archangeCommitmentSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.ObjectId, ref: 'User', required: true, index: true },
  // Année d'engagement : de la date d'adhésion (ou anniversaire) à un an plus tard
  periodStart: { type: Date, required: true },
  periodEnd: { type: Date, required: true },
  totalAmount: { type: Number, required: true, min: 1 },
  currency: { type: String, default: 'XOF' },
  installmentsCount: { type: Number, required: true, min: 1, max: 5 },
  installments: { type: [installmentSchema], default: [] },
  paidAmount: { type: Number, default: 0 },
  status: {
    type: String,
    enum: ['active', 'completed', 'overdue', 'cancelled'],
    default: 'active',
    index: true
  },
  completedAt: Date,
  cancelledAt: Date,
  // Rappel « nouvelle année : choisissez votre plan » envoyé à l'échéance de cette année
  renewalNotified: { type: Boolean, default: false }
}, { timestamps: true });

// Une seule année d'engagement par date de début pour un même Archange
archangeCommitmentSchema.index({ user: 1, periodStart: 1 }, { unique: true });
archangeCommitmentSchema.index({ status: 1, periodEnd: 1 });

archangeCommitmentSchema.virtual('remainingAmount').get(function () {
  return Math.max(0, this.totalAmount - this.paidAmount);
});

archangeCommitmentSchema.virtual('progress').get(function () {
  return this.totalAmount > 0 ? Math.min(100, Math.round((this.paidAmount / this.totalAmount) * 100)) : 0;
});

archangeCommitmentSchema.set('toJSON', { virtuals: true });
archangeCommitmentSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('ArchangeCommitment', archangeCommitmentSchema);
