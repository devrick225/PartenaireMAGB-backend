const { FusionPay } = require('fusionpay');
const websocketService = require('./websocketService');
const monitoring = require('../utils/monitoring');
const { completePayment, failPayment } = require('./paymentCompletionService');

class MoneyFusionService {
  constructor() {
    this.apiUrl = process.env.MONEYFUSION_API_URL || 'https://pay.moneyfusion.net/PartenaireMAGB/549726019fa8e8e6/pay/';
    this.webhookCheckUrl = 'https://pay.moneyfusion.net/paiementNotif';
    this.retryAttempts = 3;
    this.retryDelay = 5000; // 5 secondes
  }

  /**
   * Générer l'URL de callback mobile pour MoneyFusion
   */
  generateMobileCallbackUrl(transactionId, donationId, status = 'completed') {
    return `partenaireMagb://payment/return?transactionId=${transactionId}&donationId=${donationId}&status=${status}`;
  }

  /**
   * Générer l'URL de callback web (fallback)
   */
  generateWebCallbackUrl(transactionId, donationId, status = 'completed') {
    const baseUrl = process.env.BACKEND_URL || process.env.FRONTEND_URL || 'https://partenairemagb.com';
    return `${baseUrl}/api/payments/callback?transactionId=${transactionId}&donationId=${donationId}&status=${status}&provider=moneyfusion`;
  }

  /**
   * Enrichir l'URL de paiement avec les informations du don
   */
  enrichPaymentUrl(baseUrl, donationData) {
    try {
      const { donationId, amount, currency, description, customerInfo } = donationData;
      
      // Vérifier si l'URL contient déjà des paramètres
      const hasParams = baseUrl.includes('?');
      const separator = hasParams ? '&' : '?';
      
      // Construire les paramètres enrichis
      const enrichedParams = [
        `donationId=${donationId}`,
        `amount=${amount}`,
        `currency=${currency}`,
        `description=${encodeURIComponent(description)}`,
        `customerName=${encodeURIComponent(customerInfo.name)}`,
        `customerEmail=${encodeURIComponent(customerInfo.email)}`,
        `platform=partenaire-magb`,
        `timestamp=${Date.now()}`
      ];
      
      const enrichedUrl = `${baseUrl}${separator}${enrichedParams.join('&')}`;
      
      return enrichedUrl;
    } catch (error) {
      console.error('❌ Erreur lors de l\'enrichissement de l\'URL:', error);
      return baseUrl; // Retourner l'URL originale en cas d'erreur
    }
  }

  /**
   * Initialiser un paiement MoneyFusion
   */
  async initializePayment({
    amount,
    currency,
    customerInfo,
    donationId,
    callbackUrl,
    description = 'DON PARTENAIRE MAGB'
  }) {
    try {
      const payment = new FusionPay(this.apiUrl);

      // Résoudre l'URL publique du backend
      // Priorité: BACKEND_URL (prod) > VERCEL_URL (auto Vercel) > FRONTEND_URL > fallback
      const rawBackendUrl = process.env.BACKEND_URL 
        || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null)
        || process.env.FRONTEND_URL;

      // S'assurer que l'URL est bien HTTPS (requis par MoneyFusion)
      const publicBackendUrl = rawBackendUrl
        ? rawBackendUrl.replace(/^http:\/\/localhost(:\d+)?/, '').replace(/^http:\/\//, 'https://')
        : null;

      if (!publicBackendUrl || publicBackendUrl.includes('localhost')) {
        console.error('❌ BACKEND_URL non configuré ou pointe vers localhost. MoneyFusion ne peut pas accéder à cette URL.');
        console.error('   Configurez BACKEND_URL avec votre URL de production (ex: https://votre-api.vercel.app)');
        throw new Error('BACKEND_URL doit être une URL HTTPS publique pour MoneyFusion');
      }

      // return_url: MoneyFusion redirige l'utilisateur ici après le paiement.
      // On utilise une route backend intermédiaire qui redirige ensuite vers
      // le deep link de l'app mobile (partenaireMagb:// ou exp:// en dev).
      // Le deep link est passé en paramètre pour supporter Expo Go.
      // callbackUrl contient le deep link fourni par le mobile.
      const deepLinkParam = callbackUrl && callbackUrl.includes('://') 
        ? `&deepLink=${encodeURIComponent(callbackUrl)}`
        : '';
      const backendReturnUrl = `${publicBackendUrl}/api/payments/mobile-callback?donationId=${donationId}&provider=moneyfusion${deepLinkParam}`;
      const webhookUrl = `${publicBackendUrl}/api/webhooks/moneyfusion`;

      const cleanClientName = customerInfo.name.trim().replace(/\s+/g, ' ');
      
      payment
        .totalPrice(parseFloat(amount))
        .addArticle(description, parseFloat(amount))
        .clientName(cleanClientName)
        .clientNumber(customerInfo.phone)
        .addInfo({
          donation_id: donationId,
          customer_email: customerInfo.email,
          currency: currency,
          platform: 'partenaire-magb',
          type: 'donation'
        })
        .returnUrl(backendReturnUrl)
        .webhookUrl(webhookUrl);

      // Effectuer le paiement
      const response = await payment.makePayment();

      if (response.statut) {
        // Vérifier si l'URL contient le nom et essayer de le corriger
        let paymentUrl = response.url;
        
        // Remplacer le nom du client par "DON PARTENAIRE MAGB" dans l'URL
        if (paymentUrl) {
          // Pattern pour trouver le nom dans l'URL (après le montant et avant les paramètres)
          const urlPattern = /\/payment\/[^\/]+\/\d+\/([^?]+)/;
          const match = paymentUrl.match(urlPattern);
          
          if (match) {
            const currentName = match[1];
            // Remplacer le nom par "DON PARTENAIRE MAGB"
            paymentUrl = paymentUrl.replace(currentName, 'DON PARTENAIRE MAGB');
          }
        }
        
        // Enrichir l'URL avec toutes les informations du don
        if (paymentUrl) {
          const donationData = {
            donationId,
            amount,
            currency,
            description,
            customerInfo
          };
          
          paymentUrl = this.enrichPaymentUrl(paymentUrl, donationData);
        }
        
        // Vérifier aussi s'il y a d'autres noms fixes dans l'URL
        if (paymentUrl && !paymentUrl.includes(customerInfo.name.trim()) && !paymentUrl.includes(cleanClientName)) {
          console.log('⚠️ WARNING - URL ne contient pas le nom du client actuel');
          console.log('🔍 URL actuelle:', paymentUrl);
        }

        return {
          success: true,
          transactionId: response.token,
          paymentUrl: paymentUrl,
          token: response.token,
          message: response.message || 'Paiement initialisé avec succès'
        };
      } else {
        console.log('response', response);
        throw new Error(response.message || 'Erreur lors de l\'initialisation du paiement');
      }
    } catch (error) {
      console.log('error', error);
      console.error('Erreur MoneyFusion initializePayment:', error.message);
      throw new Error(`Erreur MoneyFusion: ${error.message}`);
    }
  }

  /**
   * Interroger MoneyFusion sur le statut d'un paiement.
   * La bibliothèque fusionpay (0.0.7) appelle https://www.pay.moneyfusion.net/... : ce domaine
   * « www. » ne répond plus (toutes les vérifications échouaient en « fetch failed »).
   * On appelle directement l'adresse sans « www. », qui fonctionne.
   */
  async fetchPaymentStatus(token) {
    // Adresse sans « www. » d'abord (celle qui répond), puis l'ancienne en secours.
    const bases = [this.webhookCheckUrl, 'https://www.pay.moneyfusion.net/paiementNotif'];
    const failures = [];
    for (const base of bases) {
      const url = `${base}/${encodeURIComponent(token)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok && res.status !== 201) {
          throw new Error(`HTTP ${res.status}`);
        }
        return await res.json();
      } catch (error) {
        // « fetch failed » masque la vraie raison : on la remonte (DNS, refus, certificat, délai…)
        const cause = error.cause ? `${error.cause.code || ''} ${error.cause.message || ''}`.trim() : '';
        failures.push(`${new URL(base).host} → ${error.name === 'AbortError' ? 'délai dépassé (15s)' : error.message}${cause ? ` [${cause}]` : ''}`);
      } finally {
        clearTimeout(timer);
      }
    }
    const message = `MoneyFusion injoignable : ${failures.join(' | ')}`;
    console.error(`❌ ${message}`);
    // Toutes les occurrences sont regroupées dans une seule alerte Sentry
    monitoring.captureMessage('MoneyFusion injoignable', {
      level: 'error',
      fingerprint: ['moneyfusion-unreachable'],
      extra: { token, failures }
    });
    throw new Error(message);
  }

  /**
   * Vérifier le statut d'un paiement avec retry automatique et mise à jour des statuts
   */
  async verifyPayment(token, paymentRecord = null) {
    let lastError = null;
    
    for (let attempt = 1; attempt <= this.retryAttempts; attempt++) {
      try {
        console.log(`🔍 MoneyFusion - Tentative de vérification ${attempt}/${this.retryAttempts} pour token: ${token}`);
        
        const response = await this.fetchPaymentStatus(token);

        if (response.statut && response.data) {
          const paymentData = response.data;
          const isSuccess = paymentData.statut === 'paid';
          const newStatus = this.mapStatus(paymentData.statut);

          // Mettre à jour les statuts si un enregistrement de paiement est fourni
          if (paymentRecord) {
            const previousStatus = paymentRecord.status;
            await this.updatePaymentAndDonationStatus(paymentRecord, paymentData, response);

            // Notifier via WebSocket si le statut a changé
            if (previousStatus !== paymentRecord.status) {
              try {
                websocketService.notifyPaymentStatusUpdate(paymentRecord, previousStatus, paymentRecord.status);
              } catch (wsError) {
                console.warn('⚠️ Erreur notification WebSocket:', wsError.message);
              }
            }
          }

          const result = {
            success: isSuccess,
            status: newStatus,
            transactionId: token,
            reference: paymentData.numeroTransaction,
            amount: paymentData.Montant,
            fees: paymentData.frais || 0,
            customerInfo: {
              name: paymentData.nomclient,
              phone: paymentData.numeroSend
            },
            completedAt: paymentData.createdAt,
            paymentMethod: paymentData.moyen || 'unknown',
            customData: paymentData.personal_Info || [],
            message: response.message || (isSuccess ? 'Paiement vérifié avec succès' : 'Paiement non confirmé'),
            metadata: {
              provider: 'moneyfusion',
              verificationAttempt: attempt,
              originalResponse: response
            }
          };

          console.log(`✅ MoneyFusion - Vérification réussie: ${newStatus} (tentative ${attempt})`);
          return result;
        } else {
          lastError = new Error(response.message || 'Réponse invalide de MoneyFusion');
          console.warn(`⚠️ MoneyFusion - Tentative ${attempt} échouée:`, lastError.message);
        }
      } catch (error) {
        lastError = error;
        console.error(`❌ MoneyFusion - Erreur tentative ${attempt}:`, error.message);
        
        // Attendre avant le retry (sauf dernière tentative)
        if (attempt < this.retryAttempts) {
          console.log(`⏳ Attente ${this.retryDelay}ms avant retry...`);
          await new Promise(resolve => setTimeout(resolve, this.retryDelay));
        }
      }
    }

    // Toutes les tentatives ont échoué
    console.error(`❌ MoneyFusion - Échec définitif après ${this.retryAttempts} tentatives pour token: ${token}`);
    
    // Impossible de joindre MoneyFusion : on ne sait pas si le paiement a abouti.
    // Le statut reste « pending » (verificationError) pour ne pas marquer en échec
    // un paiement qui a peut-être été encaissé.
    return {
      success: false,
      status: 'pending',
      verificationError: true,
      message: `Échec de vérification après ${this.retryAttempts} tentatives: ${lastError?.message || 'Erreur inconnue'}`,
      metadata: {
        provider: 'moneyfusion',
        totalAttempts: this.retryAttempts,
        lastError: lastError?.message
      }
    };
  }

  /**
   * Interroger MoneyFusion pour savoir si un paiement est réellement payé.
   * Utilisé pour valider un webhook « completed » avant de l'appliquer.
   */
  async confirmPaid(token, attempts = 2) {
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await this.fetchPaymentStatus(token);

        if (response?.statut && response.data) {
          return {
            confirmed: response.data.statut === 'paid',
            statut: response.data.statut,
            data: response.data
          };
        }
        lastError = new Error(response?.message || 'Réponse invalide de MoneyFusion');
      } catch (error) {
        lastError = error;
      }

      if (attempt < attempts) {
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }

    return { confirmed: false, error: lastError?.message || 'Vérification impossible' };
  }

  /**
   * Mettre à jour le statut du paiement et de la donation selon la réponse MoneyFusion.
   * La finalisation est déléguée à paymentCompletionService (idempotent) : appeler
   * cette méthode plusieurs fois pour un même paiement ne recompte pas le don.
   */
  async updatePaymentAndDonationStatus(paymentRecord, moneyFusionData, originalResponse = {}) {
    try {
      const oldPaymentStatus = paymentRecord.status;
      const statut = moneyFusionData.statut;

      if (statut === 'paid') {
        const result = await completePayment(paymentRecord, {
          transactionId: paymentRecord.moneyfusion?.token,
          source: 'verify_moneyfusion',
          providerData: {
            moneyfusion: {
              status: 'paid',
              completedAt: new Date(),
              transactionReference: moneyFusionData.numeroTransaction,
              paymentMethod: moneyFusionData.moyen,
              apiResponse: moneyFusionData
            }
          }
        });

        if (!result.alreadyCompleted) {
          console.log(`💰 Statut paiement mis à jour: ${oldPaymentStatus} -> completed (MoneyFusion: paid)`);
        }
      } else if (statut === 'failure' || statut === 'failed' || statut === 'no paid') {
        const result = await failPayment(
          paymentRecord,
          originalResponse.message || 'Paiement échoué',
          { code: 'PAYMENT_FAILED', source: 'verify_moneyfusion' }
        );

        if (result.changed) {
          console.log(`❌ Statut paiement mis à jour: ${oldPaymentStatus} -> failed (MoneyFusion: ${statut})`);
        }
      } else if (statut === 'pending' && paymentRecord.status === 'pending') {
        // Paiement encore en attente côté MoneyFusion : on trace seulement la dernière
        // vérification, sans toucher au statut du paiement ni à celui du don.
        paymentRecord.set('moneyfusion.status', 'pending');
        await paymentRecord.save();
      }
    } catch (error) {
      console.error('❌ Erreur mise à jour statuts MoneyFusion:', error);
      throw error;
    }
  }

  /**
   * Mapper les statuts MoneyFusion vers nos statuts internes
   * Selon la doc: paid, pending, failure, no paid
   */
  mapStatus(moneyFusionStatus) {
    const statusMap = {
      'paid': 'completed',
      'pending': 'pending',
      'failure': 'failed',   // Statut officiel doc MoneyFusion
      'failed': 'failed',    // Alias de sécurité
      'no paid': 'failed',
      'cancelled': 'cancelled'
    };

    return statusMap[moneyFusionStatus] || 'pending';
  }

  /**
   * Traiter les notifications webhook MoneyFusion
   * 
   * Selon la doc, la structure reçue est:
   * { event, personal_Info, tokenPay, numeroSend, nomclient, numeroTransaction, Montant, frais, return_url, webhook_url, createdAt }
   * 
   * IMPORTANT: MoneyFusion peut envoyer plusieurs notifications pour une même transaction:
   * - Répétition de payin.session.pending pendant le traitement
   * - payin.session.completed après confirmation
   * - payin.session.cancelled en cas d'échec
   */
  async processWebhook(webhookData, signature = null, timestamp = null) {
    try {
      console.log('🔔 MoneyFusion - Traitement webhook:', webhookData);

      if (!webhookData || typeof webhookData !== 'object') {
        throw new Error('Données webhook invalides');
      }

      // Structure exacte selon la doc MoneyFusion
      const { 
        event,            // payin.session.pending | payin.session.completed | payin.session.cancelled
        tokenPay,         // Token unique de la transaction
        statut,           // Présent dans certaines réponses (paid, pending, failure, no paid)
        numeroTransaction, 
        Montant, 
        frais,
        nomclient,
        numeroSend,
        personal_Info,
        moyen,
        createdAt 
      } = webhookData;

      if (!tokenPay) {
        throw new Error('tokenPay manquant dans le webhook MoneyFusion');
      }

      // Déterminer le type d'événement et le statut mappé
      // Priorité au champ 'event' (source de vérité selon la doc)
      const eventType = event 
        ? this.mapEventToType(event)
        : this.getWebhookEventType(statut);

      // Dériver le statut depuis l'event si 'statut' absent
      let resolvedStatut = statut;
      if (!resolvedStatut && event) {
        if (event === 'payin.session.completed') resolvedStatut = 'paid';
        else if (event === 'payin.session.cancelled') resolvedStatut = 'failure';
        else if (event === 'payin.session.pending') resolvedStatut = 'pending';
      }
      
      const mappedStatus = this.mapStatus(resolvedStatut || 'pending');

      console.log(`📨 MoneyFusion - Webhook event: ${event || 'N/A'}, statut: ${resolvedStatut} -> ${mappedStatus}, token: ${tokenPay}`);

      const result = {
        type: eventType,
        transactionId: tokenPay,
        status: mappedStatus,
        data: {
          reference: numeroTransaction,
          amount: parseFloat(Montant) || 0,
          fees: parseFloat(frais) || 0,
          customerName: nomclient,
          customerPhone: numeroSend,
          paymentMethod: moyen,
          customData: personal_Info || [],
          completedAt: createdAt,
          originalStatus: resolvedStatut,
          originalEvent: event,
          provider: 'moneyfusion',
          webhookTimestamp: new Date().toISOString()
        }
      };

      try {
        websocketService.notifyWebhookReceived(tokenPay, 'moneyfusion', mappedStatus, webhookData);
      } catch (wsError) {
        console.warn('⚠️ Erreur notification WebSocket webhook:', wsError.message);
      }

      return result;
    } catch (error) {
      console.error('❌ Erreur traitement webhook MoneyFusion:', error);
      throw error;
    }
  }

  /**
   * Mapper les événements webhook MoneyFusion vers nos types internes
   * Selon la doc: payin.session.pending, payin.session.completed, payin.session.cancelled
   */
  mapEventToType(event) {
    const eventMap = {
      'payin.session.pending': 'payment_pending',
      'payin.session.completed': 'payment_completed',
      'payin.session.cancelled': 'payment_failed'
    };
    
    return eventMap[event] || 'payment_updated';
  }

  /**
   * Déterminer le type d'événement webhook selon le statut (fallback)
   */
  getWebhookEventType(statut) {
    switch (statut) {
      case 'paid':
        return 'payment_completed';
      case 'failed':
      case 'no paid':
        return 'payment_failed';
      case 'pending':
        return 'payment_pending';
      case 'cancelled':
        return 'payment_cancelled';
      default:
        return 'payment_updated';
    }
  }

  /**
   * Calculer les frais MoneyFusion (estimation)
   */
  calculateFees(amount, currency = 'XOF') {
    // Frais estimés MoneyFusion (à ajuster selon la documentation officielle)
    const feePercentage = 2.5; // 2.5%
    const fixedFee = currency === 'XOF' ? 125 : 0.4;

    const percentageFee = (amount * feePercentage) / 100;
    const totalFee = percentageFee + fixedFee;

    return {
      percentageFee: Math.round(percentageFee),
      fixedFee: Math.round(fixedFee),
      totalFee: Math.round(totalFee),
      feePercentage,
      netAmount: Math.round(amount - totalFee)
    };
  }

  /**
   * Valider la configuration du service
   */
  validateConfiguration() {
    if (!this.apiUrl) {
      throw new Error('MONEYFUSION_API_URL manquant dans la configuration');
    }

    return {
      valid: true,
      apiUrl: this.apiUrl,
      webhookCheckUrl: this.webhookCheckUrl
    };
  }

  /**
   * Rattrapage automatique des paiements MoneyFusion (appelé par la tâche cron).
   *
   * 1. Paiements « en attente » : on interroge MoneyFusion et on applique le statut réel
   *    (payé → complété, échoué → échoué). Un webhook manqué ne bloque donc plus personne.
   * 2. Paiements encore en attente chez MoneyFusion au-delà du délai d'expiration
   *    (PAYMENT_EXPIRY_MINUTES, 60 min par défaut) : passés en « expiré », le donateur
   *    peut relancer un paiement.
   * 3. Paiements expirés depuis moins de 24 h : revérifiés, au cas où le donateur aurait
   *    finalisé le paiement en retard (ils repassent alors en « complété »).
   *
   * Si MoneyFusion est injoignable, rien n'est expiré : on ne clôt jamais un paiement
   * dont on ignore s'il a été encaissé.
   *
   * @param {object|number} options  { minAgeMinutes, lookbackHours } — un nombre est
   *   interprété comme un âge minimal en heures (ancienne signature).
   */
  async checkPendingPayments(options = {}) {
    const Payment = require('../models/Payment');
    const opts = typeof options === 'number' ? { minAgeMinutes: options * 60 } : options;
    const minAgeMinutes = opts.minAgeMinutes ?? 5;
    const lookbackHours = opts.lookbackHours ?? 24;
    const now = Date.now();
    const expiryMs = this.getExpiryMinutes() * 60 * 1000;
    const results = { checked: 0, completed: 0, failed: 0, expired: 0, recovered: 0, errors: 0, skipped: false };

    const pendingPayments = await Payment.find({
      provider: 'moneyfusion',
      status: { $in: ['pending', 'processing'] },
      createdAt: { $lt: new Date(now - minAgeMinutes * 60 * 1000) }
    }).sort({ createdAt: -1 }).limit(200);

    const recentlyExpired = await Payment.find({
      provider: 'moneyfusion',
      status: 'expired',
      'moneyfusion.token': { $exists: true, $ne: null },
      updatedAt: { $gt: new Date(now - lookbackHours * 60 * 60 * 1000) }
    }).sort({ updatedAt: -1 }).limit(100);

    console.log(`🔍 MoneyFusion - Rattrapage : ${pendingPayments.length} en attente, ${recentlyExpired.length} expiré(s) récents`);

    // Coupe-circuit : si MoneyFusion ne répond pas plusieurs fois de suite, on arrête
    // le passage plutôt que d'enchaîner des délais d'attente.
    let consecutiveFailures = 0;
    const MAX_CONSECUTIVE_FAILURES = 3;

    const fetchStatus = async (token) => {
      try {
        const response = await this.fetchPaymentStatus(token);
        if (!response?.statut || !response.data) throw new Error(response?.message || 'Réponse invalide de MoneyFusion');
        consecutiveFailures = 0;
        return response;
      } catch (error) {
        consecutiveFailures++;
        results.errors++;
        console.warn(`⚠️ MoneyFusion injoignable pour ${token}: ${error.message}`);
        return null;
      }
    };

    for (const payment of pendingPayments) {
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) { results.skipped = true; break; }
      results.checked++;

      try {
        const token = payment.moneyfusion?.token || payment.transaction?.externalId;
        const expiresAt = payment.transaction?.expiresAt?.getTime() ?? (payment.createdAt.getTime() + expiryMs);
        const isOverdue = now > expiresAt;

        if (!token) {
          // Initialisation jamais aboutie : rien à vérifier chez MoneyFusion
          if (isOverdue) {
            const { changed } = await failPayment(payment, 'Paiement expiré (initialisation non aboutie)', {
              status: 'expired', code: 'PAYMENT_EXPIRED', source: 'cron_moneyfusion'
            });
            if (changed) results.expired++;
          }
          continue;
        }

        const response = await fetchStatus(token);
        if (!response) continue; // statut inconnu : on ne touche à rien

        const previousStatus = payment.status;
        await this.updatePaymentAndDonationStatus(payment, response.data, response);

        if (payment.status === 'completed') {
          results.completed++;
          console.log(`✅ [Rattrapage] Paiement ${payment._id} complété (token ${token})`);
        } else if (payment.status === 'failed') {
          results.failed++;
        } else if (isOverdue) {
          const { changed } = await failPayment(payment, 'Paiement expiré : non finalisé dans le délai imparti', {
            status: 'expired', code: 'PAYMENT_EXPIRED', source: 'cron_moneyfusion'
          });
          if (changed) {
            results.expired++;
            console.log(`⌛ [Rattrapage] Paiement ${payment._id} expiré`);
          }
        }

        if (previousStatus !== payment.status) {
          try {
            websocketService.notifyPaymentStatusUpdate(payment, previousStatus, payment.status);
          } catch (wsError) {
            console.warn('⚠️ Erreur notification WebSocket:', wsError.message);
          }
        }
      } catch (error) {
        results.errors++;
        console.error(`❌ [Rattrapage] Erreur paiement ${payment._id}:`, error.message);
      }
    }

    // Paiements expirés mais finalisés en retard par le donateur
    for (const payment of recentlyExpired) {
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) { results.skipped = true; break; }
      try {
        const response = await fetchStatus(payment.moneyfusion.token);
        if (response?.data?.statut !== 'paid') continue;

        await this.updatePaymentAndDonationStatus(payment, response.data, response);
        if (payment.status === 'completed') {
          results.recovered++;
          console.log(`💰 [Rattrapage] Paiement expiré ${payment._id} finalement payé → complété`);
        }
      } catch (error) {
        results.errors++;
        console.error(`❌ [Rattrapage] Erreur paiement expiré ${payment._id}:`, error.message);
      }
    }

    if (results.skipped) {
      console.error('❌ [Rattrapage] MoneyFusion injoignable à plusieurs reprises, passage interrompu');
    }
    console.log('🔍 MoneyFusion - Rattrapage terminé:', results);
    return results;
  }

  /** Délai (minutes) au-delà duquel un paiement non finalisé est considéré expiré */
  getExpiryMinutes() {
    const value = parseInt(process.env.PAYMENT_EXPIRY_MINUTES, 10);
    return Number.isFinite(value) && value > 0 ? value : 60;
  }

  /**
   * Traiter un callback de paiement MoneyFusion et rediriger vers l'app mobile
   * Selon la doc, MoneyFusion redirige vers return_url après le paiement
   */
  async processCallback(callbackData) {
    try {
      const { token, statut, donation_id, transaction_id, numeroTransaction, Montant } = callbackData;
      
      console.log('📱 Callback MoneyFusion reçu:', { token, statut, donation_id, transaction_id });
      
      // Mapper le statut MoneyFusion (paid, pending, failure, no paid)
      let status = 'pending';
      if (statut === 'paid') {
        status = 'completed';
      } else if (statut === 'failure' || statut === 'no paid' || statut === 'cancelled' || statut === 'failed') {
        status = 'failed';
      } else if (statut === 'pending') {
        status = 'pending';
      }
      
      const transactionId = transaction_id || token || numeroTransaction || `MF_${Date.now()}`;
      const donationId = donation_id || 'UNKNOWN';
      
      const mobileCallbackUrl = this.generateMobileCallbackUrl(transactionId, donationId, status);
      
      console.log('🔗 Redirection MoneyFusion vers:', mobileCallbackUrl);
      
      try {
        const Payment = require('../models/Payment');
        const payment = await Payment.findOne({ 
          'moneyfusion.token': token,
          provider: 'moneyfusion'
        });
        
        if (payment) {
          payment.addToHistory(
            'callback_received',
            `Callback MoneyFusion reçu: ${statut}`,
            null,
            { callbackData, mobileRedirectUrl: mobileCallbackUrl, status }
          );
          await payment.save();
        }
      } catch (auditError) {
        console.warn('⚠️ Erreur audit callback:', auditError.message);
      }
      
      return {
        success: true,
        redirectUrl: mobileCallbackUrl,
        status,
        transactionId,
        donationId,
        originalStatus: statut,
        amount: Montant
      };
      
    } catch (error) {
      console.error('Erreur processCallback MoneyFusion:', error);
      const fallbackUrl = this.generateMobileCallbackUrl('ERROR', 'UNKNOWN', 'failed');
      return {
        success: false,
        redirectUrl: fallbackUrl,
        error: error.message
      };
    }
  }

  /**
   * Tester la connexion (simple validation)
   */
  async testConnection() {
    try {
      // Test basique - MoneyFusion n'a pas d'endpoint de health check
      const testPayment = new FusionPay(this.apiUrl);
      
      return {
        success: true,
        message: 'Configuration MoneyFusion valide',
        timestamp: new Date().toISOString(),
        apiUrl: this.apiUrl
      };
    } catch (error) {
      return {
        success: false,
        message: error.message,
        timestamp: new Date().toISOString()
      };
    }
  }
}

module.exports = new MoneyFusionService(); 