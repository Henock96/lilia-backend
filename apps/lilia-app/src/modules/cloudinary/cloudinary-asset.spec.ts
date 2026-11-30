import { publicIdFromUrl } from './cloudinary-asset';

/**
 * ADM-01 (audit admin du 29/11/2026) — le `publicId` détruit à la suppression
 * d'une photo se déduit de son URL, et seulement d'une URL du cloud de Lilia.
 */
const CLOUD = 'dun9ev7pw';
const base = `https://res.cloudinary.com/${CLOUD}/image/upload`;

describe('publicIdFromUrl', () => {
  it.each([
    [
      `${base}/v1764412345/lilia-food/products/abc123.jpg`,
      'lilia-food/products/abc123',
    ],
    [
      `${base}/lilia-food/restaurants/logo_x.png`,
      'lilia-food/restaurants/logo_x',
    ],
    // Transformations avant la version : ignorées.
    [
      `${base}/c_fill,w_400/v17/lilia-food/menus/m1.webp`,
      'lilia-food/menus/m1',
    ],
    [`${base}/f_auto,q_auto/lilia-food/claims/p9.jpeg`, 'lilia-food/claims/p9'],
  ])('%s → %s', (url, expected) => {
    expect(publicIdFromUrl(url, CLOUD)).toBe(expected);
  });

  it.each([
    [
      'un autre cloud',
      `https://res.cloudinary.com/autre/image/upload/v1/lilia-food/products/a.jpg`,
    ],
    [
      'un autre hôte',
      `https://evil.example/${CLOUD}/image/upload/lilia-food/products/a.jpg`,
    ],
    [
      'du http',
      `http://res.cloudinary.com/${CLOUD}/image/upload/lilia-food/products/a.jpg`,
    ],
    ['hors du dossier Lilia', `${base}/v1/autre-dossier/products/a.jpg`],
    ['le dossier racine seul', `${base}/v1/lilia-food/a.jpg`],
    [
      'une vidéo',
      `https://res.cloudinary.com/${CLOUD}/video/upload/lilia-food/products/a.mp4`,
    ],
    ['une remontée de dossier', `${base}/lilia-food/products/%2E%2E/a.jpg`],
    ['une URL illisible', 'pas une url'],
  ])('refuse %s', (_label, url) => {
    expect(publicIdFromUrl(url, CLOUD)).toBeNull();
  });

  it('refuse tout sans nom de cloud configuré', () => {
    expect(
      publicIdFromUrl(`${base}/lilia-food/products/a.jpg`, undefined),
    ).toBeNull();
  });

  it('refuse une URL absente', () => {
    expect(publicIdFromUrl(null, CLOUD)).toBeNull();
    expect(publicIdFromUrl('', CLOUD)).toBeNull();
  });
});
