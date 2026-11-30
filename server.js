// Sentry doit être initialisé avant tout autre module
require('./instrument');
const Sentry = require('@sentry/node');
const monitoring = require('./utils/monitoring');
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

// Import des routes
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const donationRoutes = require('./routes/donations');
const paymentRoutes = require('./routes/payments');
const ticketRoutes = require('./routes/tickets');
const webhookRoutes = require('./routes/webhooks');
const ministryRoutes = require('./routes/ministries');
const documentsRoutes = require('./routes/documents');
const notificationsRoutes = require('./routes/notifications');
const linksRoutes = require('./routes/links');
const campaignRoutes = require('./routes/campaigns');
const partnershipRoutes = require('./routes/partnership');

// Import des middlewares
const errorHandler = require('./middleware/errorHandler');
const logger = require('./middleware/logger');

// Import des services
const websocketService = require('./services/websocketService');
const cronJobsService = require('./services/cronJobs');

const app = express();

// Trust proxy — nécessaire derrière Render/Vercel/Nginx qui ajoutent
// l'en-tête X-Forwarded-For. Sans ça, express-rate-limit lève ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
// et ne peut pas identifier correctement les clients par IP.
// '1' = faire confiance au premier proxy (Render place un seul proxy devant l'app).
app.set('trust proxy', 1);

// Configuration CORS
const allowedOrigins = require('./utils/webOrigins').allowedWebOrigins();

const corsOptions = {
  origin: (origin, callback) => {
    // Autorise les appels serveur-à-serveur et outils sans Origin
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin non autorisée par CORS'));
  },
  credentials: true,
  optionsSuccessStatus: 200
};

// Middlewares globaux
app.use(helmet());
app.use(cors(corsOptions));
app.use(logger);

// Rate limiting
const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // 15 minutes
  // 300 par défaut : une assemblée entière peut partager la même IP (Wi-Fi de l'église)
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 300,
  standardHeaders: true,
  legacyHeaders: false,
  // Les webhooks viennent des serveurs des fournisseurs de paiement (une seule IP,
  // notifications répétées) : les limiter ferait perdre des confirmations de paiement.
  skip: (req) => req.path.startsWith('/webhooks/'),
  message: {
    success: false,
    error: 'Trop de requêtes, veuillez réessayer plus tard.'
  }
});

// Rate limiting strict pour les routes d'authentification
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: parseInt(process.env.AUTH_RATE_LIMIT_MAX) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  // Seules les tentatives échouées comptent : une assemblée entière partage souvent la
  // même IP, et 20 connexions réussies en 15 minutes ne sont pas une attaque.
  skipSuccessfulRequests: true,
  // Ne limiter que les routes sensibles (connexion, inscription, codes, réinitialisation).
  // /me, /refresh et /logout sont appelées à chaque ouverture de l'application : les
  // compter bloquait les utilisateurs légitimes avec « Trop de tentatives de connexion ».
  skip: (req) => ['/me', '/refresh', '/logout'].includes(req.path),
  message: {
    success: false,
    error: 'Trop de tentatives de connexion, veuillez réessayer dans 15 minutes.'
  }
});

app.use('/api/', limiter);

// Parsing des données
app.use(express.json({
  limit: '10mb',
  // Conserver le body brut des webhooks : la vérification de signature (Stripe,
  // FusionPay, GeniusPay) se fait sur les octets reçus, pas sur le JSON re-sérialisé.
  verify: (req, res, buf) => {
    if (req.originalUrl.startsWith('/api/webhooks/')) {
      req.rawBody = buf;
    }
  }
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Routes principales
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/donations', donationRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/ministries', ministryRoutes);
app.use('/api/documents', documentsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/links', linksRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/partnership', partnershipRoutes);
app.use('/api/badges', require('./routes/badges'));

// Route de santé
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    environment: process.env.NODE_ENV
  });
});

// Documentation Swagger (en développement)
/*if (process.env.NODE_ENV === 'development') {
  const swaggerUi = require('swagger-ui-express');
  const swaggerDocument = require('./swagger.json');
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
}*/

// Gestion des erreurs 404
app.use('*', (req, res) => {
  res.status(404).json({
    success: false,
    error: 'Route non trouvée'
  });
});

// Alertes Sentry pour les erreurs serveur (5xx), avant notre gestionnaire d'erreurs
if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app, {
    shouldHandleError(err) {
      if (err.name === 'ValidationError' || err.name === 'CastError' || err.code === 11000) return false;
      const status = err.statusCode || err.status;
      return !status || status >= 500;
    }
  });
}

// Middleware de gestion d'erreurs
app.use(errorHandler);

// Connexion à MongoDB
const connectDB = async () => {
  try {
    const missingEnv = ['MONGODB_URI', 'JWT_SECRET', 'JWT_REFRESH_SECRET'].filter(name => !process.env[name]);
    if (missingEnv.length > 0) {
      throw new Error(`Variables d'environnement manquantes: ${missingEnv.join(', ')}`);
    }

    const conn = await mongoose.connect(process.env.MONGODB_URI, {
      // Options supprimées car dépréciées dans les versions récentes du driver MongoDB
    });
    console.log(`MongoDB connecté: ${conn.connection.host}`);
  } catch (error) {
    console.error('Erreur de connexion MongoDB:', error);
    process.exit(1);
  }
};

// Démarrage du serveur
const PORT = process.env.PORT || 5000;

const startServer = async () => {
  await connectDB();
  
  const server = app.listen(PORT, () => {
    // Version déployée (Render fournit RENDER_GIT_COMMIT) : permet de vérifier dans les logs quel code tourne
    console.log(`🏷️ Version déployée : ${process.env.RENDER_GIT_COMMIT || 'inconnue'} | Node ${process.version}`);
    console.log(`🚀 Serveur démarré sur le port ${PORT}`);
    console.log(`🏥 Health check: http://localhost:${PORT}/health`);
  });

  // Initialiser le service WebSocket
  try {
    websocketService.initialize(server);
    websocketService.startHeartbeat();
    console.log('✅ Service WebSocket initialisé');
  } catch (error) {
    console.error('❌ Erreur initialisation WebSocket:', error);
  }

  // Initialiser les tâches cron
  try {
    cronJobsService.initialize();
    console.log('✅ Tâches cron initialisées');
  } catch (error) {
    console.error('❌ Erreur initialisation tâches cron:', error);
  }

  // Gestion gracieuse de l'arrêt
  const gracefulShutdown = (signal) => {
    console.log(`${signal} reçu. Arrêt gracieux du serveur...`);
    
    // Arrêter les tâches cron
    cronJobsService.stopAll();
    
    // Fermer les connexions WebSocket
    websocketService.closeAll();
    
    server.close(async () => {
      await mongoose.connection.close();
      console.log('Connexion MongoDB fermée.');
      process.exit(0);
    });

    // Si des connexions restent ouvertes, ne pas bloquer l'arrêt indéfiniment
    setTimeout(() => {
      console.error('Arrêt forcé après 10s.');
      process.exit(1);
    }, 10000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
};

if (require.main === module) {
  // Capturer les erreurs non gérées pour éviter un crash silencieux
  process.on('unhandledRejection', (reason, promise) => {
    console.error('⚠️ Unhandled Promise Rejection:', reason);
    // Ne pas crasher le process — laisser le serveur continuer
  });

  process.on('uncaughtException', (err) => {
    console.error('💥 Uncaught Exception:', err);
    // Crasher proprement — une exception non capturée laisse le process dans un état instable.
    // On laisse d'abord à Sentry le temps d'envoyer l'alerte.
    monitoring.captureException(err, { tags: { kind: 'uncaughtException' } });
    monitoring.flush().finally(() => process.exit(1));
  });

  startServer();
}

module.exports = app; 