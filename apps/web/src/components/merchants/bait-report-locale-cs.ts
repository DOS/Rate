/**
 * Lean static copy of `locales/cs.json#baitReport` so Turbopack emits a ~2 KB
 * lazy chunk instead of bundling the full 200+ KB `cs.json` when the bait
 * price report modal is opened on `/merchants/[id]` (DOS/Rate#3741).
 *
 * Parity with `apps/web/locales/cs.json` is enforced by
 * `apps/web/src/components/merchants/__tests__/merchant-cwv-payload.test.ts`.
 */
export const baitReport = {
  baitReportButton: 'Nahlásit lákavou cenu / nedostupnost',
  baitReportCompactButton: 'Nahlásit cenu',
  baitReportModalTitle: 'Nahlásit lákavou SEO cenu / falešnou dostupnost',
  baitReportSelectReason: 'Co se stalo při kontaktu s obchodem?',
  baitReportReasonOos: 'Na webu skladem, ale při dotazu obchod hlásí vyprodáno',
  baitReportReasonHigherPrice:
    'Na webu nízká cena, ale při dotazu obchod uvedl vyšší cenu',
  baitReportReasonSwitchModel:
    'Lákavá cena populárního modelu a snaha prodat jiný / použitý kus',
  baitReportQuotedPriceLabel:
    'Skutečná cena uvedená obchodem (VND, volitelné):',
  baitReportQuotedPricePlaceholder: 'např. 18500000',
  baitReportNoteLabel:
    'Krátká poznámka pro moderaci (volitelné, nezobrazuje se veřejně):',
  baitReportNotePlaceholder:
    'např. Při dotazu na 256GB variantu obchod uvedl vyprodáno...',
  baitReportAntiAbuseHint:
    'Ochrana proti zneužití: vyžaduje ověřený účet starý alespoň 7 dní; 1 hlas na kupujícího a obchod; veřejné varování se zobrazí až po nahlášení od alespoň 3 nezávislých kupujících za 90 dní.',
  baitReportAlreadyActive:
    'Pro tuto položku už máte aktivní hlášení. Níže můžete důvod upravit nebo hlášení stáhnout.',
  baitReportSubmit: 'Odeslat hlášení',
  baitReportSubmitting: 'Odesílání...',
  baitReportRetractButton: 'Stáhnout hlášení',
  baitReportClose: 'Zavřít',
  baitReportSubmittedSuccess:
    'Vaše hlášení bylo zaznamenáno. Veřejné varování se zobrazí při hlášení od alespoň 3 nezávislých kupujících během 90 dní.',
  baitReportRetractedSuccess: 'Vaše hlášení bylo staženo.',
  baitReportAuthRequired:
    'Pro odeslání hlášení se prosím přihlaste ke svému účtu Rate.vn.',
  baitReportSignInCta: 'Přihlásit se',
  baitReportEligibilityError:
    'Účet musí mít ověřený e-mail nebo telefon a být starý alespoň 7 dní.',
  baitReportDismissedError:
    'Toto hlášení již bylo vyřešeno moderací a nelze jej upravit.',
  baitReportRateLimitError:
    'Dosáhli jste limitu 10 hlášení za 24 hodin. Zkuste to prosím později.',
  baitReportGenericError:
    'Hlášení se nyní nepodařilo odeslat. Zkuste to prosím znovu.',
} as const;
