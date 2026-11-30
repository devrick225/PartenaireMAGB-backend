const mongoose = require('mongoose');
const moment = require('moment');
const mongoosePaginate = require('mongoose-paginate-v2');

const donationSchema = new mongoose.Schema({
  // Référence utilisateur
  user: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: [true, 'L\'utilisateur est requis']
  },
  
  // Informations de base du don
  amount: {
    type: Number,
    required: [true, 'Le montant est requis'],
    // Le minimum dépend de la devise : 200 XOF, mais 1 EUR / 1 USD
    // (un minimum unique de 200 rendait impossibles les dons de moins de 200 € ou 200 $)
    validate: {
      validator: function(value) {
        return value >= donationSchema.statics.minAmountFor(this.currency);
      },
      message: function(props) {
        return `Le montant minimum est de 200 XOF (ou 1 EUR / 1 USD) — reçu : ${props.value}`;
      }
    }
  },
  currency: {
    type: String,
    enum: ['XOF', 'EUR', 'USD'],
    required: [true, 'La devise est requise'],
    default: 'XOF'
  },
  
  // Catégorie du don (aligné avec le frontend)
  category: {
    type: String,
    enum: [
      'don_mensuel',           // Contribution mensuelle régulière
      'don_trimestriel',       // Contribution tous les 3 mois
      'don_semestriel',        // Contribution tous les 6 mois
      'don_ponctuel',          // Don unique, sans engagement
      'don_libre',             // Don libre (legacy)
      'don_concert_femmes',    // Don Concert des Femmes (legacy)
      'don_ria_2025',          // Don RIA 2025 (legacy)
      'archange_ria'           // Versement de la contribution annuelle d'un Archange du RIA
    ],
    required: [true, 'La catégorie est requise']
  },
  
  // Type de don
  type: {
    type: String,
    enum: ['one_time', 'recurring'],
    required: [true, 'Le type de don est requis'],
    default: 'one_time'
  },
  
  // Configuration pour les dons récurrents
  recurring: {
    frequency: {
      type: String,
      enum: ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'],
      required: function() {
        return this.type === 'recurring';
      }
    },
    interval: {
      type: Number,
      default: 1,
      min: [1, 'L\'intervalle doit être au minimum de 1']
    },
    dayOfWeek: {
      type: Number,
      min: 0,
      max: 6, // 0 = Dimanche, 6 = Samedi
      required: function() {
        return this.type === 'recurring' && this.recurring.frequency === 'weekly';
      }
    },
    dayOfMonth: {
      type: Number,
      min: 1,
      max: 31,
      required: function() {
        return this.type === 'recurring' && 
               ['monthly', 'quarterly', 'yearly'].includes(this.recurring.frequency);
      }
    },
    startDate: {
      type: Date,
      required: function() {
        return this.type === 'recurring';
      }
    },
    endDate: {
      type: Date,
      validate: {
        validator: function(value) {
          return !value || value > this.recurring.startDate;
        },
        message: 'La date de fin doit être postérieure à la date de début'
      }
    },
    maxOccurrences: {
      type: Number,
      min: [1, 'Le nombre maximum d\'occurrences doit être au minimum de 1']
    },
    isActive: {
      type: Boolean,
      default: true
    },
    nextPaymentDate: {
      type: Date,
      required: function() {
        return this.type === 'recurring';
      }
    },
    totalExecutions: {
      type: Number,
      default: 0
    }
  },
  
  // Statut du don
  status: {
    type: String,
    enum: [
      'pending',     // En attente
      'processing',  // En traitement
      'completed',   // Complété
      'failed',      // Échoué
      'cancelled',   // Annulé
      'refunded',    // Remboursé
      'scheduled'    // Programmé (pour récurrent)
    ],
    default: 'pending'
  },
  
  // Informations de paiement
  paymentMethod: {
    type: String,
    enum: ['card', 'mobile_money', 'bank_transfer', 'cash', 'paypal', 'moneyfusion', 'paydunya', 'geniuspay'],
    required: [true, 'La méthode de paiement est requise']
  },
  
  // Clé fournie par le client (en-tête Idempotency-Key) : un même envoi rejoué
  // (double appui, nouvelle tentative réseau) ne crée pas un second don
  idempotencyKey: {
    type: String,
    maxlength: 100
  },

  // Relances envoyées pour une échéance restée impayée
  paymentReminders: {
    count: { type: Number, default: 0 },
    lastSentAt: Date
  },

  // Montant déjà remboursé au donateur (dans la devise du don). Les statistiques
  // comptent le montant net ; un don entièrement remboursé passe au statut « refunded ».
  refundedAmount: {
    type: Number,
    default: 0,
    min: 0
  },

  // Échéance d'un don récurrent : don « abonnement » d'origine et rang de l'échéance
  recurringParent: {
    type: mongoose.Schema.ObjectId,
    ref: 'Donation'
  },
  occurrenceNumber: Number,

  // Versement d'un engagement annuel « Archange du RIA »
  archangeCommitment: {
    type: mongoose.Schema.ObjectId,
    ref: 'ArchangeCommitment'
  },
  installmentNumber: Number,
  dueDate: Date,

  // Référence au paiement
  payment: {
    type: mongoose.Schema.ObjectId,
    ref: 'Payment'
  },
  
  // Informations supplémentaires
  message: {
    type: String,
    maxlength: [500, 'Le message ne peut pas dépasser 500 caractères']
  },
  isAnonymous: {
    type: Boolean,
    default: false
  },
  
  // Reçu et documentation
  receipt: {
    number: {
      type: String,
      unique: true,
      sparse: true  // Permet plusieurs documents sans numéro de reçu (null/undefined)
    },
    issued: {
      type: Boolean,
      default: false
    },
    issuedAt: Date,
    downloadUrl: String
  },
  
  // Informations de campagne/événement
  campaign: {
    type: mongoose.Schema.ObjectId,
    ref: 'Campaign',
    index: true
  },
  event: {
    type: mongoose.Schema.ObjectId,
    ref: 'Event'
  },
  
  // Dédicace ou hommage
  dedication: {
    type: {
      type: String,
      enum: ['honor', 'memory', 'celebration']
    },
    name: String,
    message: String
  },
  
  // Métadonnées administratives
  processedBy: {
    type: mongoose.Schema.ObjectId,
    ref: 'User'
  },
  processedAt: Date,
  
  // Informations de traitement
  transactionId: String,
  
  // Notifications
  notifications: {
    donorNotified: {
      type: Boolean,
      default: false
    },
    adminNotified: {
      type: Boolean,
      default: false
    },
    receiptSent: {
      type: Boolean,
      default: false
    }
  },
  
  // Audit trail
  history: [{
    action: {
      type: String,
      enum: ['created', 'updated', 'processed', 'completed', 'failed', 'cancelled', 'refunded']
    },
    description: String,
    performedBy: {
      type: mongoose.Schema.ObjectId,
      ref: 'User'
    },
    performedAt: {
      type: Date,
      default: Date.now
    },
    metadata: mongoose.Schema.Types.Mixed
  }]
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// Montant minimum d'un don selon sa devise
donationSchema.statics.minAmountFor = function(currency) {
  return currency === 'EUR' || currency === 'USD' ? 1 : 200;
};

// Indexes pour les performances
donationSchema.index({ user: 1 });
donationSchema.index({ status: 1 });
donationSchema.index({ type: 1 });
donationSchema.index({ category: 1 });
donationSchema.index({ createdAt: -1 });
donationSchema.index({ 'recurring.isActive': 1 });
donationSchema.index({ 'recurring.nextPaymentDate': 1 });
donationSchema.index({ recurringParent: 1 }, { sparse: true });
donationSchema.index({ archangeCommitment: 1 }, { sparse: true });
donationSchema.index(
  { user: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

// Index composé pour les dons récurrents actifs
donationSchema.index({ 
  type: 1, 
  'recurring.isActive': 1, 
  'recurring.nextPaymentDate': 1 
});

// Virtual pour le montant formaté
donationSchema.virtual('formattedAmount').get(function() {
  // amount/currency peuvent être absents si le document a été chargé avec un select() partiel
  if (this.amount === undefined || this.amount === null) return undefined;
  const formatter = new Intl.NumberFormat('fr-FR', {
    style: 'currency',
    currency: this.currency || 'XOF',
    minimumFractionDigits: 0
  });
  return formatter.format(this.amount);
});

// Virtual pour vérifier si le don est en cours
donationSchema.virtual('isPending').get(function() {
  return ['pending', 'processing'].includes(this.status);
});

// Virtual pour vérifier si c'est un don récurrent actif
donationSchema.virtual('isActiveRecurring').get(function() {
  return this.type === 'recurring' && !!this.recurring?.isActive;
});

// Middleware pre-save pour générer le numéro de reçu
donationSchema.pre('save', async function(next) {
  if (this.isNew && !this.receipt.number) {
    const year = new Date().getFullYear();
    const month = String(new Date().getMonth() + 1).padStart(2, '0');
    
    // Utiliser un compteur basé sur le timestamp + random pour éviter les doublons
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 6).toUpperCase();
    
    this.receipt.number = `DON-${year}${month}-${timestamp}-${random}`;
  }
  
  next();
});

// Méthode pour calculer la prochaine date de paiement
donationSchema.methods.calculateNextPaymentDate = function() {
  if (this.type !== 'recurring' || !this.recurring.isActive) return null;
  
  const { frequency, dayOfWeek, dayOfMonth, startDate } = this.recurring;
  const interval = this.recurring.interval || 1;
  let nextDate = moment(this.recurring.nextPaymentDate || startDate);

  // moment.date(31) déborde sur le mois suivant pour les mois plus courts :
  // on borne au dernier jour du mois (ex. le 31 -> 30 avril, 28/29 février)
  const setDayOfMonth = (date) => date.date(Math.min(dayOfMonth, date.daysInMonth()));
  
  switch (frequency) {
    case 'daily':
      nextDate.add(interval, 'days');
      break;
    
    case 'weekly':
      if (dayOfWeek !== undefined) {
        nextDate.day(dayOfWeek);
        if (nextDate.isSameOrBefore(moment())) {
          nextDate.add(interval, 'weeks');
        }
      } else {
        nextDate.add(interval, 'weeks');
      }
      break;
    
    case 'monthly':
      if (dayOfMonth) {
        setDayOfMonth(nextDate);
        if (nextDate.isSameOrBefore(moment())) {
          setDayOfMonth(nextDate.add(interval, 'months'));
        }
      } else {
        nextDate.add(interval, 'months');
      }
      break;
    
    case 'quarterly':
      if (dayOfMonth) {
        setDayOfMonth(nextDate);
        if (nextDate.isSameOrBefore(moment())) {
          setDayOfMonth(nextDate.add(interval * 3, 'months'));
        }
      } else {
        nextDate.add(interval * 3, 'months');
      }
      break;
    
    case 'yearly':
      if (dayOfMonth) {
        setDayOfMonth(nextDate);
        if (nextDate.isSameOrBefore(moment())) {
          setDayOfMonth(nextDate.add(interval, 'years'));
        }
      } else {
        nextDate.add(interval, 'years');
      }
      break;
  }
  
  // Vérifier si on a atteint la date de fin ou le nombre max d'occurrences
  if (this.recurring.endDate && nextDate.isAfter(this.recurring.endDate)) {
    this.recurring.isActive = false;
    return null;
  }
  
  if (this.recurring.maxOccurrences && 
      this.recurring.totalExecutions >= this.recurring.maxOccurrences) {
    this.recurring.isActive = false;
    return null;
  }
  
  this.recurring.nextPaymentDate = nextDate.toDate();
  return this.recurring.nextPaymentDate;
};

// Méthode pour marquer un paiement récurrent comme exécuté
donationSchema.methods.markRecurringExecuted = function() {
  if (this.type === 'recurring') {
    this.recurring.totalExecutions += 1;
    this.calculateNextPaymentDate();
    this.addToHistory('processed', 'Paiement récurrent exécuté');
  }
  return this.save();
};

// Méthode pour arrêter un don récurrent
donationSchema.methods.stopRecurring = function(reason = 'Arrêté par l\'utilisateur') {
  if (this.type === 'recurring') {
    this.recurring.isActive = false;
    this.addToHistory('cancelled', reason);
    console.log('🔄 stopRecurring - Don récurrent marqué comme inactif:', {
      donationId: this._id,
      reason: reason,
      isActive: this.recurring.isActive
    });
  }
  // Désactiver la validation pour éviter les erreurs sur les données existantes
  return this.save({ validateBeforeSave: false });
};

// Méthode pour ajouter une entrée à l'historique
donationSchema.methods.addToHistory = function(action, description, performedBy = null, metadata = {}) {
  try {
    // S'assurer que history est initialisé
    if (!this.history) {
      this.history = [];
    }
    
    this.history.push({
      action,
      description,
      performedBy,
      performedAt: new Date(),
      metadata
    });
    
    console.log('📝 addToHistory - Entrée ajoutée:', {
      action,
      description,
      historyLength: this.history.length
    });
  } catch (error) {
    console.error('❌ Erreur addToHistory:', error);
    // Ne pas faire échouer l'opération principale si l'historique échoue
  }
  return this;
};

// Méthode pour marquer le reçu comme émis
donationSchema.methods.issueReceipt = function(downloadUrl = null) {
  this.receipt.issued = true;
  this.receipt.issuedAt = new Date();
  if (downloadUrl) {
    this.receipt.downloadUrl = downloadUrl;
  }
  this.notifications.receiptSent = true;
  this.addToHistory('updated', 'Reçu émis');
  return this.save();
};

// Méthode statique pour obtenir les dons dus aujourd'hui
donationSchema.statics.getDueToday = function() {
  const today = moment().startOf('day').toDate();
  const tomorrow = moment().add(1, 'day').startOf('day').toDate();
  
  return this.find({
    type: 'recurring',
    'recurring.isActive': true,
    'recurring.nextPaymentDate': {
      $gte: today,
      $lt: tomorrow
    }
  }).populate('user');
};

// Méthode statique pour obtenir les statistiques de donation
donationSchema.statics.getStats = function(filters = {}) {
  const pipeline = [
    { $match: { status: 'completed', ...filters } },
    {
      $group: {
        _id: null,
        totalAmount: { $sum: '$amount' },
        totalCount: { $sum: 1 },
        averageAmount: { $avg: '$amount' },
        categoriesStats: {
          $push: {
            category: '$category',
            amount: '$amount'
          }
        }
      }
    }
  ];
  
  return this.aggregate(pipeline);
};

// Apply pagination plugin
donationSchema.plugin(mongoosePaginate);

module.exports = mongoose.model('Donation', donationSchema); 