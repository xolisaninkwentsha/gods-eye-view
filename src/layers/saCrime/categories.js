/** The six headline crime categories of the SA crime layer, in chip order. */

import { t } from '../../i18n/index.js';

/**
 * Chip labels and titles are functions, so each t() call stays a literal the
 * catalog extractor can see (it reads `{ context: '…' }` only inline), and a chip label carries the 'crime category'
 * context: "Contact" or "Property" alone could mean something else elsewhere.
 */
export const HEADLINES = Object.freeze([
  {
    code: 'Full 17',
    label: () => t('Serious 17', { context: 'crime category' }),
    title: () => t('17 community-reported serious crimes'),
  },
  {
    code: 'Cat 01',
    label: () => t('Contact', { context: 'crime category' }),
    title: () => t('Contact crime'),
  },
  {
    code: 'Cat 03',
    label: () => t('Property', { context: 'crime category' }),
    title: () => t('Property-related crime'),
  },
  {
    code: '1',
    label: () => t('Murder', { context: 'crime category' }),
    title: () => t('Murder', { context: 'crime category' }),
  },
  {
    code: 'A 01',
    label: () => t('Sexual offences', { context: 'crime category' }),
    title: () => t('Sexual offences', { context: 'crime category' }),
  },
  {
    code: 'A 02',
    label: () => t('TRIO', { context: 'crime category' }),
    title: () => t('TRIO crime (carjacking, house and business robbery)'),
  },
]);

/** An individual offence has an all-digit code; every other code is an aggregate. */
export const isIndividual = (code) => /^\d+$/.test(code);
