/** The six headline crime categories of the SA crime layer, in chip order. */

import { msg } from '../../i18n/index.js';

/** Chip labels and titles are declared here and rendered with t(). */
export const HEADLINES = Object.freeze([
  {
    code: 'Full 17',
    label: msg('Serious 17'),
    title: msg('17 community-reported serious crimes'),
  },
  { code: 'Cat 01', label: msg('Contact'), title: msg('Contact crime') },
  {
    code: 'Cat 03',
    label: msg('Property'),
    title: msg('Property-related crime'),
  },
  { code: '1', label: msg('Murder'), title: msg('Murder') },
  {
    code: 'A 01',
    label: msg('Sexual offences'),
    title: msg('Sexual offences'),
  },
  {
    code: 'A 02',
    label: msg('TRIO'),
    title: msg('TRIO crime (carjacking, house and business robbery)'),
  },
]);

/** An individual offence has an all-digit code; every other code is an aggregate. */
export const isIndividual = (code) => /^\d+$/.test(code);
