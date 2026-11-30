const { validationResult } = require('express-validator');
const mongoose = require('mongoose');
const Ticket = require('../models/Ticket');
const User = require('../models/User');
const emailService = require('../services/emailService');

// Rôles qui traitent les tickets. Les agents de support en font partie : ils étaient
// autorisés à assigner / escalader mais ne voyaient que leurs propres tickets.
const TICKET_STAFF_ROLES = ['admin', 'moderator', 'support_agent'];
const isTicketStaff = (user) => TICKET_STAFF_ROLES.includes(user.role);

// Champs modifiables via PUT /api/tickets/:id (tout le reste — auteur, numéro, statut,
// assignation, historique — passe par les routes dédiées)
const OWNER_EDITABLE_FIELDS = ['description', 'tags'];
const STAFF_EDITABLE_FIELDS = ['subject', 'description', 'category', 'priority', 'tags'];

// Statuts qu'un simple utilisateur peut donner à son propre ticket
const OWNER_ALLOWED_STATUSES = ['open', 'waiting_admin', 'closed', 'cancelled'];

// Version d'un ticket renvoyée à un non-membre du support : sans les commentaires
// internes ni leur trace dans l'historique (qui en contient un extrait)
const toPublicTicket = (doc) => {
  const ticket = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  ticket.comments = (ticket.comments || []).filter(comment => !comment.isInternal);
  ticket.history = (ticket.history || [])
    .filter(entry => !entry.metadata?.isInternal)
    .map(({ metadata, ...entry }) => entry);
  return ticket;
};

// Helper: mappe une raison libre (FR/EN) vers une valeur enum autorisée
function mapCloseReasonToEnum(inputReason) {
  if (!inputReason || typeof inputReason !== 'string') return undefined;
  const normalized = inputReason
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // enlever accents
    .replace(/[’'`"\\]/g, '') // enlever apostrophes/quotes
    .replace(/\s+/g, ' ') // espaces
    .trim();

  // Résolu
  if ([
    'resolved', 'resolu', 'resolution', 'probleme resolu', 'issue resolue', 'clos resolu', 'solutionne', 'solutionnee'
  ].includes(normalized)) {
    return 'resolved';
  }

  // Doublon
  if ([
    'duplicate', 'duplique', 'doublon', 'ticket en double', 'duplicata'
  ].includes(normalized)) {
    return 'duplicate';
  }

  // Spam
  if ([ 'spam' ].includes(normalized)) {
    return 'spam';
  }

  // Hors sujet / non pertinent
  if ([
    'irrelevant', 'hors sujet', 'non pertinent', 'pas pertinent', 'inutile'
  ].includes(normalized)) {
    return 'irrelevant';
  }

  // A la demande de l'utilisateur
  if ([
    'user_request', 'ferme par l utilisateur', 'ferme par utilisateur', 'fermeture par utilisateur',
    'ferme par le client', 'par l utilisateur', 'demande utilisateur', 'fermeture demandee',
    'closed by user', 'close by user', 'user requested', 'client request'
  ].includes(normalized)) {
    return 'user_request';
  }

  // Par défaut, considérer comme demande utilisateur
  return 'user_request';
}

// @desc    Obtenir la liste des tickets
// @route   GET /api/tickets
// @access  Private
const getTickets = async (req, res) => {
  try {
    const { page = 1, limit = 10, status, category, assignedTo, priority } = req.query;
    const isAdmin = isTicketStaff(req.user);

    // Construction du filtre
    const filter = isAdmin ? {} : { user: req.user.id };
    
    if (status) filter.status = status;
    if (category) filter.category = category;
    if (priority) filter.priority = priority;
    if (assignedTo && isAdmin) filter.assignedTo = assignedTo;

    const options = {
      page: Math.max(parseInt(page, 10) || 1, 1),
      limit: Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50),
      sort: { createdAt: -1 },
      populate: [
        { path: 'user', select: 'firstName lastName email' },
        { path: 'assignedTo', select: 'firstName lastName email' },
        { path: 'resolvedBy', select: 'firstName lastName email' }
      ]
    };

    const tickets = await Ticket.paginate(filter, options);

    // Les commentaires internes sont réservés au staff
    const docs = isAdmin ? tickets.docs : tickets.docs.map(toPublicTicket);

    res.json({
      success: true,
      data: {
        tickets: docs,
        pagination: {
          current: tickets.page,
          total: tickets.totalPages,
          pages: tickets.totalPages,
          limit: tickets.limit,
          totalDocs: tickets.totalDocs
        },
        filters: filter
      }
    });
  } catch (error) {
    console.error('Erreur getTickets:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des tickets'
    });
  }
};

// @desc    Créer un nouveau ticket
// @route   POST /api/tickets
// @access  Private
const createTicket = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: 'Données invalides',
        details: errors.array()
      });
    }

    const { subject, description, category, priority = 'medium' } = req.body;

    // Créer le ticket
    const ticket = await Ticket.create({
      user: req.user.id,
      subject,
      description,
      category,
      priority,
      status: 'open',
      context: {
        userAgent: req.headers['user-agent'],
        ipAddress: req.ip || req.connection.remoteAddress
      }
    });

    // Vérification de sécurité: s'assurer que le ticketNumber est bien généré
    if (!ticket.ticketNumber) {
      console.warn('🚨 TicketNumber non généré par le middleware, génération manuelle...');
      const timestamp = Date.now().toString(36);
      const randomId = Math.random().toString(36).substr(2, 4);
      ticket.ticketNumber = `TIC-MANUAL-${timestamp}-${randomId}`;
      await ticket.save();
    }

    // Ajouter à l'historique
    ticket.addToHistory('created', 'Ticket créé', req.user.id);
    await ticket.save();

    // Charger le ticket complet pour la réponse
    const populatedTicket = await Ticket.findById(ticket._id)
      .populate('user', 'firstName lastName email');

    // Envoyer l'email de confirmation au créateur
    try {
      await emailService.sendTicketNotificationEmail(
        req.user.email,
        req.user.firstName,
        {
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          category: ticket.category,
          priority: ticket.priority,
          status: ticket.status
        },
        'created'
      );
    } catch (emailError) {
      console.error('Erreur envoi email création ticket:', emailError);
    }

    // Notifier les admins en parallèle (Promise.all évite les envois séquentiels)
    try {
      // (le filtre précédent portait sur un champ inexistant : aucun admin n'était prévenu)
      const admins = await User.find({ 
        role: { $in: TICKET_STAFF_ROLES },
        isActive: true,
        _id: { $ne: req.user._id }
      }).select('email firstName');

      await Promise.all(admins.map(admin =>
        emailService.sendTicketNotificationEmail(
          admin.email,
          admin.firstName,
          {
            ticketNumber: ticket.ticketNumber,
            subject: ticket.subject,
            category: ticket.category,
            priority: ticket.priority,
            status: ticket.status,
            createdBy: `${req.user.firstName} ${req.user.lastName}`
          },
          'created'
        ).catch(err => console.error(`Erreur email admin ${admin.email}:`, err))
      ));
    } catch (emailError) {
      console.error('Erreur notification admins:', emailError);
    }

    res.status(201).json({
      success: true,
      message: 'Ticket créé avec succès',
      data: {
        ticket: {
          id: populatedTicket._id,
          ticketNumber: populatedTicket.ticketNumber,
          subject: populatedTicket.subject,
          description: populatedTicket.description,
          category: populatedTicket.category,
          priority: populatedTicket.priority,
          status: populatedTicket.status,
          user: populatedTicket.user,
          createdAt: populatedTicket.createdAt
        }
      }
    });
  } catch (error) {
    console.error('Erreur createTicket:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la création du ticket'
    });
  }
};

// @desc    Obtenir les détails d'un ticket
// @route   GET /api/tickets/:id
// @access  Private
const getTicket = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id)
      .populate('user', 'firstName lastName email')
      .populate('assignedTo', 'firstName lastName email')
      .populate('resolvedBy', 'firstName lastName email')
      .populate('context.relatedDonation', 'amount currency category')
      .populate('context.relatedPayment', 'amount currency status provider')
      .populate('history.performedBy', 'firstName lastName email');

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier les permissions
    const isOwner = ticket.user._id.toString() === req.user.id;
    const isAdmin = isTicketStaff(req.user);
    const isAssigned = ticket.assignedTo && ticket.assignedTo._id.toString() === req.user.id;

    if (!isOwner && !isAdmin && !isAssigned) {
      return res.status(403).json({
        success: false,
        error: 'Accès non autorisé à ce ticket'
      });
    }

    // Calculer les métriques si première vue d'un admin
    if (isAdmin && !ticket.metrics.firstResponseTime) {
      ticket.calculateFirstResponseTime();
      await ticket.save();
    }

    // Les commentaires internes sont réservés au staff
    const payload = isAdmin ? ticket.toObject() : toPublicTicket(ticket);

    res.json({
      success: true,
      data: {
        ticket: payload
      }
    });
  } catch (error) {
    console.error('Erreur getTicket:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération du ticket'
    });
  }
};

// @desc    Modifier un ticket
// @route   PUT /api/tickets/:id
// @access  Private
const updateTicket = async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id);

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier les permissions
    const isOwner = ticket.user.toString() === req.user.id;
    const isAdmin = isTicketStaff(req.user);
    const isAssigned = ticket.assignedTo && ticket.assignedTo.toString() === req.user.id;

    if (!isOwner && !isAdmin && !isAssigned) {
      return res.status(403).json({
        success: false,
        error: 'Accès non autorisé à ce ticket'
      });
    }

    // Liste blanche selon le rôle : sans elle, le body pouvait réécrire n'importe quel
    // champ du ticket (auteur, statut, assignation, historique…).
    const allowedFields = (isAdmin || isAssigned) ? STAFF_EDITABLE_FIELDS : OWNER_EDITABLE_FIELDS;
    const filteredUpdates = {};
    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        filteredUpdates[field] = req.body[field];
      }
    });
    Object.keys(updates).forEach(key => delete updates[key]);
    Object.assign(updates, filteredUpdates);

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Aucun champ modifiable fourni'
      });
    }

    // Appliquer les mises à jour
    Object.keys(updates).forEach(key => {
      ticket[key] = updates[key];
    });

    // Ajouter à l'historique
    ticket.addToHistory('updated', 'Ticket mis à jour', req.user.id, updates);
    
    await ticket.save();

    res.json({
      success: true,
      message: 'Ticket modifié avec succès',
      data: {
        ticket: {
          id: ticket._id,
          ...updates,
          updatedAt: ticket.updatedAt
        }
      }
    });
  } catch (error) {
    console.error('Erreur updateTicket:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la modification du ticket'
    });
  }
};

// @desc    Assigner un ticket
// @route   POST /api/tickets/:id/assign
// @access  Private (Admin/Moderator)
const assignTicket = async (req, res) => {
  try {
    const { id } = req.params;
    const { assignedTo } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id);

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier que l'utilisateur assigné existe et fait partie du support
    const assignedUser = mongoose.Types.ObjectId.isValid(assignedTo) ? await User.findById(assignedTo) : null;
    if (!assignedUser) {
      return res.status(404).json({
        success: false,
        error: 'Utilisateur assigné non trouvé'
      });
    }
    if (!isTicketStaff(assignedUser) || !assignedUser.isActive) {
      return res.status(400).json({
        success: false,
        error: 'Un ticket ne peut être assigné qu\'à un membre actif du support'
      });
    }

    // Assigner le ticket
    await ticket.assign(assignedTo, req.user.id);

    // Envoyer notification à l'assigné
    try {
      await emailService.sendTicketNotificationEmail(
        assignedUser.email,
        assignedUser.firstName,
        {
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          category: ticket.category,
          priority: ticket.priority,
          status: ticket.status
        },
        'assigned'
      );
    } catch (emailError) {
      console.error('Erreur notification assignation:', emailError);
    }

    res.json({
      success: true,
      message: 'Ticket assigné avec succès',
      data: {
        ticketId: ticket._id,
        assignedTo,
        assignedBy: req.user.id,
        assignedAt: ticket.assignedAt
      }
    });
  } catch (error) {
    console.error('Erreur assignTicket:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de l\'assignation du ticket'
    });
  }
};

// @desc    Changer le statut d'un ticket
// @route   POST /api/tickets/:id/status
// @access  Private
const changeTicketStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, reason, resolution } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const validStatuses = ['open', 'in_progress', 'waiting_user', 'waiting_admin', 'resolved', 'closed', 'cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: 'Statut invalide'
      });
    }

    const ticket = await Ticket.findById(id).populate('user', 'firstName lastName email');

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier les permissions selon le statut
    const isOwner = ticket.user._id.toString() === req.user.id;
    const isAdmin = isTicketStaff(req.user);
    const isAssigned = ticket.assignedTo && ticket.assignedTo.toString() === req.user.id;

    // Seuls le créateur, l'assigné et le staff peuvent toucher au ticket
    // (auparavant, n'importe quel utilisateur connecté pouvait rouvrir ou annuler le ticket d'un autre)
    if (!isOwner && !isAdmin && !isAssigned) {
      return res.status(403).json({
        success: false,
        error: 'Accès non autorisé à ce ticket'
      });
    }

    if (!isAdmin && !isAssigned && !OWNER_ALLOWED_STATUSES.includes(status)) {
      return res.status(403).json({
        success: false,
        error: 'Ce changement de statut est réservé au support'
      });
    }

    // Logique de permissions pour changement de statut
    if (status === 'resolved' && !isAdmin && !isAssigned) {
      return res.status(403).json({
        success: false,
        error: 'Seuls les admins ou les assignés peuvent résoudre un ticket'
      });
    }

    if (status === 'closed' && !isAdmin && !isOwner) {
      return res.status(403).json({
        success: false,
        error: 'Seuls les admins ou le créateur peuvent fermer un ticket'
      });
    }

    // Ajouter la résolution si fournie
    if (resolution && status === 'resolved') {
      ticket.resolution = resolution;
    }

    // Changer le statut
    const mappedReason = status === 'closed' ? mapCloseReasonToEnum(reason) : reason;
    await ticket.changeStatus(status, req.user.id, mappedReason);

    // Notification in-app du changement de statut (sauf statuts internes à l'équipe)
    if (status !== 'waiting_admin') {
      const STATUS_LABELS = { open: 'ouvert', in_progress: 'en cours de traitement', waiting_user: 'en attente de votre réponse', resolved: 'résolu', closed: 'fermé' };
      await require('../services/notificationService').notifyUser(ticket.user?._id || ticket.user, {
        title: `Ticket ${ticket.ticketNumber || ''} ${STATUS_LABELS[status] || 'mis à jour'}`.replace(/\s+/g, ' ').trim(),
        message: `Votre demande « ${ticket.subject} » est maintenant ${STATUS_LABELS[status] || status}.`,
        type: 'ticket',
        data: { ticketId: String(ticket._id) }
      });
    }

    // Envoyer notification selon le nouveau statut
    try {
      let notificationType = 'updated';
      if (status === 'resolved') notificationType = 'resolved';
      
      await emailService.sendTicketNotificationEmail(
        ticket.user.email,
        ticket.user.firstName,
        {
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          category: ticket.category,
          priority: ticket.priority,
          status: ticket.status,
          resolution: ticket.resolution
        },
        notificationType
      );
    } catch (emailError) {
      console.error('Erreur notification changement statut:', emailError);
    }

    res.json({
      success: true,
      message: 'Statut du ticket modifié avec succès',
      data: {
        ticketId: ticket._id,
        oldStatus: ticket.history[ticket.history.length - 2]?.oldValue || 'open',
        newStatus: status,
        reason,
        resolution,
        updatedBy: req.user.id,
        updatedAt: ticket.updatedAt
      }
    });
  } catch (error) {
    console.error('Erreur changeTicketStatus:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors du changement de statut'
    });
  }
};

// @desc    Fermer un ticket
// @route   POST /api/tickets/:id/close
// @access  Private
const closeTicket = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason, resolution } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id).populate('user', 'firstName lastName email');

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier les permissions
    const isOwner = ticket.user._id.toString() === req.user.id;
    const isAdmin = isTicketStaff(req.user);

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        success: false,
        error: 'Seuls les admins ou le créateur peuvent fermer un ticket'
      });
    }

    // Fermer le ticket
    ticket.status = 'closed';
    ticket.closedAt = new Date();
    ticket.closedBy = req.user.id;
    ticket.closeReason = mapCloseReasonToEnum(reason) || 'user_request';
    if (resolution) ticket.resolution = resolution;

    // Calculer le temps de résolution
    ticket.calculateResolutionTime();
    
    // Ajouter à l'historique
    const mappedReason = reason ? mapCloseReasonToEnum(reason) : 'user_request';
    ticket.addToHistory('closed', `Ticket fermé: ${reason}`, req.user.id, { reason, resolution, mappedReason });
    
    await ticket.save();

    res.json({
      success: true,
      message: 'Ticket fermé avec succès',
      data: {
        ticketId: ticket._id,
        closedBy: req.user.id,
        closedAt: ticket.closedAt,
        reason,
        resolution
      }
    });
  } catch (error) {
    console.error('Erreur closeTicket:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la fermeture du ticket'
    });
  }
};

// @desc    Escalader un ticket
// @route   POST /api/tickets/:id/escalate
// @access  Private (Admin/Moderator)
const escalateTicket = async (req, res) => {
  try {
    const { id } = req.params;
    const { escalatedTo, reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id);

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier que l'utilisateur escaladé existe et a les bonnes permissions
    const escalatedUser = mongoose.Types.ObjectId.isValid(escalatedTo) ? await User.findById(escalatedTo) : null;
    if (!escalatedUser || !['admin', 'moderator'].includes(escalatedUser.role)) {
      return res.status(400).json({
        success: false,
        error: 'L\'utilisateur escaladé doit être un admin ou modérateur'
      });
    }

    // Escalader le ticket
    await ticket.escalate(escalatedTo, req.user.id, reason);

    // Envoyer notification
    try {
      await emailService.sendTicketNotificationEmail(
        escalatedUser.email,
        escalatedUser.firstName,
        {
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          category: ticket.category,
          priority: ticket.priority,
          status: ticket.status,
          escalationReason: reason
        },
        'escalated'
      );
    } catch (emailError) {
      console.error('Erreur notification escalade:', emailError);
    }

    res.json({
      success: true,
      message: 'Ticket escaladé avec succès',
      data: {
        ticketId: ticket._id,
        escalatedTo,
        escalatedBy: req.user.id,
        escalatedAt: ticket.escalation.escalatedAt,
        reason
      }
    });
  } catch (error) {
    console.error('Erreur escalateTicket:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de l\'escalade du ticket'
    });
  }
};

// @desc    Ajouter une évaluation
// @route   POST /api/tickets/:id/rating
// @access  Private (Owner only)
const addTicketRating = async (req, res) => {
  try {
    const { id } = req.params;
    const { score, comment } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    if (!score || score < 1 || score > 5) {
      return res.status(400).json({
        success: false,
        error: 'Le score doit être entre 1 et 5'
      });
    }

    const ticket = await Ticket.findById(id);

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier que c'est le propriétaire du ticket
    if (ticket.user.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: 'Seul le créateur du ticket peut l\'évaluer'
      });
    }

    // Vérifier que le ticket est résolu ou fermé
    if (!['resolved', 'closed'].includes(ticket.status)) {
      return res.status(400).json({
        success: false,
        error: 'Seuls les tickets résolus ou fermés peuvent être évalués'
      });
    }

    // Ajouter l'évaluation
    await ticket.addRating(score, comment);

    res.json({
      success: true,
      message: 'Évaluation ajoutée avec succès',
      data: {
        ticketId: ticket._id,
        rating: {
          score,
          comment,
          ratedBy: req.user.id,
          ratedAt: ticket.rating.ratedAt
        }
      }
    });
  } catch (error) {
    console.error('Erreur addTicketRating:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de l\'ajout de l\'évaluation'
    });
  }
};

// @desc    Obtenir les statistiques des tickets
// @route   GET /api/tickets/stats
// @access  Private (Tous les utilisateurs authentifiés)
const getTicketStats = async (req, res) => {
  try {
    // Vérifier les erreurs de validation
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: 'Données invalides',
        details: errors.array()
      });
    }

    const { period = 'month' } = req.query;
    const isAdmin = ['admin', 'moderator', 'support_agent'].includes(req.user.role);

    // Construire le filtre de date
    let dateFilter = {};
    const now = new Date();
    
    switch (period) {
      case 'week':
        dateFilter = { 
          createdAt: { 
            $gte: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7) 
          } 
        };
        break;
      case 'month':
        dateFilter = { 
          createdAt: { 
            $gte: new Date(now.getFullYear(), now.getMonth(), 1) 
          } 
        };
        break;
      case 'year':
        dateFilter = { 
          createdAt: { 
            $gte: new Date(now.getFullYear(), 0, 1) 
          } 
        };
        break;
    }

    // Filtrer selon le rôle de l'utilisateur
    const baseFilter = { ...dateFilter };
    if (!isAdmin) {
      // Utilisateur normal : seulement ses propres tickets.
      // aggregate() ne convertit pas les chaînes en ObjectId : passer l'ObjectId directement.
      baseFilter.user = req.user._id;
    }

    // Statistiques générales
    const [generalStats] = await Ticket.aggregate([
      { $match: baseFilter },
      {
        $group: {
          _id: null,
          totalTickets: { $sum: 1 },
          openTickets: {
            $sum: { $cond: [{ $in: ['$status', ['open', 'in_progress', 'waiting_user', 'waiting_admin']] }, 1, 0] }
          },
          resolvedTickets: {
            $sum: { $cond: [{ $eq: ['$status', 'resolved'] }, 1, 0] }
          },
          closedTickets: {
            $sum: { $cond: [{ $eq: ['$status', 'closed'] }, 1, 0] }
          },
          averageResolutionTime: { $avg: '$metrics.resolutionTime' },
          averageFirstResponseTime: { $avg: '$metrics.firstResponseTime' }
        }
      }
    ]);

    // Répartition par catégorie
    const categoryStats = await Ticket.aggregate([
      { $match: baseFilter },
      {
        $group: {
          _id: '$category',
          count: { $sum: 1 }
        }
      },
      { $sort: { count: -1 } }
    ]);

    // Répartition par priorité
    const priorityStats = await Ticket.aggregate([
      { $match: baseFilter },
      {
        $group: {
          _id: '$priority',
          count: { $sum: 1 }
        }
      }
    ]);

    // Tickets en retard (adaptés selon le rôle)
    let overdueTickets;
    if (isAdmin) {
      overdueTickets = await Ticket.getOverdueTickets();
    } else {
      // Pour les utilisateurs normaux, seulement leurs tickets en retard
      overdueTickets = await Ticket.find({
        user: req.user.id,
        status: { $in: ['open', 'in_progress'] }
      }).where('createdAt').lt(new Date(Date.now() - 24 * 60 * 60 * 1000)); // Plus de 24h
    }
    
    res.json({
      success: true,
      data: {
        stats: {
          totalTickets: generalStats?.totalTickets || 0,
          openTickets: generalStats?.openTickets || 0,
          resolvedTickets: generalStats?.resolvedTickets || 0,
          closedTickets: generalStats?.closedTickets || 0,
          averageResolutionTime: Math.round(generalStats?.averageResolutionTime || 0),
          averageFirstResponseTime: Math.round(generalStats?.averageFirstResponseTime || 0),
          categoryBreakdown: categoryStats,
          priorityBreakdown: priorityStats,
          overdueTickets: overdueTickets.length,
          isPersonalStats: !isAdmin // Indiquer si ce sont des stats personnelles
        }
      }
    });

  } catch (error) {
    console.error('Erreur getTicketStats:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des statistiques'
    });
  }
};

// @desc    Ajouter un commentaire à un ticket
// @route   POST /api/tickets/:id/comments
// @access  Private
const addTicketComment = async (req, res) => {
  try {
    const { id } = req.params;
    const { content, comment, isInternal = false } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id).populate('user', 'firstName lastName email');

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier les permissions
    const isOwner = ticket.user._id.toString() === req.user.id;
    const isAdmin = isTicketStaff(req.user);
    const isAssigned = ticket.assignedTo && ticket.assignedTo.toString() === req.user.id;

    if (!isOwner && !isAdmin && !isAssigned) {
      return res.status(403).json({
        success: false,
        error: 'Accès non autorisé à ce ticket'
      });
    }

    // Seuls les admins peuvent ajouter des commentaires internes
    if (isInternal && !isAdmin) {
      return res.status(403).json({
        success: false,
        error: 'Seuls les admins peuvent ajouter des commentaires internes'
      });
    }

    // Supporter content ou comment
    const text = (typeof comment === 'string' && comment) || (typeof content === 'string' && content) || '';
    const trimmed = text.trim();
    if (!trimmed) {
      return res.status(400).json({
        success: false,
        error: 'Le contenu du commentaire est requis'
      });
    }

    // Créer le commentaire
    const newComment = {
      content: trimmed,
      author: req.user.id,
      isInternal,
      createdAt: new Date()
    };

    // Ajouter le commentaire au ticket
    if (!ticket.comments) ticket.comments = [];
    ticket.comments.push(newComment);

    // Mettre à jour les métriques
    if (!isOwner) {
      if (typeof ticket.calculateFirstResponseTime === 'function') {
        ticket.calculateFirstResponseTime();
      }
      ticket.metrics = ticket.metrics || {};
      if (typeof ticket.metrics.responseCount !== 'number') {
        ticket.metrics.responseCount = 0;
      }
      ticket.metrics.responseCount += 1;
    }

    // Ajouter à l'historique
    const preview = trimmed.length > 100 ? trimmed.substring(0, 100) + '...' : trimmed;
    ticket.addToHistory(
      'comment_added',
      isInternal ? 'Commentaire interne ajouté' : 'Commentaire ajouté',
      req.user.id,
      { comment: preview, isInternal }
    );

    await ticket.save();

    // Notification in-app au donateur quand l'équipe lui répond
    if (!isInternal && !isOwner && ticket.user) {
      await require('../services/notificationService').notifyUser(ticket.user._id || ticket.user, {
        title: `Nouvelle réponse – ticket ${ticket.ticketNumber || ''}`.trim(),
        message: trimmed.length > 160 ? `${trimmed.slice(0, 157)}…` : trimmed,
        type: 'ticket',
        data: { ticketId: String(ticket._id) }
      });
    }

    // Envoyer notification si ce n'est pas un commentaire interne
    if (!isInternal) {
      try {
        const notifyUser = isOwner ? null : ticket.user;
        if (notifyUser) {
          await emailService.sendTicketNotificationEmail(
            notifyUser.email,
            notifyUser.firstName,
            {
              ticketNumber: ticket.ticketNumber,
              subject: ticket.subject,
              comment: trimmed,
              respondedBy: `${req.user.firstName} ${req.user.lastName}`
            },
            'comment_added'
          );
        }
      } catch (emailError) {
        console.error('Erreur notification commentaire:', emailError);
      }
    }

    res.json({
      success: true,
      message: 'Commentaire ajouté avec succès',
      data: {
        ticketId: ticket._id,
        comment: newComment
      }
    });
  } catch (error) {
    console.error('Erreur addTicketComment:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de l\'ajout du commentaire'
    });
  }
};

// @desc    Obtenir les commentaires d'un ticket
// @route   GET /api/tickets/:id/comments
// @access  Private
const getTicketComments = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id)
      .populate('comments.author', 'firstName lastName email role')
      .populate('user', 'firstName lastName email');

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier les permissions
    const isOwner = ticket.user._id.toString() === req.user.id;
    const isAdmin = isTicketStaff(req.user);
    const isAssigned = ticket.assignedTo && ticket.assignedTo.toString() === req.user.id;

    if (!isOwner && !isAdmin && !isAssigned) {
      return res.status(403).json({
        success: false,
        error: 'Accès non autorisé à ce ticket'
      });
    }

    // Filtrer les commentaires internes si l'utilisateur n'est pas admin
    let comments = ticket.comments || [];
    if (!isAdmin) {
      comments = comments.filter(comment => !comment.isInternal);
    }

    res.json({
      success: true,
      data: {
        ticketId: ticket._id,
        comments
      }
    });
  } catch (error) {
    console.error('Erreur getTicketComments:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des commentaires'
    });
  }
};

// @desc    Upload d'une pièce jointe
// @route   POST /api/tickets/:id/attachments
// @access  Private
const uploadTicketAttachment = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: 'ID de ticket invalide'
      });
    }

    const ticket = await Ticket.findById(id);

    if (!ticket) {
      return res.status(404).json({
        success: false,
        error: 'Ticket non trouvé'
      });
    }

    // Vérifier les permissions
    const isOwner = ticket.user.toString() === req.user.id;
    const isAdmin = isTicketStaff(req.user);
    const isAssigned = ticket.assignedTo && ticket.assignedTo.toString() === req.user.id;

    if (!isOwner && !isAdmin && !isAssigned) {
      return res.status(403).json({
        success: false,
        error: 'Accès non autorisé à ce ticket'
      });
    }

    // Le fichier est reçu par Multer (champ « attachment ») et stocké sur Cloudinary
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'Aucun fichier reçu (champ « attachment »)'
      });
    }

    // Sans Cloudinary configuré le fichier n'est stocké nulle part : ne pas enregistrer
    // une pièce jointe sans lien
    if (!req.file.path) {
      return res.status(503).json({
        success: false,
        error: 'Le stockage de fichiers n\'est pas configuré'
      });
    }

    if ((ticket.attachments || []).length >= 10) {
      return res.status(400).json({
        success: false,
        error: 'Nombre maximal de pièces jointes atteint (10)'
      });
    }

    const attachment = {
      filename: req.file.filename || req.file.originalname,
      originalName: req.file.originalname,
      url: req.file.path,
      size: req.file.size,
      mimeType: req.file.mimetype,
      uploadedBy: req.user.id,
      uploadedAt: new Date()
    };

    await ticket.addAttachment(attachment);

    res.json({
      success: true,
      message: 'Pièce jointe uploadée avec succès',
      data: {
        ticketId: ticket._id,
        attachment
      }
    });
  } catch (error) {
    console.error('Erreur uploadTicketAttachment:', error);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de l\'upload de la pièce jointe'
    });
  }
};

module.exports = {
  getTickets,
  createTicket,
  getTicket,
  updateTicket,
  assignTicket,
  changeTicketStatus,
  closeTicket,
  escalateTicket,
  addTicketRating,
  getTicketStats,
  addTicketComment,
  getTicketComments,
  uploadTicketAttachment
}; 