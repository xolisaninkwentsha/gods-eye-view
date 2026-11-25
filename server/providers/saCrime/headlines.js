/**
 * The six headline crime codes of the SA crime layer, in chip order: the
 * 17 community-reported serious crimes, contact crime, property-related
 * crime, murder, sexual offences and TRIO crime. Pure, no imports, so the
 * server, the browser and the prepare step can all share it.
 */
export const HEADLINE_CODES = Object.freeze([
  'Full 17',
  'Cat 01',
  'Cat 03',
  '1',
  'A 01',
  'A 02',
]);
