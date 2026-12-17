import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express';
import compression from 'compression';
import { AppModule } from './app.module.js';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { TransformInterceptor } from './common/interceptors/transform.interceptor.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Gzip JSON responses over ~1 KB. Gradebooks, broadsheets and dashboards
  // shrink 5-10x, which matters a lot on mobile data.
  app.use(compression({ threshold: 1024 }));

  app.use(
    json({
      limit: '25mb',
      // Keep the exact bytes for webhook signature verification (Paystack HMAC).
      verify: (req: any, _res, buf) => {
        if (typeof req.originalUrl === 'string' && req.originalUrl.includes('webhook')) {
          req.rawBody = buf;
        }
      },
    }),
  );
  app.use(urlencoded({ extended: true, limit: '25mb' }));
  // maxAge lets browsers cache the CORS preflight for a day instead of ~5s,
  // so most authenticated web requests stop paying an extra OPTIONS round trip.
  app.enableCors({ origin: '*', maxAge: 86400 });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  const port = process.env.PORT ?? 5000;
  await app.listen(port);
  console.log(`🚀 StudentSpark Unified NestJS API running on port ${port}`);
}
void bootstrap();
