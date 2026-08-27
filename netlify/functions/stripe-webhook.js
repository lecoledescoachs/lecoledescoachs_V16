// Fonction serverless Netlify : recoit les webhooks Stripe (Payment Links)
// et ajoute/met a jour la ligne du candidat correspondant dans un Google Sheet.
//
// Methode utilisee : cette fonction envoie les donnees a un petit script
// Google Apps Script (colle directement dans le Google Sheet cible), qui se
// charge lui-meme d'ecrire la ligne. Pas d'identifiants Google complexes a
// gerer cote Netlify (pas de service account, pas de cle JSON) : seule une
// URL de "Web App" Apps Script est necessaire, generee en 2 minutes.
//
// ======================================================================
// A FAIRE CÔTÉ GOOGLE SHEETS (une seule fois) :
// ======================================================================
// 1. Ouvrir le Google Sheet qui doit recevoir les candidats.
// 2. Menu Extensions -> Apps Script.
// 3. Remplacer tout le contenu par le code fourni dans le fichier
//    APPS_SCRIPT_A_COLLER.js (livre a cote de cette fonction).
// 4. En haut a droite : Deployer -> Nouveau deploiement.
//    - Type : Application Web
//    - Exécuter en tant que : Moi
//    - Qui a accès : Tout le monde
// 5. Copier l'URL "Web App" generee (se termine par /exec).
// 6. Sur Netlify (Site settings -> Environment variables), creer :
//    GOOGLE_SHEET_WEBHOOK_URL = cette URL
//
// ======================================================================
// A FAIRE CÔTÉ STRIPE (une seule fois) :
// ======================================================================
//   Dashboard -> Developers -> Webhooks -> Add endpoint
//   URL a ecouter : https://lecoledescoachs.fr/.netlify/functions/stripe-webhook
//   Evenement a cocher : checkout.session.completed
//   Copier le "Signing secret" (whsec_...) dans Netlify sous STRIPE_WEBHOOK_SECRET
//
// Securite : la signature du webhook Stripe est verifiee manuellement
// (HMAC SHA256), sans dependance npm, pour rester coherent avec les autres
// functions du site qui n'ont pas de package.json / etape de build.
//
// Comportement en cas d'erreur : Stripe reessaie automatiquement un webhook
// si la reponse n'est pas 2xx, donc toute erreur cote Google Sheet renvoie
// un code d'erreur explicite pour que Stripe relance plus tard plutot que
// de perdre silencieusement l'evenement.

const crypto = require("crypto");

function verifyStripeSignature(payload, sigHeader, secret) {
  if (!sigHeader) return false;
  const parts = Object.fromEntries(
    sigHeader.split(",").map((p) => {
      const [k, v] = p.split("=");
      return [k, v];
    })
  );
  const timestamp = parts.t;
  const signature = parts.v1;
  if (!timestamp || !signature) return false;

  const signedPayload = `${timestamp}.${payload}`;
  const expected = crypto.createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");

  try {
    return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"));
  } catch (e) {
    return false; // longueurs differentes, etc.
  }
}

exports.handler = async function (event, context) {
  const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
  const GOOGLE_SHEET_WEBHOOK_URL = process.env.GOOGLE_SHEET_WEBHOOK_URL;

  const textResponse = (statusCode, message) => ({
    statusCode,
    body: message,
  });

  if (event.httpMethod !== "POST") {
    return textResponse(405, "Method Not Allowed");
  }

  if (!STRIPE_WEBHOOK_SECRET || !GOOGLE_SHEET_WEBHOOK_URL) {
    console.error("[stripe-webhook] Variables d'environnement manquantes", {
      hasWebhookSecret: !!STRIPE_WEBHOOK_SECRET,
      hasSheetUrl: !!GOOGLE_SHEET_WEBHOOK_URL,
    });
    return textResponse(503, "not_configured");
  }

  const sigHeader = event.headers["stripe-signature"] || event.headers["Stripe-Signature"];
  const rawBody = event.body || "";

  if (!verifyStripeSignature(rawBody, sigHeader, STRIPE_WEBHOOK_SECRET)) {
    console.error("[stripe-webhook] Signature invalide");
    return textResponse(400, "invalid_signature");
  }

  let stripeEvent;
  try {
    stripeEvent = JSON.parse(rawBody);
  } catch (err) {
    console.error("[stripe-webhook] Corps JSON illisible", err.message);
    return textResponse(400, "invalid_json");
  }

  // On ne traite que l'evenement qui nous interesse ; tout le reste est
  // accepte (200) pour eviter des reessais inutiles cote Stripe.
  if (stripeEvent.type !== "checkout.session.completed") {
    return textResponse(200, "ignored_event_type");
  }

  const session = stripeEvent.data && stripeEvent.data.object;
  if (!session) {
    console.error("[stripe-webhook] Session absente de l'evenement");
    return textResponse(400, "missing_session");
  }

  const email = (session.customer_details && session.customer_details.email) || session.customer_email || "";
  const nom = (session.customer_details && session.customer_details.name) || "";
  const montant = typeof session.amount_total === "number" ? session.amount_total / 100 : null;
  const devise = session.currency ? session.currency.toUpperCase() : "";
  const sessionId = session.id || "";
  const statutPaiement = session.payment_status === "paid" ? "Payé" : session.payment_status || "Inconnu";

  // Ville du candidat : deux sources possibles selon la config du Payment Link.
  // 1. Adresse de facturation collectee automatiquement par Stripe (Payment Link -> Billing address collection).
  // 2. Champ personnalise "Ville" ajoute manuellement sur le Payment Link (Payment Link -> Custom fields),
  //    reconnu ici via son "key" (ex: "ville") ou son libelle affiche a l'acheteur.
  let ville = (session.customer_details && session.customer_details.address && session.customer_details.address.city) || "";
  if (!ville && Array.isArray(session.custom_fields)) {
    const champVille = session.custom_fields.find((f) => {
      const key = (f.key || "").toLowerCase();
      const label = (f.label && f.label.custom_text) ? f.label.custom_text.toLowerCase() : "";
      return key.includes("ville") || label.includes("ville");
    });
    if (champVille && champVille.text && champVille.text.value) {
      ville = champVille.text.value;
    }
  }

  if (!email) {
    console.error("[stripe-webhook] Aucun email dans la session Stripe, impossible de rattacher un candidat", sessionId);
    return textResponse(200, "no_email_skipped");
  }

  const payload = {
    email,
    nom,
    ville,
    montant,
    devise,
    sessionId,
    statutPaiement,
    datePaiement: new Date().toISOString(),
  };

  try {
    const sheetResp = await fetch(GOOGLE_SHEET_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Apps Script suit les redirections lors du premier appel apres deploiement ;
      // "redirect: follow" (comportement par defaut de fetch) gere ca correctement.
      body: JSON.stringify(payload),
    });

    if (!sheetResp.ok) {
      const bodyText = await sheetResp.text().catch(() => "");
      console.error("[stripe-webhook] Erreur ecriture Google Sheet", sheetResp.status, bodyText);
      return textResponse(502, "sheet_write_error");
    }

    const result = await sheetResp.json().catch(() => null);
    if (result && result.status !== "ok") {
      console.error("[stripe-webhook] Le script Google a renvoye une erreur", result);
      return textResponse(502, "sheet_script_error");
    }
  } catch (networkErr) {
    console.error("[stripe-webhook] Erreur reseau vers Google Sheet", networkErr.message);
    return textResponse(502, "network_error");
  }

  return textResponse(200, "ok");
};
