import {
  Controller,
  Post,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import Stripe from 'stripe';
import { PaymentsService } from './payments.service';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

@ApiExcludeController()
@Controller('webhooks')
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('stripe')
  @HttpCode(HttpStatus.OK)
  async handleStripeWebhook(
    @Req() req: RawBodyRequest,
    @Res() res: Response,
  ): Promise<void> {
    const signature = req.headers['stripe-signature'] as string;

    if (!signature) {
      res
        .status(HttpStatus.BAD_REQUEST)
        .json({ message: 'Missing stripe-signature header' });
      return;
    }

    if (!req.rawBody) {
      res.status(HttpStatus.BAD_REQUEST).json({ message: 'Missing raw body' });
      return;
    }

    let event: Stripe.Event;
    try {
      event = this.paymentsService.verifyAndConstructEvent(
        req.rawBody,
        signature,
      );
    } catch (err) {
      this.logger.warn(
        `Stripe webhook signature verification failed: ${(err as Error).message}`,
      );
      res.status(HttpStatus.BAD_REQUEST).json({ message: 'Invalid signature' });
      return;
    }

    // Traité avant de répondre : Cloud Run coupe le processeur dès la réponse partie, et Stripe ne
    // renvoie un événement que s'il n'a pas reçu 200. Répondre d'abord, c'était risquer un client qui a
    // payé sans jamais recevoir ses fichiers. Le traitement est idempotent : un renvoi ne livre pas deux fois.
    try {
      await this.paymentsService.handleEvent(event);
    } catch (err) {
      this.logger.error(
        `Error handling Stripe event ${event.id}: ${(err as Error).message}`,
      );
      res
        .status(HttpStatus.INTERNAL_SERVER_ERROR)
        .json({ message: 'Event not processed' });
      return;
    }
    res.status(HttpStatus.OK).json({ received: true });
  }
}
