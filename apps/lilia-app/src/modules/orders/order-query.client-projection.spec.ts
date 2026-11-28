import { PaginationService } from '../../common/pagination/pagination.service';
import {
  CLIENT_HIDDEN_ORDER_FIELDS,
  OrderQueryService,
  projectOrderForClient,
} from './order-query.service';

/**
 * WSEC-01 (audit du 28/11/2026) — `GET /orders/:id` renvoyait au client toutes
 * les colonnes de la commande et de sa livraison : commission du vendeur, paie
 * du livreur (D-PAY), position du livreur à tout statut (F3-12.0).
 */
describe('OrderQueryService — ce que le client lit de sa commande', () => {
  const order = {
    id: 'o-1',
    userId: 'u-1',
    status: 'ACCEPTEE',
    isDelivery: true,
    orderFlow: 'PAY_FIRST',
    total: 6400,
    subTotal: 5000,
    deliveryFee: 1000,
    serviceFee: 400,
    paymentDueAt: null,
    payoutDueAt: new Date(),
    commissionPercent: 10,
    commissionAmount: 500,
    vendorFundedDiscountXaf: 200,
    vendorDeliverySubsidyXaf: 300,
    deliveryFeeGross: 1300,
    deliveryFeeBaseXaf: 1300,
    deliveryTariffVersion: 4,
    deliveryDistanceKm: 3.2,
    failureDecidedBy: 'admin-1',
    idempotencyKey: 'k-1',
    deliveryProof: null,
    delivery: {
      id: 'd-1',
      status: 'ACCEPTER',
      delivererId: 'driver-1',
      lastLatitude: -4.26,
      lastLongitude: 15.28,
      lastPositionAt: new Date(),
      driverPayXaf: 800,
      driverBaseXaf: 1000,
      driverSharePercent: 80,
      driverCompensationModel: 'SHARE',
      driverEmploymentType: 'FREELANCE',
    },
  };

  function build(role: string) {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'u-1', role }) },
      platformSettings: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ orderAcceptanceRequired: true }),
      },
      order: {
        findUnique: jest.fn().mockResolvedValue(order),
        findMany: jest.fn().mockResolvedValue([order]),
        count: jest.fn().mockResolvedValue(1),
      },
      review: { count: jest.fn().mockResolvedValue(0) },
      deliveryReview: { count: jest.fn().mockResolvedValue(0) },
    };
    return new OrderQueryService(prisma as never, new PaginationService());
  }

  it('le détail ne porte ni commission, ni économie interne, ni identifiant de transport', async () => {
    const detail = (await build('CLIENT').findOrderById(
      'o-1',
      'fb-client',
    )) as Record<string, unknown>;

    for (const field of CLIENT_HIDDEN_ORDER_FIELDS) {
      expect(detail).not.toHaveProperty(field);
    }
    expect(detail.total).toBe(6400);
  });

  it('la livraison du détail se réduit à { id, status } : ni paie, ni position du livreur', async () => {
    const detail = (await build('CLIENT').findOrderById(
      'o-1',
      'fb-client',
    )) as { delivery: unknown };

    expect(detail.delivery).toEqual({ id: 'd-1', status: 'ACCEPTER' });
  });

  it('la liste client applique la même projection', async () => {
    const list = await build('CLIENT').findOrdersClient(1, 20, 'fb-client');
    const first = list.data[0] as Record<string, unknown>;

    for (const field of CLIENT_HIDDEN_ORDER_FIELDS) {
      expect(first).not.toHaveProperty(field);
    }
  });

  it("l'ADMIN garde la ligne complète : il arbitre et rembourse", async () => {
    const detail = (await build('ADMIN').findOrderById('o-1', 'fb-admin')) as {
      commissionAmount: number;
      delivery: { driverPayXaf: number };
    };

    expect(detail.commissionAmount).toBe(500);
    expect(detail.delivery.driverPayXaf).toBe(800);
  });

  it("une commande sans livraison garde `delivery: null`, une lecture sans relation n'en invente pas", () => {
    expect(
      projectOrderForClient({ id: 'o', delivery: null }).delivery,
    ).toBeNull();
    expect(
      projectOrderForClient({ id: 'o' } as { id: string }),
    ).not.toHaveProperty('delivery');
  });
});
