import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module.js';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { TransformInterceptor } from './common/interceptors/transform.interceptor.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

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
  app.enableCors({ origin: '*' });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  const port = process.env.PORT ?? 5000;
  await app.listen(port);
  console.log(`🚀 StudentSpark Unified NestJS API running on port ${port}`);
}
void bootstrap();
