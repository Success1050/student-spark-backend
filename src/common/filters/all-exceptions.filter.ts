import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('UnhandledException');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();
    const request = ctx.getRequest();

    const isHttp = exception instanceof HttpException;
    const status = isHttp ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    // Expected errors (validation, auth, not found...) keep their message. Unexpected errors
    // are logged in full on the server but never expose stack traces, SQL or file paths.
    let message: unknown;
    if (isHttp) {
      message = exception.getResponse();
    } else {
      const err = exception as Error;
      this.logger.error(
        `${request?.method} ${request?.url} -> ${err?.message || err}`,
        err?.stack,
      );
      message = 'Something went wrong on our side. Please try again shortly.';
    }

    response.status(status).json({
      success: false,
      statusCode: status,
      path: request.url,
      timestamp: new Date().toISOString(),
      error: message,
    });
  }
}
