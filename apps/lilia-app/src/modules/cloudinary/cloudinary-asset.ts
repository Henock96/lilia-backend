/**
 * Identité d'une image Cloudinary de Lilia, dérivée **par le serveur**.
 *
 * Audit admin du 29/11/2026 (ADM-01) : les galeries (vitrine, produit, menu)
 * acceptaient un `publicId` libre, puis le passaient à
 * `cloudinary.uploader.destroy` à la suppression de la photo — avec la clé
 * d'administration de la plateforme. Le `public_id` d'une image se lisant dans
 * son URL publique, un vendeur créait une photo sur sa propre boutique avec le
 * `publicId` d'un concurrent, la supprimait, et l'image du concurrent
 * disparaissait. Même chose pour les bannières et les photos de réclamation.
 *
 * Le `publicId` n'est donc plus jamais lu dans la requête : il se déduit de
 * l'URL, et seulement si celle-ci désigne un fichier du cloud de Lilia, sous
 * le dossier `lilia-food/` où `POST /upload/image` range tout. Une URL hors de
 * ce périmètre (image collée par un administrateur, hébergée ailleurs) n'a pas
 * de `publicId` : la supprimer ne détruit rien chez Cloudinary.
 *
 * Fonction pure, sans SDK : elle se teste sans réseau.
 */

/** Racine des dossiers d'upload (`cloudinary.service.ts`, `folder`). */
export const LILIA_ASSET_ROOT = 'lilia-food';

const CLOUDINARY_HOST = 'res.cloudinary.com';

/**
 * `https://res.cloudinary.com/<cloud>/image/upload/[transfos/][v123/]lilia-food/<dossier>/<id>.<ext>`
 * → `lilia-food/<dossier>/<id>`, ou `null` si l'URL n'est pas une image de
 * Lilia sur ce cloud.
 */
export function publicIdFromUrl(
  url: string | null | undefined,
  cloudName: string | null | undefined,
): string | null {
  if (!url || !cloudName) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== CLOUDINARY_HOST) {
    return null;
  }

  let parts: string[];
  try {
    parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  if (parts[0] !== cloudName || parts[1] !== 'image' || parts[2] !== 'upload') {
    return null;
  }

  // Les transformations et la version précèdent le dossier racine : on ne
  // cherche pas à les interpréter, on repart du premier `lilia-food`.
  const rest = parts.slice(3);
  const start = rest.indexOf(LILIA_ASSET_ROOT);
  // Au moins `lilia-food/<dossier>/<fichier>`.
  if (start < 0 || rest.length - start < 3) return null;

  const segments = rest.slice(start);
  const file = segments[segments.length - 1].replace(/\.[A-Za-z0-9]+$/, '');
  if (!file || segments.some((s) => s === '..' || s === '.')) return null;

  return [...segments.slice(0, -1), file].join('/');
}
