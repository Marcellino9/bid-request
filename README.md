# Technical Test — Bid Handler & Bid Shading

## Prérequis

- **Node.js** ≥ 18 (testé sur v22)
- **npm** ≥ 9

## Installation

```bash
npm install
```

## Lancer les tests

```bash
npm test
```

Tests en mode watch (relance à chaque modification) :

```bash
npx jest --watch
```

Tests avec couverture :

```bash
npx jest --coverage
```

## Compilation TypeScript

```bash
npx tsc --noEmit
```

> Les fichiers ne produisent pas de build exécutable autonome — les types `cache`, `downstream`, `PARTNER_ENDPOINT` et `FX` sont déclarés `declare const` et injectés à l'exécution par le runtime hôte.

---

## Structure du projet

```
.
├── bid-request.ts          # Exercice 2.1 — Handler OpenRTB 2.6
├── bid-shading-adaptif.ts  # Exercice 2.2 — Bid shading adaptatif
├── bid-request.test.ts     # Suite de tests Jest (exercice 2.1)
├── tsconfig.json           # TypeScript strict + ES2022
└── package.json
```

---

## Exercice 2.1 — `bid-request.ts`

Handler de bid request OpenRTB 2.6 avec arbitrage multi-partenaires.

| Fonction exportée | Rôle |
|---|---|
| `passesPreBid(req)` | Filtrage pré-bid : pays bloqués, device type, formats, positions, frequency cap |
| `getFloor(req)` | Floor de référence depuis Redis (clé `floor:<pubId>:<country>:<fmt>:<heure>`) |
| `getConsent(req)` | Lecture du GDPR flag (OpenRTB 2.6 + legacy 2.5) et du consentement TCF v2.2 |
| `buildOutgoing(req, consent)` | Clone la requête, retire les eids si non consentis, injecte le schain |
| `buildSchain(req)` | Append le node `jvnlab.com` à la chaîne schain existante (ou en crée une) |
| `callPartner(p, payload)` | Appel downstream avec timeout 40 ms, retourne `null` si no-bid |
| `withDeadline(promise, ms)` | Deadline globale : retourne `null` si la promesse dépasse `ms` millisecondes |
| `toEur(price, cur)` | Conversion devise → EUR via table `FX`, retourne `null` si devise inconnue |
| `handleBidRequest(req)` | Handler principal : orchestre l'ensemble, retourne `ArbitrageResult` |

**Constantes clés :**

| Constante | Valeur | Rôle |
|---|---|---|
| `GLOBAL_DEADLINE_MS` | 80 ms | Timeout global pour tous les partenaires |
| `PER_PARTNER_TIMEOUT_MS` | 40 ms | Timeout par appel partenaire |
| `DEFAULT_FLOOR` | 0.10 EUR | Floor par défaut si Redis ne répond pas |
| `PUBLISHER_CUR` | EUR | Devise de settlement vers le publisher |

---

## Exercice 2.2 — `bid-shading-adaptif.ts`

Algorithme de bid shading adaptatif pour enchères au premier prix.

### `BidShader`

```typescript
import { BidShader } from './bid-shading-adaptif';

const shader = new BidShader();

// Enregistrer un résultat d'enchère (uniquement sur les victoires)
shader.update('pub123|FR|300x250', clearPrice, won);

// Obtenir le coefficient de shading optimal [0.70 – 1.0]
const coef = shader.predict('pub123|FR|300x250', originalBid);
const shadedBid = coef * originalBid;
```

**Format de segment :** `<publisherId>|<countryCode>|<format>`
Exemple : `pub123|FR|300x250`

**Hiérarchie de fallback :**
```
pub123|FR|300x250  →  *|FR|300x250  →  *|*|300x250  →  *|*|*
```

**Algorithme :**
- Modèle log-normal du prix de clearing par segment (EMA, α = 0.05)
- Seuil d'activation : 30 observations minimum (`minSamples`)
- Optimisation discrète du surplus attendu `P(win|b) × (originalBid − b)` sur [0.70, 1.0]
- Pré-bid, si le segment (ou ses parents) n'a pas assez d'historique : `coef = 1.0` (pas de shading)
