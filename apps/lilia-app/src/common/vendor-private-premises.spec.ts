import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import {
  maskPrivatePremises,
  PUBLIC_VENDOR_PROFILE_SELECT,
} from './vendor-visibility';

/**
 * WSEC-04 (audit du 28/11/2026) — une cuisine maison est le domicile d'un
 * particulier. Décision : en public, le quartier seul, sans téléphone.
 */
describe('maskPrivatePremises', () => {
  const homeCook = {
    id: 'v-1',
    vendorType: 'HOME_COOK',
    nom: 'Chez Mama',
    adresse: '12 rue des Manguiers',
    phone: '060000000',
    latitude: -4.27,
    longitude: 15.28,
    deliveryInstructions: 'Portail bleu, 2e étage',
    quartier: { nom: 'Poto-Poto', ville: 'Brazzaville' },
  };

  it('remplace le domicile par le quartier et retire téléphone, GPS et consignes', () => {
    expect(maskPrivatePremises(homeCook)).toMatchObject({
      nom: 'Chez Mama',
      adresse: 'Poto-Poto, Brazzaville',
      phone: null,
      latitude: null,
      longitude: null,
      deliveryInstructions: null,
    });
  });

  it("garde une adresse de type chaîne sans quartier : l'app Flutter la lit en `as String`", () => {
    const masked = maskPrivatePremises({ ...homeCook, quartier: null });
    expect(masked.adresse).toBe('Brazzaville');
  });

  it('ne touche pas un restaurant : son adresse est une devanture', () => {
    const restaurant = { ...homeCook, vendorType: 'RESTAURANT' };
    expect(maskPrivatePremises(restaurant)).toBe(restaurant);
  });

  it('le profil publié ne porte pas de numéro de licence', () => {
    expect(
      PUBLIC_VENDOR_PROFILE_SELECT.vendorProfile.select,
    ).not.toHaveProperty('licenseNumber');
  });
});

/**
 * Une lecture publique ajoutée demain avec `PUBLIC_VENDOR_SELECT` sans le
 * masquage rouvrirait la fuite sans qu'une ligne existante ne change. Ce test
 * lit les sources : tout fichier qui étale la projection publique doit aussi
 * appeler `maskPrivatePremises`.
 */
describe('lectures publiques de vendeurs', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
    });
  }

  const modules = join(__dirname, '..', 'modules');
  const publicReads = sources(modules).filter((path) =>
    readFileSync(path, 'utf8').includes('...PUBLIC_VENDOR_SELECT'),
  );

  it('existent (sinon ce test ne protège rien)', () => {
    expect(publicReads.length).toBeGreaterThanOrEqual(3);
  });

  it.each(publicReads.map((p) => [p.slice(modules.length + 1)]))(
    '%s masque les cuisines maison',
    (relative) => {
      const source = readFileSync(join(modules, relative), 'utf8');
      // Import + au moins un appel.
      expect(
        source.split('maskPrivatePremises').length - 1,
      ).toBeGreaterThanOrEqual(2);
      expect(
        source.split('PUBLIC_VENDOR_QUARTIER_SELECT').length - 1,
      ).toBeGreaterThanOrEqual(2);
    },
  );
});
