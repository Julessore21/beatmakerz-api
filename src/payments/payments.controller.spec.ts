import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import Stripe from 'stripe';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

const makeEvent = (): Stripe.Event => ({
  id: 'evt_test_001',
  type: 'checkout.session.completed',
  object: 'event',
  api_version: '2024-04-10',
  created: Math.floor(Date.now() / 1000),
  data: { object: { id: 'cs_test' } as Stripe.Checkout.Session },
  livemode: false,
  pending_webhooks: 0,
  request: null,
});

const makeMockRes = () => {
  const res: { status: jest.Mock; json: jest.Mock; _status?: number } = {
    status: jest.fn(),
    json: jest.fn(),
  };
  res.status.mockReturnValue(res);
  return res;
};

describe('PaymentsController', () => {
  let controller: PaymentsController;
  let paymentsService: jest.Mocked<PaymentsService>;

  beforeEach(async () => {
    paymentsService = {
      verifyAndConstructEvent: jest.fn(),
      handleEvent: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<PaymentsService>;

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PaymentsController],
      providers: [{ provide: PaymentsService, useValue: paymentsService }],
    }).compile();

    controller = module.get<PaymentsController>(PaymentsController);
  });

  it('returns 400 when stripe-signature header is missing', async () => {
    const req = { headers: {}, rawBody: Buffer.from('{}') } as any;
    const res = makeMockRes();

    await controller.handleStripeWebhook(req, res as any);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.any(String) }),
    );
    expect(paymentsService.verifyAndConstructEvent).not.toHaveBeenCalled();
  });

  it('returns 400 when signature verification fails', async () => {
    const req = {
      headers: { 'stripe-signature': 'bad-sig' },
      rawBody: Buffer.from('{}'),
    } as any;
    const res = makeMockRes();

    paymentsService.verifyAndConstructEvent.mockImplementation(() => {
      throw new Error('No signatures found');
    });

    await controller.handleStripeWebhook(req, res as any);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(res.json).toHaveBeenCalledWith({ message: 'Invalid signature' });
  });

  it('returns 200 and calls handleEvent when signature is valid', async () => {
    const event = makeEvent();
    const req = {
      headers: { 'stripe-signature': 'v1=valid' },
      rawBody: Buffer.from('{}'),
    } as any;
    const res = makeMockRes();

    paymentsService.verifyAndConstructEvent.mockReturnValue(event);

    await controller.handleStripeWebhook(req, res as any);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
    expect(res.json).toHaveBeenCalledWith({ received: true });
    expect(paymentsService.handleEvent).toHaveBeenCalledWith(event);
  });

  it('returns 200 even for unhandled event types (Stripe doit recevoir 200 sinon il retry)', async () => {
    const event = makeEvent();
    const req = {
      headers: { 'stripe-signature': 'v1=valid' },
      rawBody: Buffer.from('{}'),
    } as any;
    const res = makeMockRes();

    paymentsService.verifyAndConstructEvent.mockReturnValue({
      ...event,
      type: 'charge.succeeded' as any,
    });

    await controller.handleStripeWebhook(req, res as any);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
  });

  it('returns 500 when the order could not be updated, so that Stripe sends the event again', async () => {
    const req = {
      headers: { 'stripe-signature': 'v1=valid' },
      rawBody: Buffer.from('{}'),
    } as any;
    const res = makeMockRes();

    paymentsService.verifyAndConstructEvent.mockReturnValue(makeEvent());
    paymentsService.handleEvent.mockRejectedValue(new Error('Mongo down'));

    await controller.handleStripeWebhook(req, res as any);

    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
  });

  it('answers only once the order is paid', async () => {
    const order: string[] = [];
    const req = {
      headers: { 'stripe-signature': 'v1=valid' },
      rawBody: Buffer.from('{}'),
    } as any;
    const res = makeMockRes();
    res.status.mockImplementation(() => {
      order.push('answered');
      return res;
    });
    paymentsService.verifyAndConstructEvent.mockReturnValue(makeEvent());
    paymentsService.handleEvent.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      order.push('paid');
    });

    await controller.handleStripeWebhook(req, res as any);

    expect(order).toEqual(['paid', 'answered']);
  });
});
