import { PrismaService } from '../../prisma/prisma.service';
import { projectOrdersForVendor } from '../orders/vendor-order-projection';

/**
 * Ce que le VENDEUR reçoit d'une course (audit admin du 29/11/2026, ADM-02 et
 * ADM-03).
 *
 * Les lectures vendeur projetaient déjà la commande (lot C, D2 : le client
 * réduit à `Client #XXXX` et à son quartier), mais pas la course : la ligne
 * `Delivery` partait entière, avec la rémunération du livreur. Et les
 * **réponses de mutation** (`PATCH /deliveries/:id/status`, les deux routes
 * d'assignation) renvoyaient `order: true` brut — téléphone, adresse, GPS et
 * identifiant du client — en contournant la projection des lectures.
 *
 * Liste noire sur la course, et non blanche comme pour le livreur : les apps
 * vendeurs lisent la ligne `Delivery` telle quelle depuis F3-12, et une liste
 * blanche leur retirerait des champs utiles sans prévenir. La rémunération
 * est la seule chose à cacher, et elle tient dans un préfixe connu.
 */
export const VENDOR_HIDDEN_DELIVERY_FIELDS = [
  'driverPayXaf',
  'driverSharePercent',
  'driverBaseXaf',
  'driverCompensationModel',
  'driverEmploymentType',
  'driverEconomicsFrozenAt',
  'driverSettlementId',
] as const;

type HiddenField = (typeof VENDOR_HIDDEN_DELIVERY_FIELDS)[number];

/** La course sans la rémunération de son livreur. */
export function stripDriverEconomics<T extends object>(
  delivery: T,
): Omit<T, HiddenField> {
  const out = { ...delivery } as Record<string, unknown>;
  for (const field of VENDOR_HIDDEN_DELIVERY_FIELDS) delete out[field];
  return out as Omit<T, HiddenField>;
}

/**
 * Projette des courses pour le vendeur : rémunération retirée, commande
 * projetée par `projectOrdersForVendor` quand elle est chargée.
 */
export async function projectDeliveriesForVendor<
  T extends {
    id: string;
    order?: { id: string; deliveryQuartierId?: string | null } | null;
  },
>(prisma: PrismaService, deliveries: T[]) {
  const withOrder = deliveries.filter((d) => d.order);
  const orders = await projectOrdersForVendor(
    prisma,
    withOrder.map((d) => d.order!),
  );
  const projected = new Map(withOrder.map((d, i) => [d, orders[i]]));
  return deliveries.map((d) => {
    const stripped = stripDriverEconomics(d);
    return d.order ? { ...stripped, order: projected.get(d) } : stripped;
  });
}

/** Une seule course — voir `projectDeliveriesForVendor`. */
export async function projectDeliveryForVendor<
  T extends {
    id: string;
    order?: { id: string; deliveryQuartierId?: string | null } | null;
  },
>(prisma: PrismaService, delivery: T) {
  return (await projectDeliveriesForVendor(prisma, [delivery]))[0];
}
