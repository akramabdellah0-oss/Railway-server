// server.js - Fichier API complet pour Railway

// ===============================================
// 1. IMPORTS ET INITIALISATION
// ===============================================
const express = require('express');
const cors = require('cors');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { Pool } = require('pg'); 
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
// REMARQUE : require('dotenv').config() EST SUPPRIMÉ
// Railway injecte les variables directement dans process.env

const app = express();
const PORT = process.env.PORT || 3000;

// Configuration de la Base de Données PostgreSQL
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // Nécessaire pour les connexions sécurisées (SSL) sur Railway
    ssl: { rejectUnauthorized: false } 
});

// Middleware de Rate Limiting (100 requêtes par IP toutes les 15 minutes)
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, 
    max: 100,
    message: 'Too many requests from this IP, please try again later.',
    standardHeaders: true,
    legacyHeaders: false,
});

// Middleware de Sécurité et Performance
app.use(helmet());
app.use(compression());
app.use(limiter);

// Configuration CORS (autorise l'extension Chrome et l'URL de votre API)
app.use(cors({
    origin: function (origin, callback) {
        // Domaine public de votre API Railway pour les redirections Stripe (CLIENT_DOMAIN)
        const clientDomain = process.env.CLIENT_DOMAIN; 
        // L'ID de votre extension Chrome (CHROME_EXTENSION_ID)
        const extensionId = process.env.CHROME_EXTENSION_ID; 

        const allowedOrigins = [
            clientDomain, 
            'chrome-extension://' + extensionId // L'extension est autorisée
        ];
        
        // Permet les requêtes sans 'origin' (ex: Service Worker) et les origines de confiance
        if (!origin || allowedOrigins.includes(origin) || origin.startsWith('chrome-extension://')) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    }
}));


// ===============================================
// 2. FONCTIONS UTILITAIRES DE BASE DE DONNÉES
// ===============================================

/**
 * Insère ou met à jour la licence d'un utilisateur dans la DB.
 */
const createOrUpdateLicense = async (licenseData) => {
    const { googleUserId, stripeCustomerId, stripeSubscriptionId, planName, status, currentPeriodEnd } = licenseData;
    
    // Convertir l'horodatage Stripe (secondes) en Date SQL
    const endDate = currentPeriodEnd ? new Date(currentPeriodEnd * 1000) : null; 

    // SQL : ON CONFLICT met à jour si l'utilisateur existe déjà
    const query = `
        INSERT INTO licenses (google_user_id, stripe_customer_id, stripe_subscription_id, plan_name, status, current_period_end)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (google_user_id) DO UPDATE
        SET 
            stripe_customer_id = EXCLUDED.stripe_customer_id,
            stripe_subscription_id = EXCLUDED.stripe_subscription_id,
            plan_name = EXCLUDED.plan_name,
            status = EXCLUDED.status,
            current_period_end = EXCLUDED.current_period_end
        RETURNING *;
    `;
    
    const values = [googleUserId, stripeCustomerId, stripeSubscriptionId, planName, status, endDate];
    
    try {
        const res = await pool.query(query, values);
        console.log("DB Operation Successful:", res.rows[0]);
        return res.rows[0];
    } catch (error) {
        console.error("DB Error in createOrUpdateLicense:", error.message);
        throw error;
    }
};

/**
 * Fonction pour trouver le Price ID Stripe
 * REMPLACER price_VOTRE_ID_... par vos ID réels depuis Stripe
 */
function getPriceId(plan) {
    switch (plan) {
        case 'Plus':
            return process.env.STRIPE_PRICE_PLUS_ID || 'price_VOTRE_ID_PLUS'; 
        case 'Pro':
            return process.env.STRIPE_PRICE_PRO_ID || 'price_VOTRE_ID_PRO'; 
        default:
            return null;
    }
}


// ===============================================
// 3. ROUTES API
// ===============================================

// Middleware pour analyser les corps JSON entrants (sauf pour le webhook)
app.use(express.json()); 


// ROUTE 1 : Création de Session de Paiement (/api/create-checkout)
app.post('/api/create-checkout', async (req, res) => {
    const { plan, googleUserId } = req.body; 

    if (!plan || !googleUserId) {
        return res.status(400).json({ error: "Missing plan or user ID" });
    }

    const priceId = getPriceId(plan);
    if (!priceId) {
        return res.status(400).json({ error: "Invalid plan specified" });
    }

    const domain = process.env.CLIENT_DOMAIN;
    const successUrl = `${domain}/payment-success.html?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${domain}/payment-cancel.html`;

    try {
        const session = await stripe.checkout.sessions.create({
            mode: 'subscription',
            line_items: [{ price: priceId, quantity: 1 }],
            
            // Stocke l'ID utilisateur Google
            client_reference_id: googleUserId, 
            
            success_url: successUrl,
            cancel_url: cancelUrl,
            
            payment_method_types: ['card', 'paypal'], 
        });

        res.status(200).json({ checkoutUrl: session.url });

    } catch (error) {
        console.error("Stripe Checkout Error:", error);
        res.status(500).json({ error: "Failed to create checkout session" });
    }
});


// ROUTE 2 : Webhook Stripe (/api/stripe-webhook)
// Le middleware express.json() ne doit PAS être utilisé ici.
app.post('/api/stripe-webhook', express.raw({type: 'application/json'}), async (req, res) => {
    const sig = req.headers['stripe-signature'];
    let event;

    // 1. Validation du Webhook (Sécurité)
    try {
        event = stripe.webhooks.constructEvent(
            req.body, sig, process.env.STRIPE_WEBHOOK_SECRET
        );
    } catch (err) {
        console.error(`❌ Webhook signature verification failed: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // 2. Traitement de l'événement
    const data = event.data.object;
    let subscription, googleUserId;

    switch (event.type) {
        
        case 'checkout.session.completed':
            // Récupère l'ID utilisateur Google
            googleUserId = data.client_reference_id; 
            
            // Si la session est en mode 'subscription', récupère l'abonnement
            if (data.subscription) {
                 subscription = await stripe.subscriptions.retrieve(data.subscription);
            }
            
            if (googleUserId && subscription) {
                 await createOrUpdateLicense({
                    googleUserId: googleUserId,
                    stripeCustomerId: subscription.customer,
                    stripeSubscriptionId: subscription.id,
                    planName: subscription.items.data[0].plan.metadata.planName || 'Pro', 
                    status: subscription.status, 
                    currentPeriodEnd: subscription.current_period_end
                });
            }
            break;
            
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted':
            subscription = data;
            
            // Récupérer le googleUserId via le stripeCustomerId
            try {
                const dbRes = await pool.query(
                    'SELECT google_user_id FROM licenses WHERE stripe_customer_id = $1',
                    [subscription.customer]
                );
                googleUserId = dbRes.rows[0]?.google_user_id;

                if (googleUserId) {
                    await createOrUpdateLicense({
                        googleUserId: googleUserId,
                        stripeCustomerId: subscription.customer,
                        stripeSubscriptionId: subscription.id,
                        planName: subscription.items.data[0].plan.metadata.planName || 'Pro',
                        status: subscription.status, 
                        currentPeriodEnd: subscription.current_period_end
                    });
                } 
            } catch (dbError) {
                console.error("DB Lookup Error:", dbError);
            }
            break;

        default:
            console.log(`[Webhook] Unhandled event type ${event.type}`);
    }

    res.json({ received: true });
});


// ROUTE 3 : Vérification de Licence (/api/check-license)
app.post('/api/check-license', async (req, res) => {
    const { googleUserId } = req.body;

    if (!googleUserId) {
        return res.status(400).json({ error: "Missing googleUserId" });
    }

    try {
        const result = await pool.query(
            'SELECT plan_name, status, current_period_end FROM licenses WHERE google_user_id = $1',
            [googleUserId]
        );

        if (result.rows.length === 0) {
            return res.status(200).json({ 
                plan: 'Free', 
                status: 'free',
                expiresAt: null 
            });
        }

        const license = result.rows[0];
        
        let currentStatus = license.status;
        let expiresAt = license.current_period_end ? license.current_period_end.toISOString() : null;
        
        // Logique d'expiration côté serveur
        if (['active', 'trialing'].includes(currentStatus) && expiresAt && new Date(expiresAt) < new Date()) {
            currentStatus = 'expired';
            // Vous pouvez optionnellement mettre à jour la DB ici.
        }
        
        res.status(200).json({
            plan: license.plan_name,
            status: currentStatus, 
            expiresAt: expiresAt
        });

    } catch (error) {
        console.error("Database check-license error:", error);
        res.status(500).json({ 
            plan: 'Free', 
            status: 'error', 
            error: "Failed to check license, defaulting to Free." 
        });
    }
});


// ===============================================
// 4. GESTION DES ERREURS ET DÉMARRAGE
// ===============================================

// Gestionnaire d'erreurs générique
app.use((error, req, res, next) => {
    console.error(error.stack);
    res.status(500).json({ error: 'Something went wrong!' });
});

// Gestionnaire 404 pour les endpoints non trouvés
app.use('*', (req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
});

// Démarrage du serveur
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});