const mongoose = require('mongoose');

/**
 * Collecte (crowdfunding) lancée par un administrateur.
 *
 * Cycle de vie : draft → active → reached (objectif atteint, fermeture automatique)
 *                                → ended   (date de fin passée ou clôture manuelle)
 *                draft → cancelled
 *
 * raisedAmount n'augmente qu'à la confirmation d'un paiement (paymentCompletionService),
 * en XOF. Les paiements lancés avant la fermeture et confirmés après continuent de compter :
 * le dépassement éventuel de l'objectif est conservé (surplus).
 */
const campaignSchema = new mongoose.Schema({
  title: {
    type: String,
    required: [true, 'Le titre est requis'],
    trim: true,
    maxlength: [120, 'Le titre ne peut pas dépasser 120 caractères'],
  },
  description: {
    type: String,
    trim: true,
    maxlength: [3000, 'La description ne peut pas dépasser 3000 caractères'],
    default: '',
  },
  coverImage: {
    url: String,
    publicId: String,
  },
  goalAmount: {
    type: Number,
    required: [true, "L'objectif est requis"],
    min: [1000, "L'objectif doit être d'au moins 1 000 FCFA"],
  },
  currency: {
    type: String,
    enum: ['XOF'],
    default: 'XOF',
  },
  minDonation: {
    type: Number,
    min: [200, 'Le don minimum ne peut pas être inférieur à 200 FCFA'],
    default: 200,
  },
  raisedAmount: { type: Number, default: 0, min: 0 },
  donationsCount: { type: Number, default: 0, min: 0 },
  contributorsCount: { type: Number, default: 0, min: 0 },
  status: {
    type: String,
    enum: ['draft', 'active', 'reached', 'ended', 'cancelled'],
    default: 'draft',
  },
  startedAt: Date,
  endsAt: Date,
  closedAt: Date,
  closedReason: {
    type: String,
    enum: ['goal_reached', 'end_date', 'manual', null],
    default: null,
  },
  createdBy: { type: mongoose.Schema.ObjectId, ref: 'User' },
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

campaignSchema.virtual('progress').get(function () {
  if (!this.goalAmount) return 0;
  return Math.round((this.raisedAmount / this.goalAmount) * 1000) / 10;
});

campaignSchema.virtual('surplus').get(function () {
  return Math.max(0, (this.raisedAmount || 0) - (this.goalAmount || 0));
});

/** Une collecte accepte de nouveaux dons seulement si elle est active et non échue */
campaignSchema.methods.acceptsDonations = function (now = new Date()) {
  return this.status === 'active' && (!this.endsAt || this.endsAt > now);
};

campaignSchema.index({ status: 1, createdAt: -1 });
campaignSchema.index({ status: 1, endsAt: 1 });

module.exports = mongoose.model('Campaign', campaignSchema);
