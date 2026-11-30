import { fullDeliveryRow } from '../../../test/driver-exposure';
import { VENDOR_HIDDEN_ORDER_FIELDS } from '../orders/vendor-order-projection';
import {
  projectDeliveriesForVendor,
  projectDeliveryForVendor,
  stripDriverEconomics,
  VENDOR_HIDDEN_DELIVERY_FIELDS,
} from './delivery-vendor-projection';

/**
 * ADM-02 / ADM-03 (audit admin du 29/11/2026) — ce que le vendeur reçoit d'une
 * course, quelle que soit la route : lecture (`GET /deliveries/:id`,
 * `GET /deliveries/restaurant`) ou réponse de mutation (statut, assignation).
 *
 * Ni la rémunération du livreur, ni l'identité, le téléphone, l'adresse ou la
 * position du client. Le quartier reste : c'est ce que le lot C laisse au
 * vendeur.
 */
const prisma = {
  quartier: {
    findMany: jest.fn().mockResolvedValue([{ id: 'q1', nom: 'Moungali' }]),
  },
} as never;

function withQuartier() {
  const row = fullDeliveryRow();
  return { ...row, order: { ...row.order, deliveryQuartierId: 'q1' } };
}

/** Clés interdites présentes avec une valeur non nulle, à toute profondeur. */
function leaks(value: unknown, path = '$'): string[] {
  const forbidden = new Set<string>([
    ...VENDOR_HIDDEN_DELIVERY_FIELDS,
    ...VENDOR_HIDDEN_ORDER_FIELDS.filter((f) => f !== 'deliveryAddress'),
  ]);
  if (Array.isArray(value))
    return value.flatMap((v, i) => leaks(v, `${path}[${i}]`));
  if (typeof value !== 'object' || value === null || value instanceof Date)
    return [];
  return Object.entries(value).flatMap(([k, v]) => [
    ...(forbidden.has(k) && v !== null && v !== undefined
      ? [`${path}.${k}`]
      : []),
    ...leaks(v, `${path}.${k}`),
  ]);
}

describe('Projection vendeur des courses (ADM-02, ADM-03)', () => {
  it('la ligne de test porte bien chaque donnée à cacher (sinon le test ne prouve rien)', () => {
    expect(leaks(withQuartier()).length).toBeGreaterThan(10);
  });

  it('stripDriverEconomics retire toute la rémunération et garde le reste', () => {
    const stripped = stripDriverEconomics(fullDeliveryRow());
    for (const field of VENDOR_HIDDEN_DELIVERY_FIELDS) {
      expect(stripped).not.toHaveProperty(field);
    }
    expect(stripped).toMatchObject({
      id: 'd1',
      status: 'EN_TRANSIT',
      lastLatitude: -4.26,
      acceptedAt: expect.any(Date),
    });
  });

  it('projectDeliveryForVendor : aucune donnée client ni paie livreur', async () => {
    const projected = await projectDeliveryForVendor(prisma, withQuartier());
    expect(leaks(projected)).toEqual([]);
  });

  it('le vendeur garde le quartier et un libellé de client anonyme', async () => {
    const projected = (await projectDeliveryForVendor(
      prisma,
      withQuartier(),
    )) as { order: { deliveryAddress: string; user: { nom: string } } };
    expect(projected.order.deliveryAddress).toBe('Moungali');
    expect(projected.order.user.nom).toMatch(/^Client #/);
  });

  it('une course sans commande chargée reste sans commande', async () => {
    const { order: _order, ...bare } = fullDeliveryRow();
    const [projected] = await projectDeliveriesForVendor(prisma, [bare]);
    expect(projected).not.toHaveProperty('order');
    expect(leaks(projected)).toEqual([]);
  });

  it('projette une liste en gardant l’ordre', async () => {
    const a = { ...withQuartier(), id: 'a' };
    const b = { ...withQuartier(), id: 'b' };
    const out = await projectDeliveriesForVendor(prisma, [a, b]);
    expect(out.map((d) => (d as { id: string }).id)).toEqual(['a', 'b']);
    expect(leaks(out)).toEqual([]);
  });
});
